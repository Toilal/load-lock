/**
 * NDJSON transport client for the load-lock daemon, shared by the CLI, the
 * MCP server, and harness hook scripts. The OpenCode plugin ships a
 * self-contained copy of this logic (see adapters/opencode).
 *
 * Transport: Unix-domain socket on POSIX, named pipe (`\\.\pipe\load-lock-<user>`)
 * on Windows — Node's `net` handles both transparently, so only endpoint
 * resolution differs (see shared/transport.ts).
 *
 * Auto-spawn: if the daemon endpoint is absent, exactly one client becomes
 * the spawner (serialized by a mkdir-based lock — atomic on POSIX and on
 * NTFS) and starts a detached daemon; losers wait for the endpoint to
 * appear. The daemon itself takes `daemon.lock` before anything else, so a
 * double-spawn is harmless (the loser exits).
 *
 * Client-only mode (LOAD_LOCK_NO_SPAWN): sandboxed clients must be thin
 * clients of the HOST daemon. A sandbox-local daemon is useless (it cannot
 * see host processes or host-wide load) and hides the failure — so when the
 * env var is set (any non-empty value except "0"), no daemon is ever
 * auto-spawned here or in ensureDaemon(); an unreachable endpoint fails
 * loudly with a pointer to the Sandboxes section of docs/OPERATIONS.md.
 * Inside an omac sandbox this is the default even without the env var
 * (issue #109): omac profiles can only allow variables, not set them, so
 * the client detects omac's sandbox-only markers itself (see
 * omacSandboxMarker in shared/transport.ts). LOAD_LOCK_NO_SPAWN=0 is the
 * explicit override.
 */
import { connect, Socket } from "node:net";
import { mkdirSync, rmSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_LINE_BYTES, ProtocolError } from "./protocol.js";
import { createStateDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./permissions.js";
import { socketPath as defaultSocket, stateDir as defaultStateDir } from "../core/persist.js";
import { isWindows, mainSocketPath, omacSandboxMarker, probeTransport, sandboxSocketPath } from "./transport.js";
import { packageVersion, packageRoot } from "./version.js";
import { resolveDaemonEntry } from "./installs.js";

export interface ClientOptions {
  socket?: string;
  stateDir?: string;
  spawnDaemon?: boolean; // default true
}

/**
 * The sockets a client tries, in order. After the default sandbox socket
 * comes the main one: a daemon older than the sandbox socket serves only
 * that one, and grants on the whole state dir still reach it.
 */
function defaultSockets(): string[] {
  const path = defaultSocket();
  if (isWindows() || process.env.LOAD_LOCK_SOCKET) return [path];
  const dir = defaultStateDir();
  return path === sandboxSocketPath(dir) ? [path, mainSocketPath(dir)] : [path];
}

/** The socket a client with no explicit one reaches a daemon on, else the first it tries. */
export async function answeringSocket(): Promise<string> {
  const paths = defaultSockets();
  for (const path of paths) if (await probeTransport(path)) return path;
  return paths[0];
}

export class LLClient {
  private sock: Socket | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private eventCb: ((ev: Record<string, unknown>) => void) | null = null;
  /** Optional disconnect notifications (dashboard feeds and other watchers). */
  private disconnectCbs: Array<() => void> = [];
  private buf = "";
  private connecting: Promise<void> | null = null;
  private opts: Required<Omit<ClientOptions, "stateDir">> & { stateDir?: string };

  constructor(opts: ClientOptions = {}) {
    this.opts = { spawnDaemon: opts.spawnDaemon ?? true, socket: opts.socket ?? "", stateDir: opts.stateDir };
  }

  private socketPath(): string {
    return this.opts.socket || defaultSocket();
  }

  private stateDirPath(): string {
    return this.opts.stateDir || defaultStateDir();
  }

  /** Connect, spawning the daemon if allowed. Concurrent callers share one attempt. */
  connect(): Promise<void> {
    this.connecting ??= this.establish().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async establish(): Promise<void> {
    let refused: string | undefined;
    for (const path of this.opts.socket ? [this.opts.socket] : defaultSockets()) {
      try {
        await this.tryConnect(path);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EACCES") refused ??= path;
      }
    }
    if (refused) throw new ProtocolError("unavailable", accessDenied(refused));
    if (noSpawnRequested()) {
      throw new ProtocolError("unavailable", noSpawnError(this.socketPath()));
    }
    if (!this.opts.spawnDaemon) {
      throw new ProtocolError("unavailable", `load-lock daemon is not running on ${this.socketPath()}`);
    }
    await ensureDaemon(this.stateDirPath(), this.socketPath());
    await this.tryConnect(this.socketPath());
  }

  private tryConnect(path: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = connect(path);
      sock.once("connect", () => {
        this.attach(sock);
        resolve();
      });
      sock.once("error", (err) => {
        sock.destroy();
        reject(err);
      });
    });
  }

  private attach(sock: Socket): void {
    this.sock = sock;
    sock.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.event === true) {
          this.eventCb?.(msg);
          continue;
        }
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new ProtocolError(msg.error?.code ?? "internal", msg.error?.message ?? "daemon error", msg.error?.details));
        }
      }
    });
    sock.on("error", () => {
      this.failAll(new ProtocolError("unavailable", "daemon connection lost"));
      this.sock = null;
      this.fireDisconnect();
    });
    sock.on("close", () => {
      this.failAll(new ProtocolError("unavailable", "daemon connection closed"));
      this.sock = null;
      this.fireDisconnect();
    });
  }

  private fireDisconnect(): void {
    // Callbacks stay registered: a long-lived consumer (e.g. a dashboard
    // feed) reconnects and must keep hearing about later disconnects.
    // Copy first — a callback may (un)register during iteration.
    for (const cb of [...this.disconnectCbs]) {
      try {
        cb();
      } catch {
        /* consumer errors must not break reconnect bookkeeping */
      }
    }
  }

  private failAll(err: ProtocolError): void {
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }

  private ensureSock(): Socket {
    if (!this.sock || this.sock.destroyed) throw new ProtocolError("unavailable", "not connected");
    return this.sock;
  }

  /** Issue one RPC. Reconnects once if the connection was lost. */
  async request<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20_000): Promise<T> {
    if (method === "acquire" && params.labelPrefix === undefined) {
      // Sandbox wrapper tagging (LOAD_LOCK_LABEL_PREFIX): applied by the
      // shared client so every adapter (CLI, MCP, plugin, hooks) gets it.
      const prefix = envLabelPrefix();
      if (prefix) params = { ...params, labelPrefix: prefix };
    }
    const id = this.nextId++;
    // clientVersion: lets the daemon detect version skew and self-restart
    // onto newer on-disk code (pre-handshake daemons ignore the field);
    // clientRoot: this copy's location, recorded as a known runtime copy
    // (issue #52), never as the code to restart onto.
    const line = JSON.stringify({ id, method, params, clientVersion: packageVersion(), clientRoot: packageRoot() });
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      throw new ProtocolError("invalid", `${method}: the request is longer than ${MAX_LINE_BYTES} bytes`);
    }
    if (!this.sock || this.sock.destroyed) await this.connect();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ProtocolError("unavailable", `timeout waiting for daemon response to ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const sock = this.ensureSock();
      sock.write(line + "\n");
    });
  }

  /** Subscribe to daemon events targeted at agentId (or "*" for all). */
  async watch(agentId: string, onEvent: (ev: Record<string, unknown>) => void): Promise<void> {
    this.eventCb = onEvent;
    await this.request("watch", { agentId });
  }

  /**
   * Register a callback fired whenever the daemon connection drops (socket
   * closed or errored) — including after later reconnects; the callback
   * stays registered until its unregister function is called. Dashboard
   * feeds use this to reconnect and resume from their event cursor.
   */
  onDisconnect(cb: () => void): () => void {
    this.disconnectCbs.push(cb);
    return () => {
      this.disconnectCbs = this.disconnectCbs.filter((c) => c !== cb);
    };
  }

  close(): void {
    this.sock?.destroy();
    this.sock = null;
  }
}

// ------------------------------------------------------------------- spawning

/**
 * Why auto-spawn is disabled, or undefined when spawning is allowed.
 * LOAD_LOCK_NO_SPAWN set to any non-empty value except "0" forbids
 * auto-spawning a daemon; set it inside OS-level sandboxes (bubblewrap,
 * Docker, ...) so a sandbox-local daemon is never silently spawned and an
 * unreachable host socket fails loudly instead. Inside an omac sandbox
 * (omacSandboxMarker) client-only mode is the default; LOAD_LOCK_NO_SPAWN=0
 * explicitly overrides both.
 */
export function noSpawnReason(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.LOAD_LOCK_NO_SPAWN;
  if (v === "0") return undefined;
  if (v !== undefined && v !== "") return "LOAD_LOCK_NO_SPAWN is set";
  const marker = omacSandboxMarker(env);
  if (marker) return `running inside an omac sandbox: ${marker} is set`;
  return undefined;
}

/** Client-only mode: true when auto-spawning a daemon is forbidden. */
export function noSpawnRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return noSpawnReason(env) !== undefined;
}

/**
 * Env-supplied holder-label prefix (LOAD_LOCK_LABEL_PREFIX), applied to
 * every acquire so sandboxed clients are identifiable in the dashboard
 * (e.g. "omac:issue-42 build"). An explicit labelPrefix param wins.
 */
export function envLabelPrefix(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const v = env.LOAD_LOCK_LABEL_PREFIX?.trim();
  return v || undefined;
}

function accessDenied(sockPath: string): string {
  return (
    `access to the load-lock socket ${sockPath} is denied: it belongs to another user, or a sandbox forbids it — ` +
    `see "Sharing the daemon with a group" and "Sandboxes" in docs/OPERATIONS.md`
  );
}

function noSpawnError(sockPath: string): string {
  return (
    `load-lock daemon is not reachable at ${sockPath} and auto-spawn is disabled (${noSpawnReason() ?? "LOAD_LOCK_NO_SPAWN is set"}): ` +
    `this client is client-only and started no daemon. Run the daemon on the host machine ` +
    `(e.g. load-lock service start) and bridge its sandbox socket directory (<state dir>/sandbox) into this sandbox, ` +
    `then point LOAD_LOCK_SOCKET at the bridged path — see the "Sandboxes" section of ` +
    `docs/OPERATIONS.md for per-sandbox recipes (bubblewrap/omac, Docker, seatbelt, WSL2). ` +
    `To allow spawning a daemon here instead, set LOAD_LOCK_NO_SPAWN=0.`
  );
}

function daemonMainPath(): string {
  if (process.env.LOAD_LOCK_DAEMON_BIN) return process.env.LOAD_LOCK_DAEMON_BIN;
  const here = dirname(fileURLToPath(import.meta.url)); // .../dist/shared
  const own = join(here, "..", "core", "daemon-main.js");
  // Issue #39: a harness (e.g. opencode's timestamped plugin cache) may
  // prune this copy's directory while a session still executes it from
  // memory — resolve to the PATH-installed CLI's daemon entry instead of
  // spawning an ENOENT forever.
  return resolveDaemonEntry(own);
}

/** Age of a spawn lock whose holder is taken for dead. */
const SPAWN_LOCK_STALE_MS = 15_000;

function spawnLockIsStale(lockDir: string): boolean {
  let since: unknown;
  try {
    since = JSON.parse(readFileSync(join(lockDir, "info"), "utf8"))?.ts;
  } catch {
    /* its holder has not written it yet, or died before it did */
  }
  const from = typeof since === "number" ? since : statSync(lockDir, { throwIfNoEntry: false })?.mtimeMs;
  return from !== undefined && Date.now() - from > SPAWN_LOCK_STALE_MS;
}

function removeSpawnLock(lockDir: string): void {
  try {
    rmSync(lockDir, { recursive: true, force: true });
  } catch (err) {
    // Others remove or fill the directory at the same time; the next attempt settles it.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "ENOENT" && !isWindows()) throw err;
  }
}

/** True when this process now holds the lock, false when another one does. Throws when the state dir is not usable. */
function takeSpawnLock(lockDir: string): boolean {
  try {
    mkdirSync(lockDir, { mode: PRIVATE_DIR_MODE }); // atomic on POSIX and NTFS
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Windows gives EPERM while another process is removing the directory.
    if (code !== "EEXIST" && !(isWindows() && code === "EPERM")) throw err;
    if (spawnLockIsStale(lockDir)) removeSpawnLock(lockDir);
    return false;
  }
  try {
    writeFileSync(join(lockDir, "info"), JSON.stringify({ pid: process.pid, ts: Date.now() }), { mode: PRIVATE_FILE_MODE });
    return true;
  } catch (err) {
    // ENOENT: another client judged the previous lock stale and removed this one.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    removeSpawnLock(lockDir);
    throw err;
  }
}

/** Idempotently ensure a daemon is running and listening on `sockPath`. */
export async function ensureDaemon(stateDir: string, sockPath: string): Promise<void> {
  if (noSpawnRequested()) {
    // Client-only mode: never spawn, even for direct callers.
    throw new ProtocolError("unavailable", noSpawnError(sockPath));
  }
  if (await probe(sockPath)) return;
  const lockDir = join(stateDir, "spawn.lock");
  let holding = false;
  try {
    createStateDir(stateDir);
    for (let i = 0; i < 60; i++) {
      holding = takeSpawnLock(lockDir);
      if (holding) break;
      if (await probe(sockPath)) return;
      await delay(250);
    }
  } catch (err) {
    throw new ProtocolError("unavailable", `cannot start the load-lock daemon, its state dir ${stateDir} is not usable: ${(err as Error).message}`);
  }
  try {
    if (holding) {
      // Re-check: another spawn may have won the race while we waited.
      if (!(await probe(sockPath))) {
        const child = spawn(process.execPath, [daemonMainPath(), "--state-dir", stateDir, "--socket", sockPath], {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, LOAD_LOCK_DAEMON_SPAWNED: "1" },
        });
        // Issue #39: an unreadable/vanished entry must surface as the
        // "did not come up" probe failure below, not crash the host process
        // with an uncaught ENOENT 'error' event.
        child.on("error", () => {});
        child.unref();
      }
    }
    for (let i = 0; i < 40; i++) {
      if (await probe(sockPath)) return;
      await delay(250);
    }
    throw new ProtocolError("unavailable", "load-lock daemon did not come up within 10s; run `load-lock doctor`");
  } finally {
    if (holding) removeSpawnLock(lockDir);
  }
}

function probe(sockPath: string): Promise<boolean> {
  return probeTransport(sockPath);
}

/** One-shot helper: connect (auto-spawning), run fn, close. */
export async function withClient<T>(fn: (c: LLClient) => Promise<T>, opts: ClientOptions = {}): Promise<T> {
  const c = new LLClient(opts);
  try {
    await c.connect();
    return await fn(c);
  } finally {
    c.close();
  }
}
