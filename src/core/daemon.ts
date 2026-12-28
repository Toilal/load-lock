/**
 * load-lock daemon: single process owning all semaphore state.
 *
 * Ownership/lifecycle rationale (see docs/ARCHITECTURE.md): MCP tool calls
 * are short-lived; a lock held by a tool call would die with the call. The
 * daemon is the persistent owner: permits live in the daemon, independent of
 * any agent connection, so a background build outliving its tool call or
 * session keeps its authorization until released — or until its associated
 * process is confirmed dead.
 *
 * Automatic cleanup (all sweeps run here, on real process evidence):
 *   - offers expire after offerTimeoutMs (claim window)
 *   - claimed permits are reclaimed after startTimeoutMs if execution never starts
 *   - tracked permits are released when their pid/process-group is confirmed dead,
 *     one sweep later while their runner may still tell the exit code
 *   - untracked permits are reclaimed when their heartbeat lease lapses
 * All state mutations run on one event loop => every RPC is atomic wrt all
 * others; start_job is therefore atomic wrt reclamation.
 */
import { createServer, Server, Socket } from "node:net";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { Machine, type FoundRequest } from "./state.js";
import { DaemonLock } from "./daemon-lock.js";
import { openLog } from "./log.js";
import { copyAside, journalPath, loadState, saveState, loadJournal, loadLearnt, removeLearntCopies, saveJournal, saveLearnt } from "./persist.js";
import { Footprints } from "./footprints.js";
import type { LearntJobs } from "./learnt.js";
import { footprintSupported } from "./process-readers.js";
import type { MachineFigures, Unmeasured } from "./budget.js";
import { MachineWatch } from "./machine-watch.js";
import { CpuUse, inspectMachine } from "./sysinfo.js";
import {
  type AcquireParams,
  type AcquireResult,
  DAEMON_PROTOCOL_VERSION,
  type DoneResult,
  type EntrySnapshot,
  type EntryState,
  HOOK_ONCE_DEFAULT_TTL_MS,
  HOOK_ONCE_MAX_TTL_MS,
  type HolderAhead,
  MAX_LINE_BYTES,
  type MachineEvent,
  ProtocolError,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
  type WaitForCompletionResult,
} from "../shared/protocol.js";
import { completionOutcome, stillRunning } from "../shared/completion.js";
import { MAX_CWD, boundedJob, boundedText } from "../shared/text.js";
import { checkRpcParams, isJsonObject, isRpcMethod } from "../shared/validate.js";
import { isWindows, mainSocketPath, maxSocketPathBytes, probeTransport, sandboxDir, sandboxSocketPath, socketPath as defaultSocket, stateDir as defaultStateDir } from "../shared/transport.js";
import { createStateDir, restrictStateDir, setMode, socketDirMode, sandboxSocketMode, PRIVATE_FILE_MODE } from "../shared/permissions.js";
import { hostInstalls } from "../shared/installs.js";
import { parentPid, processGroup, psProcessTable, psReader, runPs, type ProcRow, type PsRunner } from "../shared/identity.js";
import { hasExited, procStat, someProcess } from "../shared/proc-stat.js";
import { packageVersion, packageRoot, compareVersions } from "../shared/version.js";
import { DaemonInfo, RuntimeCopy, daemonElsewhere, inspectPackageRoot, loadRuntimes, mergeRuntime, saveDaemonInfo, saveRuntimes } from "../shared/runtimes.js";

/** Package version of the copy of load-lock this daemon process runs from. */
const DAEMON_VERSION = packageVersion();
/**
 * Env marker set on the respawned daemon: the on-disk version it was
 * respawned onto. Clients up to that version never order another respawn,
 * even if the code turns out to report an older one.
 */
const RESTARTED_FOR_ENV = "LOAD_LOCK_RESTARTED_FOR";
/** Set to `off`, this daemon lowers no job, whatever its configuration. */
const LOWER_PRIORITY_ENV = "LOAD_LOCK_LOWER_PRIORITY";
/** Re-persist a known copy's lastSeen at most this often (issue #52). */
const RUNTIME_TOUCH_MS = 60_000;
/** How long a refused client has to read the error before its connection is cut. */
const REFUSED_CLOSE_MS = 1_000;

/** Who sent a request. */
interface Client {
  sock: Socket;
  /** False on the sandbox socket. */
  trusted: boolean;
  /** The `id` of the message being answered. */
  callId: unknown;
}

/** A result, and the agent whose `pending` goes with it unless the request names one. */
type Answer<M extends RpcMethod> = [result: RpcResult<M>, agentId?: string];

/** A gap that a loaded machine does not make. */
const CLOCK_JUMP_MS = 60_000;
/** What setting the clock right by a little takes back. */
const CLOCK_BACK_MS = 1_000;

type Handlers = { [M in RpcMethod]: (params: RpcParams<M>, client: Client) => Answer<M> | Promise<Answer<M>> };

const DONE: DoneResult = { ok: true };

interface Watcher {
  socket: Socket;
  agentId: string; // or "*"
}

/** An `acquire` blocked on its queued request. */
interface Waiter {
  requestId: string;
  socket: Socket;
  callId: unknown;
  resolve: (givenUp: boolean) => void;
  timer: NodeJS.Timeout;
}

/** A number of calls, those of a session that named itself taken back at most once. */
class CallCount {
  private bySession = new Map<string, number>();

  constructor(public total: number) {}

  add(session?: string): void {
    this.total++;
    if (session) this.bySession.set(session, (this.bySession.get(session) ?? 0) + 1);
  }

  drop(session?: string): void {
    if (session) {
      const made = this.bySession.get(session);
      if (!made) return;
      this.bySession.set(session, made - 1);
    }
    this.total--;
  }

  dropAll(session: string): void {
    this.total -= this.bySession.get(session) ?? 0;
    this.bySession.delete(session);
  }
}

/** The `acquire`, `rejoin` and `claim` calls that rely on a request. */
interface Calls {
  /** Those not given up, and one for whoever already had the request when the count starts. */
  relying: CallCount;
  /** Those of them told of its permit. */
  granted: CallCount;
}

/**
 * A blocked wait_for_completion call for a daemon-tracked job (issue #36).
 * Mirrors Waiter (the queue-phase bounded sleep) for the execution phase:
 * resolved when the liveness sweep / release path observes the job done —
 * always AFTER the permit has been released, so the woken agent sees the
 * pool freed.
 */
interface CompletionWaiter {
  requestId: string;
  resolve: (r: WaitForCompletionResult) => void;
  timer: NodeJS.Timeout;
  registeredAt: number;
}

export class Daemon {
  /** Set by start() unless given to the constructor. */
  machine!: Machine;
  server: Server | null = null;
  /** Listens on the sandbox socket (POSIX); null when it is not open. */
  private sandboxServer: Server | null = null;
  /** Held from start to stop: only its holder touches the sockets and the state files. */
  private lock: DaemonLock | null = null;
  /** Inode of the main socket (POSIX), to tell it from one bound there since. */
  private socketInode: number | null = null;
  private reopening = false;
  private watchers = new Set<Watcher>();
  /** All open client connections — destroyed on stop() so a graceful
   *  shutdown cuts waiting clients loose (they reconnect + detect the
   *  restart via the event cursor) and the process can exit promptly. */
  private conns = new Set<Socket>();
  private waiters = new Set<Waiter>();
  /** By request, until it ends. */
  private calls = new Map<string, Calls>();
  /** wait_for_completion calls blocked on tracked jobs; multiple waiters per job are fine. */
  private completionWaiters = new Map<string, CompletionWaiter[]>();
  /** hook_once keys (issue #54): in-memory only, never persisted. A key is
   *  live until expiresAt, or — when held — until its socket closes. */
  private hookKeys = new Map<string, { expiresAt: number; sock?: Socket }>();
  private sentEventId = 0;
  private recover: boolean;
  private stateDirPath: string;
  private socketPath: string;
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweepMs: number;
  /** The jobs that the last sweep found gone, left to their runner until the next one. */
  private leftToRunner = new Set<string>();
  private readonly cpuUse = new CpuUse();
  private readonly footprints: Footprints;
  private readonly machineWatch: MachineWatch;
  private expiryTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private clockSeenAt = Date.now();
  private info: DaemonInfo | null = null;
  private log: (message: string) => void;
  /** Problems met while restoring the state, for as long as this daemon runs. */
  private recoveryWarnings: string[] = [];
  /** Bad values of config.json, there until the file is saved without them. */
  private configWarnings: string[] = [];
  private recreatedPools: string[] = [];
  /** See StoredLearnt.extra. */
  private learntExtra: Record<string, unknown> = {};
  /** Failures of the last write of each state file, by file name. */
  private writeFailures = new Map<string, string>();
  /** Known runtime copies (issue #52), mirrored to runtimes.json. */
  private runtimes: RuntimeCopy[] = [];
  /** clientRoot hints already resolved this run: raw hint -> real path (null = invalid). */
  private runtimeHints = new Map<string, string | null>();

  constructor(opts: { stateDir?: string; socket?: string; machine?: Machine; recover?: boolean; sweepMs?: number; footprintWorker?: URL; machineWatch?: MachineWatch } = {}) {
    this.machineWatch = opts.machineWatch ?? new MachineWatch();
    this.footprints = this.followJobs(opts.footprintWorker);
    this.sweepMs = opts.sweepMs ?? sweepIntervalMs(process.env.LOAD_LOCK_SWEEP_MS);
    this.stateDirPath = defaultStateDir(opts.stateDir);
    this.log = openLog(this.stateDirPath);
    this.socketPath = defaultSocket(opts.socket);
    // The main socket carries trusted hints, so it never sits on the sandbox path.
    if (!isWindows() && realLocation(this.socketPath) === realLocation(sandboxSocketPath(this.stateDirPath))) {
      this.socketPath = mainSocketPath(this.stateDirPath);
    }
    if (opts.machine) this.machine = opts.machine;
    this.recover = opts.recover !== false;
  }

  /** Runs once the lock and the socket are owned: a daemon that loses the start race leaves the files alone. */
  private restoreState(): void {
    const st = loadState(this.stateDirPath);
    this.machine = new Machine(Date.now, st.config);
    this.machine.history.push(...st.history);
    this.reportRecovery(st.problems, st.damaged ? this.recoveryWarnings : this.configWarnings);
    const learnt = loadLearnt(this.stateDirPath);
    this.machine.learnt.restore(learnt.jobs);
    this.learntExtra = learnt.extra;
    this.reportRecovery(learnt.problems);
    this.machine.readMachine = () => this.machineFigures();
    // Conservative restart reconciliation: keep permits whose job still
    // runs; release permits whose process is confirmed dead. Same permit
    // tokens remain valid, so a late explicit release after restart works.
    if (!this.recover) return;
    const { entries, problems } = loadJournal(this.stateDirPath);
    this.reportRecovery(problems);
    const { skipped, dropped, recreatedPools } = this.machine.restore(entries, byEntry(livenessChecker()));
    const lost = [
      ...(skipped > 0 ? [`skipped ${skipped} entr${skipped === 1 ? "y" : "ies"} malformed or of an unknown kind`] : []),
      ...(dropped > 0 ? [`dropped ${dropped} waiting request${dropped === 1 ? "" : "s"} of pools that are not configured`] : []),
    ];
    // A file with bad values stays as the user wrote it, to be repaired.
    const repairable = st.problems.length > 0 && !st.damaged;
    if (recreatedPools.length > 0 && !repairable) this.persist("config.json", () => saveState(this.stateDirPath, this.machine.config, this.machine.history));
    this.recreatedPools = recreatedPools;
    this.reportRecovery(this.poolWarnings(), []);
    if (lost.length > 0) {
      this.reportRecovery([`${journalPath(this.stateDirPath)}: ${lost.join(", ")}; ${copyAside(journalPath(this.stateDirPath))}`]);
    }
  }

  // ------------------------------------------------------- persistence trouble

  private reportRecovery(problems: string[], warnings = this.recoveryWarnings): void {
    for (const problem of problems) {
      warnings.push(problem);
      this.machine.reportRecovery(problem);
      this.log(problem);
    }
  }

  /** The pools brought back for a held permit that still have no capacity. */
  private poolWarnings(): string[] {
    return this.recreatedPools
      .filter((name) => this.machine.config.pools[name]?.capacity === 0)
      .map((name) => `pool "${name}" was not configured but had a held permit: it is back with capacity 0; set its capacity, or remove it once it is empty`);
  }

  /** Permissions that are not the ones wanted: shown in `status` as long as this daemon runs. */
  private reportAccess(...problems: (string | undefined)[]): void {
    for (const problem of problems) {
      if (problem === undefined || this.recoveryWarnings.includes(problem)) continue;
      this.recoveryWarnings.push(problem);
      this.log(problem);
    }
  }

  /** Runs `write` for the state file `name`; a failure stays in `status` until a write succeeds. */
  private persist(name: string, write: () => void): void {
    if (!this.mayWrite()) return;
    const failing = this.writeFailures.has(name);
    try {
      write();
    } catch (err) {
      const failure = `${join(this.stateDirPath, name)} cannot be written: ${(err as Error).message}`;
      this.writeFailures.set(name, failure);
      if (!failing) this.log(failure);
      return;
    }
    this.writeFailures.delete(name);
    if (failing) this.log(`${join(this.stateDirPath, name)} is written again`);
  }

  private persistInfo(): void {
    this.persist("daemon.json", () => saveDaemonInfo(this.stateDirPath, this.info!));
  }

  private persistJournal(): void {
    this.persist("journal.json", () => saveJournal(this.stateDirPath, this.machine.journalEntries()));
  }

  private persistLearnt(): void {
    const { learnt } = this.machine;
    if (!learnt.changed) return;
    this.persist("learnt.json", () => {
      saveLearnt(this.stateDirPath, learnt.stored(), this.learntExtra);
      learnt.changed = false;
    });
  }

  // -------------------------------------------------------------------- start

  async start(): Promise<void> {
    createStateDir(this.stateDirPath);
    await this.takeOver();
    // Clients are served as soon as this method yields, so what they need comes first.
    if (!this.machine) this.restoreState();
    this.sentEventId = this.machine.latestEventId(); // don't replay history to watchers
    const own = inspectPackageRoot(packageRoot());
    this.info = {
      pid: process.pid,
      startedAt: Date.now(),
      socket: this.socketPath,
      packageRoot: own?.path ?? packageRoot(),
      version: DAEMON_VERSION,
    };
    this.runtimes = loadRuntimes(this.stateDirPath);
    this.recordRuntime(packageRoot());
    this.log(`started v${DAEMON_VERSION} on ${this.socketPath}`);
    process.once("SIGTERM", () => this.stop());
    process.once("SIGINT", () => this.stop());
    this.persistInfo();
    if (!isWindows()) {
      const sandbox = await this.openSandboxSocket();
      if (this.stopped) {
        this.closeSandboxSocket();
        return;
      }
      Object.assign(this.info, sandbox);
      this.persistInfo();
    }
    this.sweepTimer = setInterval(() => this.sweep(), this.sweepMs);
    this.sweepTimer.unref?.();
    this.sweep(); // catch anything that expired while we were down
  }

  /** Take the lock, then the main socket. Throws `denied` when another daemon has either. */
  private async takeOver(): Promise<void> {
    try {
      this.lock = await DaemonLock.take(this.stateDirPath, {
        socket: this.socketPath,
        startTime: processStartTime(process.pid),
        isAlive: (pid, startTime) => isProcessAlive(pid, startTime),
      });
    } catch (err) {
      // Unless it is an ordinary start race, clients of this socket would wait for it in vain.
      const held = err instanceof ProtocolError ? (err.details as { socket?: string } | undefined)?.socket : undefined;
      if (err instanceof ProtocolError && held !== this.socketPath) this.log(`not started on ${this.socketPath}: ${(err as Error).message}`);
      throw err;
    }
    try {
      await this.claimSocket(this.socketPath);
      const other = await daemonElsewhere(this.stateDirPath, this.socketPath);
      if (other) {
        const reason = `daemon pid ${other.pid} already serves ${this.stateDirPath} on ${other.socket}`;
        this.log(`not started on ${this.socketPath}: ${reason}`);
        throw new ProtocolError("denied", reason, { socket: other.socket });
      }
      this.reportAccess(sandboxSocketMode().problem, ...restrictStateDir(this.stateDirPath));
      await this.openMainSocket();
    } catch (err) {
      this.lock.release();
      this.lock = null;
      throw err;
    }
    if (!this.ownsState()) this.leave();
  }

  private async openMainSocket(): Promise<void> {
    try {
      this.server = await this.listen(this.socketPath, true);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EADDRINUSE" && (await probeTransport(this.socketPath))) {
        throw new ProtocolError("denied", `another daemon is already listening on ${this.socketPath}`);
      }
      throw err;
    }
    this.socketInode = this.inodeAtSocketPath();
  }

  /** null when there is none, or on Windows; a path that cannot be read is taken as unchanged. */
  private inodeAtSocketPath(): number | null {
    if (isWindows()) return null;
    try {
      return lstatSync(this.socketPath, { throwIfNoEntry: false })?.ino ?? null;
    } catch {
      return this.socketInode;
    }
  }

  // ---------------------------------------------------------------- ownership

  /** False once another daemon holds the lock or, taking none (earlier versions), listens on the main socket. */
  private ownsState(): boolean {
    if (!this.lock?.isHeld()) return false;
    const inode = this.inodeAtSocketPath();
    return inode === null || this.socketInode === null || inode === this.socketInode;
  }

  /** Whether the state files are this daemon's to write; one that lost them exits here. */
  private mayWrite(): boolean {
    if (this.stopped) return false;
    if (!this.ownsState()) this.leave();
    return true;
  }

  /**
   * Exit, leaving everything to the daemon that took over. Closing the server
   * would unlink the socket path, which is that daemon's; exiting does not.
   */
  private leave(): never {
    this.stopped = true;
    this.log("another daemon serves this state dir: exiting");
    process.exit(0);
  }

  /** Listen again when the socket file was deleted: the lock keeps any other daemon from replacing this one. */
  private async reopenSockets(): Promise<void> {
    if (isWindows() || this.reopening || this.inodeAtSocketPath() !== null) return;
    this.reopening = true;
    const lost = this.socketInode;
    // Unknown until the new one is bound, so that a write meanwhile does not take it for another daemon's.
    this.socketInode = null;
    try {
      this.server?.close();
      this.server = null;
      await this.openMainSocket();
      if (this.stopped) {
        (this.server as Server | null)?.close();
        return;
      }
      this.log(`${this.socketPath} had disappeared: listening again`);
      this.closeSandboxSocket();
      const sandbox = await this.openSandboxSocket();
      if (this.stopped) {
        this.closeSandboxSocket();
        return;
      }
      this.info = { ...this.info!, sandboxSocket: undefined, sandboxSocketError: undefined, ...sandbox };
      this.persistInfo();
    } catch (err) {
      this.socketInode ??= lost;
      this.log(`${this.socketPath} had disappeared and cannot be listened on again: ${(err as Error).message}`);
      // Nobody can reach this daemon any more: the next client starts another.
      this.stop();
    } finally {
      this.reopening = false;
    }
  }

  private listen(path: string, trusted: boolean): Promise<Server> {
    return new Promise((resolve, reject) => {
      const server = createServer((sock) => this.onConnection(sock, trusted));
      server.on("error", reject);
      // listen() binds before it returns. The umask gives the socket its mode: a
      // chmod would follow whatever a sandbox puts in place of the socket.
      const umask = process.umask(0o777 & ~(trusted ? PRIVATE_FILE_MODE : sandboxSocketMode().mode));
      try {
        server.listen(path, () => resolve(server));
      } finally {
        process.umask(umask);
      }
    });
  }

  /**
   * Open the socket sandboxed clients are given. Failing is reported in
   * daemon.json (shown by `doctor`) and on stderr, and leaves the main
   * socket serving.
   */
  private async openSandboxSocket(): Promise<Pick<DaemonInfo, "sandboxSocket" | "sandboxSocketError">> {
    const path = sandboxSocketPath(this.stateDirPath);
    try {
      // Node 20 and 22 truncate a longer path and bind elsewhere.
      const max = maxSocketPathBytes();
      if (Buffer.byteLength(path) > max) throw new Error(`path is longer than the ${max} bytes a Unix socket allows`);
      const dir = sandboxDir(this.stateDirPath);
      mkdirSync(dir, { recursive: true, mode: socketDirMode() });
      this.reportAccess(setMode(dir, socketDirMode()));
      // The path belongs to the daemon alone, so anything else there is a leftover.
      if (lstatSync(path, { throwIfNoEntry: false })?.isSocket() === false) rmSync(path, { recursive: true });
      await this.claimSocket(path);
      if (this.stopped) return {};
      this.sandboxServer = await this.listen(path, false);
      return { sandboxSocket: path };
    } catch (err) {
      const sandboxSocketError = `cannot open the sandbox socket ${path}: ${(err as Error).message}`;
      process.stderr.write(`load-lock daemon: ${sandboxSocketError}\n`);
      return { sandboxSocketError };
    }
  }

  private closeSandboxSocket(): void {
    if (!this.sandboxServer) return;
    this.sandboxServer.close();
    this.sandboxServer = null;
    try {
      rmSync(sandboxSocketPath(this.stateDirPath), { force: true });
    } catch {
      /* ignore */
    }
  }

  /**
   * Bind the endpoint, replacing it only if it is verifiably stale.
   * Windows: named pipes are kernel objects — no stale file can exist, so
   * just refuse if another daemon owns the pipe.
   */
  private async claimSocket(path: string): Promise<void> {
    if (isWindows()) {
      if (await probeTransport(path)) {
        throw new ProtocolError("denied", `another daemon is already listening on ${path}`);
      }
      return;
    }
    if (existsSync(path)) {
      const live = await probeTransport(path);
      if (live) {
        throw new ProtocolError("denied", `another daemon is already listening on ${path}`);
      }
      if (!this.mayWrite()) return;
      try {
        unlinkSync(path);
      } catch {
        /* ignore */
      }
    }
  }

  stop(): void {
    if (this.stopped) return;
    if (!this.lock) {
      this.stopped = true;
      return;
    }
    // A request still waiting for admission is not in the journal yet.
    this.persistJournal();
    this.persistLearnt();
    this.stopped = true;
    this.log("stopped");
    this.footprints.stop();
    for (const w of [...this.waiters]) this.endWait(w);
    // Resolve blocked wait_for_completion calls first so no promise dangles.
    // Responses may not make it out (conns are destroyed below) — that is
    // fine: clients see the disconnect, reconnect, and re-issue the wait.
    for (const [, waiters] of this.completionWaiters) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve({
          state: "job_unknown",
          cause: "daemon_stopping",
          requestId: w.requestId,
          waitedMs: this.machine.now() - w.registeredAt,
          nextAction: "daemon is stopping — call wait_for_completion again after it is back",
          detail: "daemon stopping",
        });
      }
    }
    this.completionWaiters.clear();
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    for (const w of this.watchers) w.socket.destroy();
    this.watchers.clear();
    // Cut every client loose too: a graceful stop must not leave a zombie
    // serving already-connected clients while the socket path moves on.
    // Clients see the disconnect, reconnect, and detect the restart.
    for (const s of this.conns) s.destroy();
    this.conns.clear();
    this.server?.close();
    if (!isWindows()) {
      // Windows: the named pipe is a kernel object and vanishes on close;
      // touching the pipe path from the filesystem side can block.
      try {
        if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
      } catch {
        /* ignore */
      }
      this.closeSandboxSocket();
    }
    try {
      rmSync(join(this.stateDirPath, "daemon.json"), { force: true });
      this.lock.release();
    } catch {
      /* ignore */
    }
  }

  // ----------------------------------------------------------------- framing

  /** `trusted` is false for connections through the sandbox socket. */
  private onConnection(sock: Socket, trusted: boolean): void {
    this.conns.add(sock);
    const decoder = new StringDecoder("utf8");
    let buf = "";
    let unterminatedBytes = 0;
    sock.on("data", (chunk) => {
      const newline = chunk.indexOf(0x0a);
      if (unterminatedBytes + (newline === -1 ? chunk.length : newline) > MAX_LINE_BYTES) {
        buf = "";
        this.refuseLongLine(sock);
        return;
      }
      unterminatedBytes = newline === -1 ? unterminatedBytes + chunk.length : chunk.length - 1 - chunk.lastIndexOf(0x0a);
      buf += decoder.write(chunk);
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.trim()) void this.handleLine(sock, line, trusted);
      }
    });
    sock.on("error", () => sock.destroy());
    sock.on("close", () => {
      this.conns.delete(sock);
      for (const w of [...this.watchers]) if (w.socket === sock) this.watchers.delete(w);
      for (const w of [...this.waiters]) if (w.socket === sock) this.endWait(w);
      for (const [k, v] of this.hookKeys) if (v.sock === sock) this.hookKeys.delete(k);
    });
  }

  /** What the client still sends is read and dropped, so that it gets to read the error. */
  private refuseLongLine(sock: Socket): void {
    sock.removeAllListeners("data");
    sock.resume();
    this.send(sock, { id: null, ok: false, error: { code: "invalid", message: `line longer than ${MAX_LINE_BYTES} bytes` } });
    sock.end();
    setTimeout(() => sock.destroy(), REFUSED_CLOSE_MS).unref();
  }

  /** `sent` is told whether the client was still there to receive it. */
  private send(sock: Socket, obj: unknown, sent: (delivered: boolean) => void = () => {}): void {
    if (sock.writable) sock.write(JSON.stringify(obj) + "\n", (err) => sent(!err));
    else sent(false);
  }

  private async handleLine(sock: Socket, lineText: string, trusted: boolean): Promise<void> {
    let msg: { id: number; method: string; params?: Record<string, unknown>; clientVersion?: unknown; clientRoot?: unknown; agentId?: unknown };
    try {
      msg = JSON.parse(lineText);
    } catch {
      this.send(sock, { id: null, ok: false, error: { code: "invalid", message: "malformed JSON line" } });
      return;
    }
    if (!isJsonObject(msg)) {
      this.send(sock, { id: null, ok: false, error: { code: "invalid", message: "a message must be a JSON object" } });
      return;
    }
    // Version handshake: remember the client's version for skew detection.
    const clientVersion = trusted && typeof msg.clientVersion === "string" ? msg.clientVersion : undefined;
    if (trusted && typeof msg.clientRoot === "string") this.recordRuntime(msg.clientRoot);
    let result: unknown;
    let agentId: string | undefined;
    try {
      const [res, agent] = await this.dispatch(msg.method, msg.params ?? {}, { sock, trusted, callId: msg.id });
      result = res;
      agentId = typeof msg.agentId === "string" && msg.agentId ? msg.agentId : agent;
      this.afterOp();
    } catch (err) {
      this.afterOp();
      if (err instanceof ProtocolError) {
        this.send(sock, { id: msg.id, ok: false, error: { code: err.code, message: err.message, details: err.details } });
      } else {
        this.send(sock, { id: msg.id, ok: false, error: { code: "internal", message: String((err as Error)?.message ?? err) } });
      }
      // Respond first, then consider a self-restart — even on errors, a
      // newer client means this daemon is running stale on-disk code.
      this.maybeScheduleSelfRestart(clientVersion);
      return;
    }
    // Tool-boundary delivery: surface this agent's outstanding offers/queue
    // on every response so the next tool result always carries them.
    if (agentId) result = { ...(result as object), pending: this.machine.pending(agentId) };
    this.send(sock, { id: msg.id, ok: true, result }, (delivered) => {
      if (msg.method !== "acquire") return;
      const [answer, params] = [result as AcquireResult, msg.params as unknown as AcquireParams];
      const gone = () => this.clientGone(answer, params);
      if (!delivered || sock.closed) gone();
      else if (params.unnamed && answer.state !== "granted") sock.once("close", gone);
    });
    this.maybeScheduleSelfRestart(clientVersion);
  }

  // -------------------------------------------------------- version handshake

  /**
   * Known runtime copies (issue #52): remember a copy seen via the
   * handshake. Deduped by real path; the version is read from the copy's
   * own package.json. Disk writes only on a new copy, a version change, or
   * a stale lastSeen — never per request. Best-effort: never throws.
   */
  private recordRuntime(root: string): void {
    if (this.stopped) return;
    try {
      let real = this.runtimeHints.get(root);
      const now = Date.now();
      if (real === undefined) {
        real = inspectPackageRoot(root)?.path ?? null;
        if (this.runtimeHints.size > 256) this.runtimeHints.clear();
        this.runtimeHints.set(root, real);
      }
      if (real === null) return;
      const known = this.runtimes.find((c) => c.path === real);
      if (known && now - known.lastSeen < RUNTIME_TOUCH_MS) return;
      const merged = mergeRuntime(this.runtimes, real, now);
      if (!merged) return;
      // Drop copies whose path disappeared since they were last seen.
      this.runtimes = merged.filter((c) => c.path === real || existsSync(join(c.path, "package.json")));
      if (this.mayWrite()) saveRuntimes(this.stateDirPath, this.runtimes);
    } catch {
      /* bookkeeping only */
    }
  }

  /**
   * Self-restart handshake (issue #34): if a client identifies a NEWER
   * package version than this daemon runs, look for code at least that new
   * on this machine (see restartTarget) and respawn onto it, e.g. after
   * `npm i -g @aron98/load-lock` while the daemon kept running. With none,
   * the daemon keeps running and the next contact looks again.
   */
  private maybeScheduleSelfRestart(clientVersion: string | undefined): void {
    if (this.stopped || this.restartTimer || !clientVersion) return;
    if (compareVersions(clientVersion, DAEMON_VERSION) <= 0) return;
    const restartedFor = process.env[RESTARTED_FOR_ENV];
    if (restartedFor && compareVersions(clientVersion, restartedFor) <= 0) return; // already tried
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      const target = restartTarget(clientVersion, ["--state-dir", this.stateDirPath, "--socket", this.socketPath]);
      if (target) this.selfRestart(target);
    }, 250);
    this.restartTimer.unref?.();
  }

  /**
   * Drain + respawn onto the updated on-disk code: stops, which saves the
   * journal (config.json is saved by each `configure`) and destroys all client
   * connections (they reconnect to the fresh daemon), then spawns the
   * replacement and exits.
   */
  private selfRestart(target: RestartTarget): void {
    if (this.stopped) return;
    // The replacement has to write its lock: on a full disk it could not start.
    this.persistInfo();
    if (this.writeFailures.has("daemon.json")) return;
    this.stop();
    try {
      const child = spawn(process.execPath, target.args, {
        detached: true,
        stdio: "ignore",
        cwd: process.cwd(),
        env: { ...process.env, [RESTARTED_FOR_ENV]: target.version },
      });
      child.unref();
    } catch {
      /* if the respawn fails the next client contact re-triggers it */
    }
    process.exit(0);
  }

  // --------------------------------------------------------------- dispatch

  private async dispatch(method: unknown, params: unknown, client: Client): Promise<Answer<RpcMethod>> {
    if (!isRpcMethod(method)) throw new ProtocolError("unknown_method", `unknown method "${method}"`);
    return this.answer(method, params, client);
  }

  private answer<M extends RpcMethod>(method: M, params: unknown, client: Client): Answer<M> | Promise<Answer<M>> {
    checkRpcParams(method, params);
    this.watchClock();
    return this.handlers[method](params, client);
  }

  private readonly handlers: Handlers = {
    hello: (_, { trusted }) => {
      const m = this.machine;
      return [
        {
          protocolVersion: DAEMON_PROTOCOL_VERSION,
          pid: process.pid,
          startedAt: m.startedAt,
          epoch: m.startedAt,
          configVersion: m.config.version,
          daemonVersion: DAEMON_VERSION,
          ...(trusted ? {} : { sandbox: true }),
        },
      ];
    },

    acquire: async (params, client) => {
      const m = this.machine;
      const found = m.acquire(params);
      if (found.state === "denied") return [found, params.agentId];
      const { requestId } = found.entry;
      const calls = this.callsOf(requestId, found.created ? "none" : found.state === "granted" ? "permit" : "request");
      calls.relying.add(params.session);
      try {
        let { state, entry } = this.claimOffered(found);
        const waitMs = Math.min(Math.max(0, params.waitMs ?? 0), m.config.maxWaitMs);
        if (state === "queued" && waitMs > 0) {
          const givenUp = await this.waitForAdmission(requestId, waitMs, client);
          const now = m.acquireResult(requestId);
          // The offer is left to the other calls of the request.
          ({ state, entry } = givenUp && now.state === "offered" ? { state: "queued", entry: now.entry } : this.claimOffered(now));
        }
        if (state === "granted") calls.granted.add(params.session);
        return [{ state, entry, counted: true, ...this.aheadOf(state, entry) } as AcquireResult, params.agentId];
      } catch (err) {
        calls.relying.drop(params.session);
        throw err;
      }
    },

    end_wait: ({ callId }, { sock }) => {
      for (const w of [...this.waiters]) if (w.socket === sock && w.callId === callId) this.endWait(w, true);
      return [DONE];
    },

    claim: ({ offerToken, ...caller }) => {
      const res = this.machine.claim(offerToken, caller);
      const calls = this.callsOf(res.entry.requestId, "request");
      calls.relying.add();
      calls.granted.add();
      return [res, res.entry.agentId];
    },

    release: ({ permitToken, givenUp, session, unused = givenUp, ...how }) => {
      const kept = givenUp && this.keepGivenUpPermit(permitToken, session);
      if (kept) return [{ entry: kept, releasedNow: false }, kept.agentId];
      const res = this.machine.release(permitToken, { ...how, unused });
      return [res, res.entry.agentId];
    },

    decline: ({ offerToken }) => {
      this.machine.decline(offerToken);
      return [DONE];
    },

    cancel: ({ givenUp, session, endedSession, ...params }) => {
      const kept = endedSession ? this.keepAfterSession(params, endedSession) : givenUp && this.keepGivenUpRequest(params, session);
      if (kept) return [{ entry: kept }, kept.agentId];
      const res = this.machine.cancel(params);
      return [res, res.entry.agentId];
    },

    rejoin: ({ session, ...params }) => {
      const entry = this.machine.rejoin(params);
      this.callsOf(entry.requestId, "request").relying.add(session);
      return [{ state: entry.state, entry, counted: true, ...this.aheadOf(entry.state, entry) }, entry.agentId];
    },

    permit_info: ({ permitToken }) => [this.machine.permitInfo(permitToken)],

    // The start time is read here (/proc on Linux, ps on macOS), to tell a reused pid apart.
    start_job: ({ permitToken, pid, pgid, job }, { trusted }) => {
      const entry = this.machine.startJob(permitToken, pid, pgid, processStartTime(pid), job, trusted, true);
      this.sampleFootprints(entry.requestId);
      return [{ entry }, entry.agentId];
    },

    mark_started: ({ permitToken }) => {
      const entry = this.machine.markStarted(permitToken);
      return [{ entry }, entry.agentId];
    },

    job_stopping: ({ permitToken }) => {
      this.machine.jobStopping(permitToken);
      return [DONE];
    },

    command_exited: ({ permitToken, exitCode }) => {
      this.machine.commandExited(permitToken, exitCode);
      return [DONE];
    },

    attach_pid: ({ permitToken, pid, ignorePgids, holdsCaller, job }, { trusted }) => {
      const { pgid, note } = groupToTrack(pid, ignorePgids);
      const entry = this.machine.startJob(permitToken, pid, pgid, processStartTime(pid), job, trusted && holdsCaller === false);
      this.sampleFootprints();
      return [{ entry, tracks: pgid === undefined ? "pid" : "process_group", note }, entry.agentId];
    },

    heartbeat: ({ agentId, harness }) => {
      this.machine.heartbeat(agentId, harness);
      return [DONE, agentId];
    },

    pending: ({ agentId, harness }) => [this.machine.pending(agentId, harness), agentId],

    status: ({ pool, jobs }, { trusted }) => {
      const res = this.machine.status(pool, trusted && jobs);
      res.daemon.daemonVersion = DAEMON_VERSION;
      res.warnings = [...this.configWarnings, ...this.poolWarnings(), ...this.recoveryWarnings, ...this.writeFailures.values()];
      if (!trusted) res.daemon.sandbox = true;
      return [res];
    },

    stats: (_, { trusted }) => [
      {
        ...this.machine.stats(),
        footprints: { on: this.machine.config.sampleFootprint === true, supported: footprintSupported(), failure: this.footprints.failure },
        ...(trusted ? { jobs: this.machine.learnt.report() } : {}),
      },
    ],

    explain_job: (asked, client) => [this.learntFor(client).explain(asked)],

    keep_apart: ({ job }, client) => {
      const res = this.learntFor(client).keepApart(boundedJob(job));
      this.writeLearnt("kept apart");
      return [res];
    },

    forget_job: (asked, client) => {
      const forgotten = this.learntFor(client).forget(asked);
      if (asked.all) this.learntExtra = {};
      this.writeLearnt("forgotten");
      try {
        removeLearntCopies(this.stateDirPath);
      } catch (err) {
        throw new ProtocolError("internal", `forgotten, but a copy of learnt.json may be left in ${this.stateDirPath}: ${(err as Error).message}`);
      }
      return [{ forgotten }];
    },

    get_config: () => [this.machine.getConfig()],

    configure: (params) => {
      const res = this.machine.configure(params, (config, history) => {
        if (!this.mayWrite()) throw new ProtocolError("unavailable", "the daemon is stopping");
        try {
          saveState(this.stateDirPath, config, history);
        } catch (err) {
          const failure = `configure: ${join(this.stateDirPath, "config.json")} cannot be written, so nothing changed: ${(err as Error).message}`;
          this.log(failure);
          throw new ProtocolError("internal", failure);
        }
      });
      this.configWarnings = [];
      this.writeFailures.delete("config.json");
      return [res];
    },

    inspect: () => [inspectMachine(this.machine.config, { cpuUse: this.cpuUse })],

    events: (params) => {
      const { agentId } = params;
      const res = this.machine.pullEvents(params);
      if (agentId) {
        // Owner-filtered pulls carry claim tokens, which survive
        // reconnects; unfiltered pulls never do.
        res.events = res.events.map((ev) => {
          const offerToken = ev.type === "offered" && ev.entry && ev.targetAgent === agentId && this.machine.offerTokenOf(ev.entry.requestId);
          return offerToken ? { ...ev, offerToken } : ev;
        });
      }
      return [res];
    },

    watch: (params, { sock }) => {
      const m = this.machine;
      const agentId = params.agentId || "*";
      this.watchers.add({ socket: sock, agentId });
      this.send(sock, { event: true, type: "watch_started", targetAgent: agentId, latestEventId: m.latestEventId(), epoch: m.startedAt });
      return [DONE];
    },

    // For hooks without a session identity: match offers by the cwd
    // recorded at acquire time, whoever owns them.
    offers_for_cwd: (params) => {
      const cwd = boundedText(params.cwd, MAX_CWD);
      return [{ offers: this.machine.allOffers().filter((e) => e.cwd === cwd) }];
    },

    // Duplicate hook wiring (loose + plugin, two plugins, ...) fires the
    // same hook several times; the first caller per key acts, the rest
    // stay silent. Keys are in-memory only and expire on their own
    // (ttlMs) or, with hold, live exactly as long as this connection.
    hook_once: ({ harness, sessionId, event, occurrence = "", ttlMs, hold }, { sock }) => {
      const now = Date.now();
      for (const [k, v] of this.hookKeys) if (!v.sock && v.expiresAt <= now) this.hookKeys.delete(k);
      const key = JSON.stringify([harness, sessionId, event, occurrence]);
      if (this.hookKeys.has(key)) return [{ first: false }];
      const ttl = Math.min(Math.max(ttlMs || HOOK_ONCE_DEFAULT_TTL_MS, 1_000), HOOK_ONCE_MAX_TTL_MS);
      this.hookKeys.set(key, hold ? { expiresAt: Infinity, sock } : { expiresAt: now + ttl });
      return [{ first: true }];
    },

    admin_list: () => [{ holders: this.machine.diagnose(byEntry(livenessChecker())), latestEventId: this.machine.latestEventId() }],

    admin_release: ({ requestId }) => {
      this.machine.adminRelease(requestId);
      return [DONE];
    },

    // Bounded like wait_for_turn: one call is capped by maxTurnWaitMs; longer
    // waits are checkpointed (still_running) and re-issued.
    wait_for_completion: async ({ requestId, timeoutMs: requested = 0 }) => {
      const timeoutMs = Math.min(requested, this.machine.config.maxTurnWaitMs);
      const res = await this.waitForJobCompletion(requestId, timeoutMs);
      if (timeoutMs !== requested) res.effectiveWaitMs = timeoutMs;
      return [res];
    },
  };

  /** What was learnt names the jobs of every project: it is not for a sandbox. */
  private learntFor({ trusted }: Client): LearntJobs {
    if (!trusted) throw new ProtocolError("denied", "what was learnt of the jobs is not given to a sandbox: ask on the host");
    return this.machine.learnt;
  }

  /** Unlike the end of a job, what a user asks for fails when it cannot be written. */
  private writeLearnt(what: string): void {
    this.persistLearnt();
    const failure = this.writeFailures.get("learnt.json");
    if (failure) throw new ProtocolError("internal", `${what} until this daemon stops: ${failure}`);
  }

  private aheadOf(state: AcquireResult["state"] | EntryState, entry: EntrySnapshot | null): { ahead?: HolderAhead } {
    return entry && state === "queued" ? { ahead: this.machine.holderAhead(entry.pool) } : {};
  }

  /** An `acquire` that finds an offer claims it, which saves the caller a round trip. */
  private claimOffered(found: FoundRequest): AcquireResult {
    if (found.state !== "offered") return found;
    return { state: "granted", entry: this.machine.claimByRequestId(found.entry.requestId).entry };
  }

  /**
   * Bounded blocking wait for a queued request: ends once it is granted or no
   * longer queued, after waitMs, on `end_wait`, or when the client disconnects,
   * which leaves the request in the queue. This is the honest fallback for harnesses
   * without push notifications — no model-authored busy-polling required.
   * Resolves to whether `end_wait` ended it.
   */
  private waitForAdmission(requestId: string, waitMs: number, { sock: socket, callId }: Client): Promise<boolean> {
    return new Promise((resolve) => {
      const waiter: Waiter = { requestId, socket, callId, resolve, timer: setTimeout(() => this.endWait(waiter), waitMs) };
      this.waiters.add(waiter);
    });
  }

  private endWait(waiter: Waiter, givenUp = false): void {
    clearTimeout(waiter.timer);
    this.waiters.delete(waiter);
    waiter.resolve(givenUp);
  }

  /** The calls of a request. `known`: what the agent already had when the daemon starts to count them. */
  private callsOf(requestId: string, known: "none" | "request" | "permit"): Calls {
    let calls = this.calls.get(requestId);
    if (!calls) {
      calls = { relying: new CallCount(known === "none" ? 0 : 1), granted: new CallCount(known === "permit" ? 1 : 0) };
      this.calls.set(requestId, calls);
    }
    return calls;
  }

  /**
   * One of the calls told of this permit was given up. The entry as it stays,
   * or undefined when the permit is to be released, for no call relies on the
   * request any more. A permit only that call was told of is offered again
   * when the request is still wanted.
   */
  private keepGivenUpPermit(permitToken: string, session?: string): EntrySnapshot | undefined {
    const m = this.machine;
    const entry = m.entryByPermit(permitToken);
    if (entry?.state !== "held") return undefined;
    const calls = this.calls.get(entry.id);
    if (calls) {
      calls.relying.drop(session);
      calls.granted.drop(session);
      if (entry.phase === "claimed" && calls.granted.total <= 0) {
        if (calls.relying.total <= 0) return undefined;
        m.offerAgain(permitToken);
      }
    }
    return m.snapshot(entry);
  }

  /** One of the calls told of this request was given up. The entry as it stays, or undefined when it is to be cancelled. */
  private keepGivenUpRequest(params: RpcParams<"cancel">, session?: string): EntrySnapshot | undefined {
    const entry = this.machine.requestToCancel(params);
    const calls = this.calls.get(entry.id);
    calls?.relying.drop(session);
    const wanted = !calls || calls.relying.total > 0 || entry.state === "held";
    return wanted ? this.machine.snapshot(entry) : undefined;
  }

  /** A session that relied on this request has ended. The entry as it stays, or undefined when it is to be cancelled. */
  private keepAfterSession(params: RpcParams<"cancel">, session: string): EntrySnapshot | undefined {
    const entry = this.machine.requestToCancel(params);
    const calls = this.calls.get(entry.id);
    if (calls && entry.state !== "held") {
      calls.relying.dropAll(session);
      if (calls.relying.total <= 0) return undefined;
    }
    return this.machine.snapshot(entry);
  }

  /**
   * The client was gone when its `acquire` was answered, or left a request that nobody can name again. When no other
   * call relies on the request, its permit is released, and such a request is cancelled. When one does, a permit it
   * was not told of is offered again.
   */
  private clientGone({ state, entry }: AcquireResult, { session, unnamed }: AcquireParams): void {
    const calls = entry && this.calls.get(entry.requestId);
    if (!calls || this.stopped) return;
    calls.relying.drop(session);
    if (state === "granted") calls.granted.drop(session);
    const current = this.machine.ownerSnapshotById(entry.requestId);
    const claimed = current?.state === "held" && current.phase === "claimed" ? current.permitToken : undefined;
    if (calls.relying.total > 0) {
      if (state !== "granted" || !claimed || calls.granted.total > 0) return;
      this.machine.offerAgain(claimed);
      this.afterOp();
      return;
    }
    this.calls.delete(entry.requestId);
    if (claimed) this.machine.release(claimed, { unused: true });
    else if (unnamed && current && current.state !== "held") this.machine.cancel({ requestId: current.requestId });
    else return;
    this.afterOp();
  }

  // ---------------------------------------------- wait_for_completion (issue #36)

  /**
   * Bounded blocking wait for a daemon-tracked job's completion. Mirrors
   * waitForAdmission: the call is held server-side and woken by
   * resolveCompletionWaiters() when the job is observed done — which always
   * happens AFTER the permit has been released (finish() frees capacity
   * before the event is emitted, and waiters are resolved after that).
   * timeoutMs 0 is check-only. Never blocks unbounded.
   */
  private async waitForJobCompletion(requestId: string, timeoutMs: number): Promise<WaitForCompletionResult> {
    const m = this.machine;
    const outcome = this.completionOf(requestId);
    if (outcome) return { ...outcome, waitedMs: 0 };
    const { startedAt } = m.entryById(requestId);
    if (timeoutMs === 0) return { ...stillRunning(false), requestId, waitedMs: 0, startedAt };
    // Register a completion waiter; woken by resolveCompletionWaiters()
    // when the job ends, or checkpointed by the bounded timer below.
    return await new Promise<WaitForCompletionResult>((resolve) => {
      const registeredAt = m.now();
      const waiter: CompletionWaiter = {
        requestId,
        resolve,
        timer: null as unknown as NodeJS.Timeout,
        registeredAt,
      };
      waiter.timer = setTimeout(() => {
        const arr = this.completionWaiters.get(requestId);
        if (arr) {
          const idx = arr.indexOf(waiter);
          if (idx >= 0) arr.splice(idx, 1);
          if (arr.length === 0) this.completionWaiters.delete(requestId);
        }
        resolve({ ...stillRunning(true), requestId, waitedMs: m.now() - registeredAt, startedAt });
      }, timeoutMs);
      waiter.timer.unref?.();
      const arr = this.completionWaiters.get(requestId) ?? [];
      arr.push(waiter);
      this.completionWaiters.set(requestId, arr);
    });
  }

  /** What a wait on this request answers now; undefined while its tracked job runs. */
  private completionOf(requestId: string): Omit<WaitForCompletionResult, "waitedMs"> | undefined {
    const m = this.machine;
    const entry = m.ownerSnapshotById(requestId);
    if (!entry) {
      return {
        state: "job_unknown",
        requestId,
        nextAction: "no request with this id exists (yet) — check the id, or acquire first",
        detail: "unknown request id",
      };
    }
    return completionOutcome(entry, m.lastEventForRequest(requestId, 0)?.detail);
  }

  /**
   * Wake blocked wait_for_completion calls whose tracked job has ended.
   * Called after every machine transition (afterOp, sweep, expiry timer) —
   * always AFTER finish() has freed capacity and after the event flush, so
   * a woken agent observes the pool as free. Entries still held are skipped.
   */
  private resolveCompletionWaiters(): void {
    if (this.completionWaiters.size === 0) return;
    const m = this.machine;
    for (const [requestId, waiters] of [...this.completionWaiters]) {
      const outcome = this.completionOf(requestId);
      if (!outcome) continue; // job still running
      this.completionWaiters.delete(requestId);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve({ ...outcome, waitedMs: m.now() - w.registeredAt });
      }
    }
  }

  // ------------------------------------------------------------- post-op pass

  /** Runs after every dispatch, sweep and expiry: sweep deadlines, auto-claim for waiters, flush events, journal. */
  private afterOp(): void {
    if (this.stopped) return;
    const m = this.machine;
    m.tick(m.now());
    // Auto-claim on behalf of blocking waiters when their request is offered.
    for (const waiter of [...this.waiters]) {
      const { state } = m.entryById(waiter.requestId);
      if (state === "offered") m.claimByRequestId(waiter.requestId);
      if (state !== "queued") this.endWait(waiter);
    }
    // Flush events produced by this op to watchers.
    const fresh = m.eventsSince(this.sentEventId);
    if (fresh.length > 0) {
      this.sentEventId = m.latestEventId();
      for (const ev of fresh) {
        if (ev.entry?.state === "released" || ev.entry?.state === "cancelled") this.calls.delete(ev.entry.requestId);
        this.broadcast(ev);
      }
    }
    // Wake completion waiters whose job ended in this op — after the events
    // flushed, i.e. after finish() already freed the capacity (ordering
    // guarantee: a woken agent sees the pool as free).
    this.resolveCompletionWaiters();
    this.persistJournal();
    this.persistLearnt();
    this.armExpiryTimer();
  }

  private armExpiryTimer(): void {
    const next = this.machine.nextExpiry();
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (next === null) return;
    const ms = Math.max(5, next - Date.now());
    this.expiryTimer = setTimeout(() => this.afterOp(), ms);
    this.expiryTimer.unref?.();
  }

  private broadcast(ev: MachineEvent): void {
    for (const w of this.watchers) {
      if (w.agentId === "*" || ev.targetAgent === "*" || ev.targetAgent === w.agentId) {
        const out: MachineEvent & { event: true } = { ...ev, event: true };
        if (ev.type === "offered" && ev.entry && (w.agentId === ev.targetAgent || w.agentId === "*")) {
          // Deliver the claim token to the owner, and to trusted "*"
          // multiplexer watchers (e.g. the OpenCode plugin, which routes the
          // event to the right session by targetAgent). Claiming still
          // requires the token; the event itself authorizes nothing.
          const tok = this.machine.offerTokenOf(ev.entry.requestId);
          if (tok) out.offerToken = tok;
        }
        this.send(w.socket, out);
      }
    }
  }

  // ------------------------------------------------------------------ sweeps

  /**
   * Periodic cleanup with positive process evidence:
   *  - tracked permits: release when pid AND process group are confirmed dead,
   *    at the next sweep when the exit code is due from the runner of the job
   *  - claimed/untracked deadlines: handled by machine.tick() (start
   *    deadline, heartbeat lease) here as well so timers alone are not load-bearing.
   * Untracked permits are never released on duration alone — only when their
   * lease lapses, which requires the owner's adapter to be gone.
   */
  /** A sleep of the machine, or a change of its clock, shows as a gap between two looks at it: a sweep comes every few seconds. */
  private watchClock(): void {
    const now = Date.now();
    if (now - this.clockSeenAt > CLOCK_JUMP_MS + this.sweepMs || now < this.clockSeenAt - CLOCK_BACK_MS) this.machine.clockJumped();
    this.clockSeenAt = now;
  }

  private sweep(): void {
    this.watchClock();
    if (!this.mayWrite()) return;
    this.cpuUse.sample();
    if (this.machine.hasAutoPool()) this.machineWatch.sampleCpu();
    else this.machineWatch.reset();
    void this.reopenSockets();
    const m = this.machine;
    // One checker per sweep: on macOS all tracked jobs share one ps call.
    const check = livenessChecker();
    const leftBefore = this.leftToRunner;
    this.leftToRunner = new Set();
    for (const e of m.heldEntries()) {
      if (e.phase === "running_tracked") {
        const alive = check(e.pid, e.pgid, e.pidStartTime);
        if (alive !== false) continue;
        if (m.exitCodeDue(e.requestId) && !leftBefore.has(e.requestId)) {
          this.leftToRunner.add(e.requestId);
        } else {
          m.autoRelease(e.requestId, `tracked process ${e.pid}${e.pgid ? ` / pgid ${e.pgid}` : ""} is no longer running`);
        }
      }
    }
    this.sampleFootprints();
    m.admitAll();
    m.learnt.forgetOld();
    this.afterOp();
    if (this.writeFailures.has("daemon.json")) this.persistInfo();
  }

  private machineFigures(): MachineFigures | Unmeasured {
    const { failure } = this.footprints;
    if (!footprintSupported()) return { unmeasured: "the jobs are not measured on this system" };
    return failure ? { unmeasured: `the jobs cannot be measured: ${failure}` } : this.machineWatch.read();
  }

  private followJobs(worker?: URL): Footprints {
    return new Footprints({
      worker,
      onFootprint: (requestId, footprint, use) => this.machine.recordFootprint(requestId, footprint, use),
      onLowered: (requestId, lowered) => {
        this.machine.recordLowered(requestId, lowered);
        this.afterOp();
      },
      onRefused: (requestId) => this.log(`the system refused to lower the priority of ${requestId}`),
      onFailure: (failure) => this.log(`the jobs have no CPU nor memory figure: ${failure}`),
    });
  }

  /** At the start of a job and in each sweep. `justStarted` was started for its permit. */
  private sampleFootprints(justStarted?: string): void {
    const m = this.machine;
    const lower = m.config.lowerPriority === true && process.env[LOWER_PRIORITY_ENV] !== "off";
    const tracked = footprintSupported() ? m.trackedJobs() : [];
    // One lowered before the lowering was turned off is followed until it is given back what it had.
    const jobs = lower || m.config.sampleFootprint ? tracked : tracked.filter(({ lowered }) => lowered && lowered.until === undefined && lowered.how !== "nice");
    this.footprints.follow({ jobs, lower }, justStarted);
  }
}

// --------------------------------------------------------------------- helpers

/** Liveness sweep interval from LOAD_LOCK_SWEEP_MS: whole milliseconds from 50 to 60000, else 5 s. */
export function sweepIntervalMs(raw: string | undefined): number {
  const ms = Number(raw);
  return Number.isInteger(ms) && ms >= 50 && ms <= 60_000 ? ms : 5_000;
}

/**
 * Liveness via signal 0 — the /proc-less fallback (macOS, Windows).
 * EPERM counts as alive: the process exists but is not signalable by us.
 */
export function aliveBySignalZero(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** A tracked job's recorded identity, as journaled. */
export type JobRef = { pid?: number; pgid?: number; pidStartTime?: string };
/** true = alive, false = confirmed dead, null = unknown (conservative keep). */
export type JobLiveness = (pid?: number, pgid?: number, pidStartTime?: string) => boolean | null;

export interface LivenessOptions {
  platform?: NodeJS.Platform;
  /** `ps` runner (macOS); tests plant a fake process table. */
  ps?: PsRunner;
}

/**
 * Liveness checker for one batch of checks (one sweep, one restore, one
 * diagnose). A tracked job is alive if its pid is (same start time) or if any
 * process of its group is: subprocesses and background jobs outlive their
 * parent. Per platform:
 *
 * - Linux: the start time in /proc/<pid>/stat defeats pid reuse; the
 *   process-group scan walks /proc.
 * - macOS (issue #116): ONE `ps -A -o pid=,pgid=,lstart=` snapshot, taken
 *   lazily on the first check and shared by every later check of this
 *   checker. The pid's lstart (epoch seconds, recorded at attach) defeats
 *   pid reuse — except a reuse within the same second as the original start
 *   (1 s resolution). The group scan looks for any snapshot row with the
 *   job's pgid. When ps fails, both degrade to the kill(pid, 0) fallback:
 *   no reuse defense, no group scan (unknown).
 * - Windows: signal 0 only; no start time, no process groups, so a permit is
 *   released once the main pid dies even if children survive (documented).
 *
 * A permit recorded without a start time (attached by an older daemon, or
 * when the start time was unreadable) is checked for existence only.
 */
export function livenessChecker(opts: LivenessOptions = {}): JobLiveness {
  const platform = opts.platform ?? process.platform;
  let snapshot: Map<number, ProcRow> | null | undefined;
  const table = (): Map<number, ProcRow> | null =>
    snapshot !== undefined ? snapshot : (snapshot = psProcessTable(opts.ps ?? runPs));

  const processState = (pid: number, expectedStartTime?: string): "alive" | "dead" | "reused" => {
    const signaled = () => (aliveBySignalZero(pid) ? "alive" : "dead");
    if (isWindows(platform)) return signaled();
    if (platform === "darwin") {
      const row = table()?.get(pid);
      // Absent from the snapshot (or ps failed): ask the kernel. A pid that
      // is absent but signalable was (re)spawned after the snapshot or is
      // hidden from ps — never the attached process when a start time was
      // recorded, but without one we cannot tell (fallback semantics).
      if (!row) return expectedStartTime !== undefined && table() !== null ? "dead" : signaled();
      return expectedStartTime === undefined || row.startTime === expectedStartTime ? "alive" : "reused";
    }
    const stat = procStat(pid);
    // Without a /proc: signal 0, no pid-reuse defense.
    if (!stat) return signaled();
    if (expectedStartTime !== undefined && stat.startTime !== expectedStartTime) return "reused";
    return hasExited(stat) ? "dead" : "alive";
  };

  const groupAlive = (pgid: number): boolean | null => {
    if (isWindows(platform)) return null;
    if (platform === "darwin") {
      const t = table();
      if (!t) return null;
      for (const row of t.values()) if (row.pgid === pgid) return true;
      return false;
    }
    return someProcess((stat) => stat.pgid === pgid && !hasExited(stat));
  };

  return (pid, pgid, pidStartTime) => {
    const state = pid === undefined ? undefined : processState(pid, pidStartTime);
    if (state === "alive") return true;
    // A pid is not given again while its group exists: the group this one led is gone.
    if (state === "reused" && pid === pgid) return false;
    if (pgid !== undefined) {
      const scan = groupAlive(pgid);
      if (scan !== null) return scan;
    }
    if (pid === undefined) return null;
    return false;
  };
}

/** The process group an attached pid is tracked with, or why it is tracked alone. */
function groupToTrack(pid: number, ignored: number[] | undefined): { pgid?: number; note?: string } {
  const alone = (why: string) => ({ note: `Only this pid is tracked: ${why}. The permit is released when it exits, even if its children still run.` });
  if (isWindows()) return alone("Windows has no process groups");
  if (!ignored) return alone("the caller did not say which process groups outlive the job");
  // A shell that has exited still names the group it led.
  const pgid = processGroup(pid) ?? (livenessChecker()(undefined, pid) ? pid : undefined);
  if (pgid === undefined) return alone("no process group is found for it");
  if (ignored.includes(pgid)) return alone(`its process group ${pgid} is also the one of the harness or of its load-lock server, which outlives the job`);
  if (pid !== pgid && (isProcessAlive(pgid) || processGroup(parentPid(pid) ?? 0) === pgid)) {
    return alone(`its process group ${pgid} also holds what started it, such as a shell still open`);
  }
  return { pgid };
}

/** Adapts a checker to the state machine's `(entry) => liveness` callbacks. */
function byEntry(check: JobLiveness): (e: JobRef) => boolean | null {
  return (e) => check(e.pid, e.pgid, e.pidStartTime);
}

/**
 * Single-process liveness with an optional recorded start time (see
 * livenessChecker for the per-platform semantics). One-off: on macOS each
 * call takes its own ps snapshot — batch with livenessChecker instead.
 */
export function isProcessAlive(pid: number, expectedStartTime?: string, platform: NodeJS.Platform = process.platform, ps?: PsRunner): boolean {
  return livenessChecker({ platform, ps })(pid, undefined, expectedStartTime) === true;
}

/**
 * Start time of a pid, recorded when a job attaches (pid-reuse-safe
 * association): clock ticks from /proc on Linux, `ps` lstart epoch seconds
 * on macOS (via the identity ProcReader). undefined elsewhere or
 * when unreadable — the permit is then checked for existence only.
 */
export function processStartTime(pid: number, platform: NodeJS.Platform = process.platform, ps?: PsRunner): string | undefined {
  if (platform === "darwin") return psReader(ps ?? runPs).stat(pid)?.startTime;
  if (isWindows(platform)) return undefined;
  return procStat(pid)?.startTime;
}

/** Code to respawn the daemon onto, with the version read from its package.json. */
export interface RestartTarget {
  /** Arguments for `node`. */
  args: string[];
  version: string;
}

/**
 * Where a self-restart goes: the daemon's own argv when the copy it names is
 * at least `wanted`, else the first host-wide PATH install that is, else null
 * (keep running). Only the host's own files are consulted, never a path that came
 * over a socket.
 */
export function restartTarget(
  wanted: string,
  daemonArgs: string[],
  argv: string[] = process.argv.slice(1),
  env: NodeJS.ProcessEnv = process.env,
): RestartTarget | null {
  const own = copyOfEntry(argv[0]);
  if (own && compareVersions(own.version, wanted) >= 0) return { args: argv, version: own.version };
  for (const { path, version } of hostInstalls(process.platform, env)) {
    const entry = join(path, "dist", "core", "daemon-main.js");
    if (version && compareVersions(version, wanted) >= 0 && existsSync(entry)) return { args: [entry, ...daemonArgs], version };
  }
  return null;
}

/** `path` with the links of its directory resolved, as far as it exists. */
function realLocation(path: string): string {
  const real = (dir: string): string => {
    try {
      return realpathSync(dir);
    } catch {
      return dirname(dir) === dir ? dir : join(real(dirname(dir)), basename(dir));
    }
  };
  const full = resolvePath(path);
  return join(real(dirname(full)), basename(full));
}

/** The load-lock copy a dist/core/daemon-main.js path currently resolves to. */
function copyOfEntry(entry: string | undefined): { path: string; version: string } | null {
  if (!entry) return null;
  try {
    return inspectPackageRoot(join(dirname(realpathSync(entry)), "..", ".."));
  } catch {
    return null;
  }
}
