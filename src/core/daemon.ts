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
 *   - tracked permits are released when their pid/process-group is confirmed dead
 *   - untracked permits are reclaimed when their heartbeat lease lapses
 * All state mutations run on one event loop => every RPC is atomic wrt all
 * others; start_job is therefore atomic wrt reclamation.
 */
import { createServer, Server, Socket } from "node:net";
import { existsSync, lstatSync, mkdirSync, unlinkSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { readdirSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { spawn } from "node:child_process";

import { Machine } from "./state.js";
import { DaemonLock } from "./daemon-lock.js";
import { openLog } from "./log.js";
import { copyJournalAside, journalPath, loadState, saveState, loadJournal, saveJournal, socketPath as defaultSocket, stateDir as defaultStateDir } from "./persist.js";
import { inspectMachine } from "./sysinfo.js";
import { AcquireParams, AcquireResult, AttachPidResult, CancelParams, ClaimParams, EventsParams, MAX_LINE_BYTES, MachineEvent, ProtocolError, RejoinParams, WaitForCompletionResult } from "../shared/protocol.js";
import { HOOK_ONCE_DEFAULT_TTL_MS, HOOK_ONCE_MAX_TTL_MS, type HookOnceParams, type HookOnceResult } from "../shared/protocol.js";
import { MAX_CWD, boundedText } from "../shared/text.js";
import { checkRpcParams, isJsonObject } from "../shared/validate.js";
import { isWindows, mainSocketPath, maxSocketPathBytes, probeTransport, sandboxDir, sandboxSocketPath } from "../shared/transport.js";
import { createStateDir, restrictStateDir, setMode, socketDirMode, sandboxSocketMode, PRIVATE_FILE_MODE } from "../shared/permissions.js";
import { hostInstalls } from "../shared/installs.js";
import { parentPid, processGroup, psProcessTable, psReader, runPs, type ProcRow, type PsRunner } from "../shared/identity.js";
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
/** Re-persist a known copy's lastSeen at most this often (issue #52). */
const RUNTIME_TOUCH_MS = 60_000;
/** How long a refused client has to read the error before its connection is cut. */
const REFUSED_CLOSE_MS = 1_000;

interface Watcher {
  socket: Socket;
  agentId: string; // or "*"
}

/** An `acquire` blocked on its queued request. */
interface Waiter {
  requestId: string;
  socket: Socket;
  resolve: () => void;
  timer: NodeJS.Timeout;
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
  /** Requests made by an `acquire` and not known to have reached any client: how many answers are still to be sent. */
  private unanswered = new Map<string, number>();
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
  private expiryTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private info: DaemonInfo | null = null;
  private log: (message: string) => void;
  /** Problems met while restoring the state, for as long as this daemon runs. */
  private recoveryWarnings: string[] = [];
  /** Bad values of config.json, there until the file is saved without them. */
  private configWarnings: string[] = [];
  private recreatedPools: string[] = [];
  /** Failures of the last write of each state file, by file name. */
  private writeFailures = new Map<string, string>();
  /** Known runtime copies (issue #52), mirrored to runtimes.json. */
  private runtimes: RuntimeCopy[] = [];
  /** clientRoot hints already resolved this run: raw hint -> real path (null = invalid). */
  private runtimeHints = new Map<string, string | null>();

  constructor(opts: { stateDir?: string; socket?: string; machine?: Machine; recover?: boolean; sweepMs?: number } = {}) {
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
      this.reportRecovery([`${journalPath(this.stateDirPath)}: ${lost.join(", ")}; ${copyJournalAside(this.stateDirPath)}`]);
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
    this.stopped = true;
    this.log("stopped");
    for (const w of [...this.waiters]) this.endWait(w);
    // Resolve blocked wait_for_completion calls first so no promise dangles.
    // Responses may not make it out (conns are destroyed below) — that is
    // fine: clients see the disconnect, reconnect, and re-issue the wait.
    for (const [, waiters] of this.completionWaiters) {
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve({
          state: "job_unknown",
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
      buf += chunk.toString("utf8");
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
      const [res, agent] = await this.dispatch(sock, msg.method, msg.params ?? {}, trusted);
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
    const acquired = msg.method === "acquire" ? (result as AcquireResult).entry?.requestId : undefined;
    this.send(sock, { id: msg.id, ok: true, result }, (delivered) => {
      if (acquired) this.acquireAnswered(acquired, delivered);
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

  /** Returns [result, agentIdForPendingAttachment]. */
  private async dispatch(
    sock: Socket,
    method: string,
    p: Record<string, unknown>,
    trusted: boolean,
  ): Promise<[unknown, string | undefined]> {
    checkRpcParams(method, p);
    const m = this.machine;
    switch (method) {
      case "hello":
        return [
          {
            protocolVersion: 1,
            pid: process.pid,
            startedAt: m.startedAt,
            epoch: m.startedAt,
            configVersion: m.config.version,
            daemonVersion: DAEMON_VERSION,
            ...(trusted ? {} : { sandbox: true }),
          },
          undefined,
        ];

      case "acquire": {
        const params = p as unknown as AcquireParams;
        let res = m.acquire(params);
        if (res.state === "denied") return [res, params.agentId];
        const { requestId } = res.entry;
        const created = "created" in res;
        if (created || this.unanswered.has(requestId)) {
          this.unanswered.set(requestId, (this.unanswered.get(requestId) ?? 0) + 1);
        }
        if (res.state === "offered") {
          // An offer was already waiting for this op (idempotent re-acquire):
          // auto-claim to honor "wait" semantics without a second round trip.
          res = { state: "granted", entry: m.claimByRequestId(requestId).entry };
        } else if (res.state === "queued") {
          const waitMs = Math.min(Math.max(0, params.waitMs ?? 0), m.config.maxWaitMs);
          if (waitMs > 0) {
            await this.waitForAdmission(requestId, waitMs, sock);
            try {
              res = m.acquireResult(requestId);
            } catch (err) {
              this.unanswered.delete(requestId);
              throw err;
            }
            if (created) res = { ...res, created } as AcquireResult;
          }
        }
        return [res, params.agentId];
      }

      case "claim": {
        const res = m.claim(String(p.offerToken), p as unknown as ClaimParams);
        return [res, res.entry.agentId];
      }

      case "release": {
        const res = m.release(String(p.permitToken));
        return [res, res.entry.agentId];
      }

      case "decline": {
        m.decline(String(p.offerToken));
        return [{ ok: true }, undefined];
      }

      case "cancel": {
        const res = m.cancel(p as unknown as CancelParams);
        return [res, res.entry.agentId];
      }

      case "rejoin": {
        const snap = m.rejoin(p as unknown as RejoinParams);
        return [{ state: snap.state, entry: snap }, snap.agentId];
      }

      case "permit_info":
        return [m.permitInfo(String(p.permitToken)), undefined];

      case "start_job": {
        // Atomic execution association. pidStartTime read daemon-side
        // (/proc on Linux, ps on macOS) — pid-reuse-safe.
        const snap = m.startJob(String(p.permitToken), Number(p.pid), p.pgid !== undefined ? Number(p.pgid) : undefined, processStartTime(Number(p.pid)));
        return [{ entry: snap }, snap.agentId];
      }

      case "mark_started": {
        const snap = m.markStarted(String(p.permitToken));
        return [{ entry: snap }, snap.agentId];
      }

      case "attach_pid": {
        const pid = Number(p.pid);
        const { pgid, note } = groupToTrack(pid, p.ignorePgids as number[] | undefined);
        const snap = m.startJob(String(p.permitToken), pid, pgid, processStartTime(pid));
        const res: AttachPidResult = { entry: snap, tracks: pgid === undefined ? "pid" : "process_group", note };
        return [res, snap.agentId];
      }

      case "heartbeat": {
        m.heartbeat(String(p.agentId), p.harness as string | undefined);
        return [{ ok: true }, String(p.agentId)];
      }

      case "pending": {
        const res = m.pending(String(p.agentId), p.harness as string | undefined);
        return [res, String(p.agentId)];
      }

      case "status": {
        const res = m.status(p.pool ? String(p.pool) : undefined);
        res.daemon.daemonVersion = DAEMON_VERSION;
        res.warnings = [...this.configWarnings, ...this.poolWarnings(), ...this.recoveryWarnings, ...this.writeFailures.values()];
        if (!trusted) res.daemon.sandbox = true;
        return [res, undefined];
      }

      case "get_config":
        return [m.get_config(), undefined];

      case "configure": {
        const res = m.configure(p as never, (config, history) => {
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
        return [res, undefined];
      }

      case "inspect":
        return [inspectMachine(m.config), undefined];

      case "events": {
        const params = p as EventsParams;
        const { agentId } = params;
        const res = m.pullEvents(params);
        if (agentId) {
          // Owner-filtered pulls carry claim tokens, which survive
          // reconnects; unfiltered pulls never do.
          for (const ev of res.events) {
            if (ev.type === "offered" && ev.entry && ev.targetAgent === agentId) {
              const t = m.offerTokenOf(ev.entry.requestId);
              if (t) (ev as MachineEvent & { offerToken?: string }).offerToken = t;
            }
          }
        }
        return [res, undefined];
      }

      case "watch": {
        const agentId = p.agentId ? String(p.agentId) : "*";
        this.watchers.add({ socket: sock, agentId });
        this.send(sock, { event: true, type: "watch_started", targetAgent: agentId, latestEventId: m.latestEventId(), epoch: m.startedAt });
        return [{ ok: true }, undefined];
      }

      case "offers_for_cwd": {
        // For hooks without a session identity: match offers by the cwd
        // recorded at acquire time, whoever owns them.
        const cwd = boundedText(String(p.cwd), MAX_CWD);
        return [{ offers: m.allOffers().filter((e) => e.cwd === cwd) }, undefined];
      }

      case "hook_once": {
        // Duplicate hook wiring (loose + plugin, two plugins, ...) fires the
        // same hook several times; the first caller per key acts, the rest
        // stay silent. Keys are in-memory only and expire on their own
        // (ttlMs) or, with hold, live exactly as long as this connection.
        const params = p as unknown as HookOnceParams;
        const now = Date.now();
        for (const [k, v] of this.hookKeys) if (!v.sock && v.expiresAt <= now) this.hookKeys.delete(k);
        const key = JSON.stringify([params.harness, params.sessionId, params.event, params.occurrence ?? ""]);
        if (this.hookKeys.has(key)) return [{ first: false } satisfies HookOnceResult, undefined];
        const ttl = Math.min(Math.max(Number(params.ttlMs ?? HOOK_ONCE_DEFAULT_TTL_MS) || HOOK_ONCE_DEFAULT_TTL_MS, 1_000), HOOK_ONCE_MAX_TTL_MS);
        this.hookKeys.set(key, params.hold ? { expiresAt: Infinity, sock } : { expiresAt: now + ttl });
        return [{ first: true } satisfies HookOnceResult, undefined];
      }

      case "admin_list":
        return [{ holders: m.diagnose(byEntry(livenessChecker())), latestEventId: m.latestEventId() }, undefined];

      case "admin_release": {
        // Force-release recovery: reclaims the permit and frees capacity.
        m.adminRelease(String(p.requestId));
        return [{ ok: true }, undefined];
      }

      case "wait_for_completion": {
        // Bounded "sleep until the job finishes" for a daemon-tracked job
        // (issue #36) — the execution-phase counterpart of wait_for_turn.
        const requestId = String(p.requestId);
        const requested = Number(p.timeoutMs ?? 0);
        // Same bounded-sleep contract as wait_for_turn: one call is capped by
        // maxTurnWaitMs; longer waits are checkpointed (still_running) and re-issued.
        const timeoutMs = Math.min(requested, m.config.maxTurnWaitMs);
        const res = await this.waitForJobCompletion(requestId, timeoutMs);
        if (timeoutMs !== requested) res.effectiveWaitMs = timeoutMs;
        return [res, undefined];
      }

      default:
        throw new ProtocolError("invalid", `unknown method "${method}"`);
    }
  }

  /**
   * Bounded blocking wait for a queued request: ends once it is granted or no
   * longer queued, after waitMs, or when the client disconnects, which leaves
   * the request in the queue. This is the honest fallback for harnesses
   * without push notifications — no model-authored busy-polling required.
   */
  private waitForAdmission(requestId: string, waitMs: number, socket: Socket): Promise<void> {
    return new Promise((resolve) => {
      const waiter: Waiter = { requestId, socket, resolve, timer: setTimeout(() => this.endWait(waiter), waitMs) };
      this.waiters.add(waiter);
    });
  }

  private endWait(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    this.waiters.delete(waiter);
    waiter.resolve();
  }

  /** Release the permit of a request made by `acquire` calls whose clients were all gone when answered. */
  private acquireAnswered(requestId: string, delivered: boolean): void {
    const left = this.unanswered.get(requestId);
    if (left === undefined || this.stopped) return;
    if (!delivered && left > 1) {
      this.unanswered.set(requestId, left - 1);
      return;
    }
    this.unanswered.delete(requestId);
    if (delivered) return;
    const entry = this.machine.ownerSnapshotById(requestId);
    if (entry?.state !== "held" || entry.phase !== "claimed") return;
    this.machine.release(entry.permitToken!);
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
    let entry: { state: string; phase?: string; startedAt?: number };
    try {
      entry = m.entryById(requestId);
    } catch {
      return {
        state: "job_unknown",
        requestId,
        waitedMs: 0,
        nextAction: "no request with this id exists (yet) — check the id, or acquire first",
        detail: "unknown request id",
      };
    }
    if (entry.state === "held") {
      if (entry.phase !== "running_tracked") {
        const why =
          entry.phase === "claimed"
            ? "permit is held but no process is attached yet — start the job first via run_with_permit, or start it yourself and call attach_pid"
            : "permit is running untracked (no process association) — completion is not observable; check on your work directly, and release when it has ended";
        return { state: "job_unknown", requestId, waitedMs: 0, startedAt: entry.startedAt, nextAction: why, detail: `held permit in phase "${entry.phase}"` };
      }
      if (timeoutMs === 0) {
        return {
          state: "still_running",
          requestId,
          waitedMs: 0,
          startedAt: entry.startedAt,
          nextAction: "job still running — call wait_for_completion again (with a timeout) to sleep until it finishes",
          detail: "check-only",
        };
      }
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
          resolve({
            state: "still_running",
            requestId,
            waitedMs: m.now() - registeredAt,
            startedAt: entry.startedAt,
            nextAction: "job still running — call wait_for_completion again to keep sleeping honestly",
            detail: "wait budget elapsed",
          });
        }, timeoutMs);
        waiter.timer.unref?.();
        const arr = this.completionWaiters.get(requestId) ?? [];
        arr.push(waiter);
        this.completionWaiters.set(requestId, arr);
      });
    }
    // Terminal or pre-execution states: classify from the entry's last event.
    return this.classifyEntryCompletion(requestId, 0);
  }

  /**
   * Classify a request whose entry is no longer held (released, reclaimed,
   * cancelled, or never started) into a structured completion result, using
   * the most recent event for the request.
   */
  private classifyEntryCompletion(requestId: string, waitedMs: number): WaitForCompletionResult {
    const m = this.machine;
    const ev = m.lastEventForRequest(requestId, 0);
    const startedAt = ev?.entry?.startedAt;
    if (!ev) {
      return {
        state: "job_unknown",
        requestId,
        waitedMs,
        nextAction: "no completion is observable for this request id — verify the id or re-acquire",
        detail: "entry is no longer held and no matching event was found",
      };
    }
    switch (ev.type) {
      case "released":
      case "auto_released":
        return {
          state: "finished",
          requestId,
          durationMs: startedAt !== undefined ? ev.ts - startedAt : undefined,
          permitReleased: true,
          waitedMs,
          startedAt,
          nextAction: "job finished and the permit is released — capacity is free; proceed with the next step",
          detail: ev.detail,
        };
      case "reclaimed":
        if ((ev.detail ?? "").includes("admin")) {
          return {
            state: "stopped_by_request",
            requestId,
            waitedMs,
            startedAt,
            nextAction: "the permit was force-released by an admin while you were waiting — re-acquire before running more heavy work",
            detail: ev.detail,
          };
        }
        return {
          state: "job_unknown",
          requestId,
          waitedMs,
          startedAt,
          nextAction: "the permit was reclaimed before completion could be observed — re-acquire before running more heavy work",
          detail: ev.detail,
        };
      case "cancelled":
        return {
          state: "job_unknown",
          requestId,
          waitedMs,
          startedAt,
          nextAction: "the request was cancelled — re-acquire before running more heavy work",
          detail: ev.detail,
        };
      default:
        return {
          state: "job_unknown",
          requestId,
          waitedMs,
          startedAt,
          nextAction: "no completion is observable for this request id — verify the id or re-acquire",
          detail: `entry is in state "${ev.entry?.state ?? "unknown"}" (last event: ${ev.type})`,
        };
    }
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
      let entry: { state: string } | undefined;
      try {
        entry = m.entryById(requestId);
      } catch {
        entry = undefined;
      }
      if (entry && entry.state === "held") continue; // job still running
      this.completionWaiters.delete(requestId);
      for (const w of waiters) {
        clearTimeout(w.timer);
        w.resolve(this.classifyEntryCompletion(requestId, m.now() - w.registeredAt));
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
      for (const ev of fresh) this.broadcast(ev);
    }
    // Wake completion waiters whose job ended in this op — after the events
    // flushed, i.e. after finish() already freed the capacity (ordering
    // guarantee: a woken agent sees the pool as free).
    this.resolveCompletionWaiters();
    this.persistJournal();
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
   *  - tracked permits: release when pid AND process group are confirmed dead
   *  - claimed/untracked deadlines: handled by machine.tick() (start
   *    deadline, heartbeat lease) here as well so timers alone are not load-bearing.
   * Untracked permits are never released on duration alone — only when their
   * lease lapses, which requires the owner's adapter to be gone.
   */
  private sweep(): void {
    if (!this.mayWrite()) return;
    void this.reopenSockets();
    const m = this.machine;
    // One checker per sweep: on macOS all tracked jobs share one ps call.
    const check = livenessChecker();
    for (const e of m.heldEntries()) {
      if (e.phase === "running_tracked") {
        const alive = check(e.pid, e.pgid, e.pidStartTime);
        if (alive === false) {
          m.autoRelease(e.requestId, `tracked process ${e.pid}${e.pgid ? ` / pgid ${e.pgid}` : ""} is no longer running`);
        }
      }
    }
    this.afterOp();
    if (this.writeFailures.has("daemon.json")) this.persistInfo();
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
 * diagnose). Per platform:
 *
 * - Linux: /proc/<pid>/stat start time (field 22) defeats pid reuse; the
 *   process-group scan walks /proc.
 * - macOS (issue #116): ONE `ps -A -o pid=,pgid=,lstart=` snapshot, taken
 *   lazily on the first check and shared by every later check of this
 *   checker. The pid's lstart (epoch seconds, recorded at attach) defeats
 *   pid reuse — except a reuse within the same second as the original start
 *   (1 s resolution). The group scan looks for any snapshot row with the
 *   job's pgid. When ps fails, both degrade to the kill(pid, 0) fallback:
 *   no reuse defense, no group scan (unknown).
 * - Windows: signal 0 only; no start time, no process groups (documented).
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
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      if (expectedStartTime !== undefined && fields[19] !== expectedStartTime) return "reused"; // field 22 overall (1-based), minus pid + comm
      return hasExited(fields) ? "dead" : "alive";
    } catch {
      // /proc unavailable: signal 0, no pid-reuse defense.
      return signaled();
    }
  };

  const groupAlive = (pgid: number): boolean | null => {
    if (isWindows(platform)) return null;
    if (platform === "darwin") {
      const t = table();
      if (!t) return null;
      for (const row of t.values()) if (row.pgid === pgid) return true;
      return false;
    }
    return scanProcessGroup(pgid);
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
 * Job liveness: a tracked job is alive if its pid is alive (start-time
 * matched) OR any process in its process group is alive — covering
 * subprocesses and background jobs that outlive their parent. null when
 * the group scan is unavailable and no pid is known (unknown =>
 * conservative keep). Windows: no process groups — only the main pid is
 * checked, so a permit is released once the main pid dies even if children
 * survive (documented limitation; adapters kill the tree via taskkill /T).
 * One-off; see livenessChecker for batching.
 */
export function jobAlive(pid?: number, pgid?: number, pidStartTime?: string, platform: NodeJS.Platform = process.platform, ps?: PsRunner): boolean | null {
  return livenessChecker({ platform, ps })(pid, pgid, pidStartTime);
}

/**
 * Whether /proc/<pid>/stat, from field 3 on, is that of a process that exited
 * but was never reaped, which a container's init may leave for good. With
 * threads left (field 20), only the main one has exited.
 */
function hasExited(fields: string[]): boolean {
  return (fields[0] === "Z" || fields[0] === "X") && Number(fields[17]) <= 1;
}

/**
 * Scan /proc for any live process whose pgrp matches pgid. null = /proc unavailable.
 * A zombie is not live: a container's init may never reap the orphans it inherits.
 */
function scanProcessGroup(pgid: number): boolean | null {
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      const pgrp = Number(fields[2]); // field 5 overall
      if (pgrp === pgid && !hasExited(fields)) return true;
    } catch {
      /* process vanished mid-scan */
    }
  }
  return false;
}

/**
 * Start time of a pid, recorded when a job attaches (pid-reuse-safe
 * association): /proc/<pid>/stat field 22 on Linux, `ps` lstart epoch
 * seconds on macOS (via the identity ProcReader). undefined elsewhere or
 * when unreadable — the permit is then checked for existence only.
 */
export function processStartTime(pid: number, platform: NodeJS.Platform = process.platform, ps?: PsRunner): string | undefined {
  if (platform === "darwin") return psReader(ps ?? runPs).stat(pid)?.startTime;
  if (isWindows(platform)) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    const fields = stat.slice(close + 2).split(" ");
    return fields[19];
  } catch {
    return undefined;
  }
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
