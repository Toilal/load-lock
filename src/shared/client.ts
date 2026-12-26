/**
 * NDJSON transport client for the load-lock daemon, shared by the CLI, the
 * MCP server, the OpenCode plugin and the harness hooks.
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
import { join } from "node:path";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { JOB_MARK_ENV } from "./job-mark.js";
import { MAX_LINE_BYTES, MAX_WAIT_MS, ProtocolError, type AcquireResult, type ClaimResult, type EventsResult, type MachineEvent } from "./protocol.js";
import { cursorAt, pullNewEvents, type EventCursor } from "./event-cursor.js";
import { createStateDir, PRIVATE_DIR_MODE, PRIVATE_FILE_MODE } from "./permissions.js";
import { isWindows, mainSocketPath, omacSandboxMarker, probeTransport, sandboxSocketPath, socketPath as defaultSocket, stateDir as defaultStateDir } from "./transport.js";
import { packageVersion, packageRoot } from "./version.js";
import { resolveDaemonEntry } from "./installs.js";

export interface ClientOptions {
  socket?: string;
  stateDir?: string;
  spawnDaemon?: boolean; // default true
}

const RECONNECT_BASE_MS = 250;
const RECONNECT_MAX_MS = 10_000;

/** How long to wait for an answer: longer than the wait an `acquire` asks for. */
function answerTimeoutMs(method: string, params: Record<string, unknown>): number {
  const waitMs = method === "acquire" ? Number(params.waitMs) || 0 : 0;
  return Math.max(20_000, Math.min(waitMs, MAX_WAIT_MS) + 10_000);
}

export interface RequestOptions {
  /** Default: long enough for the wait that the call asks for. */
  timeoutMs?: number;
  /** The agent asking: the answer has its `pending`. */
  agentId?: string;
  /** Gives the call up. */
  signal?: AbortSignal;
  /** False for a call that must not start a daemon: it fails when none runs. Default: what the client allows. */
  spawnDaemon?: boolean;
}

type EventCallback = (ev: Record<string, unknown>) => void;

export interface WatchOptions {
  /** Deliver first the events after this cursor. */
  after?: EventCursor;
  /** Default true. False for a consumer that reconnects and catches up by itself: the subscription ends with the connection. */
  reconnect?: boolean;
  /** False when even the first attempt must not start a daemon. Default: what the client allows. */
  spawnDaemon?: boolean;
}

interface Subscription {
  agentId: string;
  onEvent: EventCallback;
  reconnect: boolean;
  /** The last event delivered. Absent until the daemon has answered. */
  cursor?: EventCursor;
  /** Events pushed while those missed are not delivered yet. Null once caught up. */
  held: Record<string, unknown>[] | null;
  /** Aborted once closed or replaced. */
  ended: AbortController;
  /** Ends the wait before the next attempt. */
  retry?: () => void;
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
  private subscription: Subscription | null = null;
  private retired = false;
  /** The calls given up whose answer is awaited, to give back what it obtains. */
  private givenUp = new Set<Promise<void>>();
  /** Optional disconnect notifications (dashboard feeds and other watchers). */
  private disconnectCbs: Array<() => void> = [];
  private connecting: { promise: Promise<void>; spawn: boolean } | null = null;
  /** How many times close() was called. */
  private closes = 0;
  /** Aborted by close(), then replaced. */
  private closing = new AbortController();
  private opts: Required<Omit<ClientOptions, "stateDir">> & { stateDir?: string };

  constructor(opts: ClientOptions = {}) {
    this.opts = { spawnDaemon: opts.spawnDaemon ?? true, socket: opts.socket ?? "", stateDir: opts.stateDir };
  }

  private socketPath(): string {
    return this.opts.socket || defaultSocket();
  }

  stateDirPath(): string {
    return this.opts.stateDir || defaultStateDir();
  }

  /** Connect, spawning the daemon if allowed. Concurrent callers share one attempt. */
  connect(opts: Pick<RequestOptions, "spawnDaemon"> = {}): Promise<void> {
    return this.reach(opts.spawnDaemon ?? true);
  }

  /** The agent is gone: no call starts a daemon any more, and the request of an `acquire` given up keeps its place in the queue. */
  retire(): void {
    this.retired = true;
    this.opts.spawnDaemon = false;
  }

  /** Resolves once what the calls given up so far obtain is given back, or the connection is lost. */
  async givenBack(): Promise<void> {
    await Promise.all(this.givenUp);
  }

  /** Whether the answer of a call given up is awaited, or what it obtained is being given back. */
  givingBack(): boolean {
    return this.givenUp.size > 0;
  }

  /** Connect. `spawn` false never starts a daemon, but joins an attempt that may. */
  private async reach(spawn: boolean): Promise<void> {
    const closes = this.closes;
    while (!this.sock || this.sock.destroyed) {
      const current = this.connecting;
      if (!current) {
        const attempt = {
          spawn,
          promise: this.establish(spawn).finally(() => {
            if (this.connecting === attempt) this.connecting = null;
          }),
        };
        this.connecting = attempt;
        return attempt.promise;
      }
      try {
        return await current.promise;
      } catch (err) {
        if (current.spawn || !spawn) throw err;
        this.assertNotClosed(closes);
      }
    }
  }

  private async establish(spawn: boolean): Promise<void> {
    const closes = this.closes;
    let refused: string | undefined;
    for (const path of this.opts.socket ? [this.opts.socket] : defaultSockets()) {
      try {
        await this.tryConnect(path, closes);
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EACCES") refused ??= path;
      }
      this.assertNotClosed(closes);
    }
    if (refused) throw new ProtocolError("unavailable", accessDenied(refused));
    if (noSpawnRequested()) {
      throw new ProtocolError("unavailable", noSpawnError(this.socketPath()), NOTHING_ANSWERS);
    }
    if (!spawn || !this.opts.spawnDaemon) {
      throw new ProtocolError("unavailable", notRunning(this.socketPath()), NOTHING_ANSWERS);
    }
    try {
      await ensureDaemon(this.stateDirPath(), this.socketPath(), this.closing.signal);
    } catch (err) {
      this.assertNotClosed(closes);
      throw err;
    }
    await this.tryConnect(this.socketPath(), closes);
  }

  private assertNotClosed(closes: number): void {
    if (this.closes !== closes) throw new ProtocolError("unavailable", "the client was closed");
  }

  private tryConnect(path: string, closes: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = connect(path);
      sock.once("connect", () => {
        try {
          this.assertNotClosed(closes);
        } catch (err) {
          sock.destroy();
          reject(err);
          return;
        }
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
    if (this.sock) this.dropped(this.sock);
    this.sock = sock;
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.event === true) {
          this.handlePush(msg);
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
    // "close" always follows, and does the work.
    sock.on("error", () => {});
    sock.on("close", () => this.dropped(sock));
    this.subscription?.retry?.();
  }

  private dropped(sock: Socket): void {
    if (this.sock !== sock) return;
    this.sock = null;
    this.failAll(new ProtocolError("unavailable", "daemon connection closed"));
    const sub = this.subscription;
    if (sub && !sub.reconnect) this.subscription = null;
    else if (sub && sub.held === null) {
      sub.held = [];
      void delay(RECONNECT_BASE_MS, undefined, { signal: sub.ended.signal })
        .then(() => this.subscribe(sub, false))
        .catch(() => {});
    }
    this.fireDisconnect();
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

  /**
   * Issue one RPC. Reconnects once if the connection was lost. What an
   * `acquire` given up obtains is given back once answered, as is the permit of
   * a `claim` that was aborted. One that timed out keeps it: its caller, still
   * there, finds the permit by asking again.
   */
  async request<T = any>(method: string, params: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<T> {
    const { timeoutMs = answerTimeoutMs(method, params), agentId, signal, spawnDaemon = true } = opts;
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
    const line = JSON.stringify({ id, method, params, clientVersion: packageVersion(), clientRoot: packageRoot(), agentId });
    if (Buffer.byteLength(line) > MAX_LINE_BYTES) {
      throw new ProtocolError("invalid", `${method}: the request is longer than ${MAX_LINE_BYTES} bytes`);
    }
    signal?.throwIfAborted();
    if (!this.sock || this.sock.destroyed) await this.reach(spawnDaemon);
    signal?.throwIfAborted();
    const sock = this.ensureSock();
    return new Promise<T>((resolve, reject) => {
      const giveUp = (err: unknown): void => {
        settled();
        if (method === "acquire" || (method === "claim" && signal?.aborted)) {
          const done = new Promise<void>((resolve) =>
            this.pending.set(id, { resolve: (late: AcquireResult | ClaimResult) => resolve(this.giveBack(method, late, params.session)), reject: () => resolve() }),
          ).finally(() => this.givenUp.delete(done));
          this.givenUp.add(done);
        } else this.pending.delete(id);
        // The daemon must not claim for this call any more, nor keep it until the end of its wait.
        if (method === "acquire" && Number(params.waitMs) > 0) this.request("end_wait", { callId: id }).catch(() => {});
        reject(err);
      };
      const timer = setTimeout(
        () => giveUp(new ProtocolError("unavailable", `timeout waiting for daemon response to ${method}`)),
        timeoutMs,
      );
      const onAbort = (): void => giveUp(signal!.reason);
      const settled = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (v) => {
          settled();
          resolve(v);
        },
        reject: (e) => {
          settled();
          reject(e);
        },
      });
      sock.write(line + "\n");
    });
  }

  /** Tell the daemon that nobody reads this answer: it takes back what no other call relies on. */
  private async giveBack(method: "acquire" | "claim", late: AcquireResult | ClaimResult, session: unknown): Promise<void> {
    const { entry } = late;
    // A daemon that does not count the calls would take the permit from another client.
    if (!entry || (method === "acquire" && !("counted" in late))) return;
    if (this.retired && !entry.permitToken) return;
    const undo = entry.permitToken
      ? this.request("release", { permitToken: entry.permitToken, givenUp: true, session })
      : this.request("cancel", { requestId: entry.requestId, agentId: entry.agentId, givenUp: true, session });
    await undo.catch(() => {});
  }

  /**
   * Subscribe to daemon events targeted at agentId (or "*" for all), in place
   * of any earlier subscription. It lasts until close(): when the connection
   * drops, the client reconnects by itself and delivers the events it missed,
   * the newest 500 at most.
   * Those come from an `events` pull, so `offered` ones carry no token for "*"
   * (see shared/offers.ts). A `watch_started` push opens each connection.
   * Only the first attempt may start a daemon: one that was stopped stays so
   * until a request, whose connection the subscription takes at once.
   *
   * Resolves once subscribed, however long the daemon takes to be reachable;
   * rejects when the daemon refuses, or on close().
   */
  async watch(agentId: string, onEvent: EventCallback, opts: WatchOptions = {}): Promise<void> {
    const sub: Subscription = { agentId, onEvent, reconnect: opts.reconnect ?? true, cursor: opts.after, held: [], ended: new AbortController() };
    this.endSubscription();
    this.subscription = sub;
    await this.subscribe(sub, true, opts.spawnDaemon);
  }

  private endSubscription(): void {
    this.subscription?.ended.abort();
    this.subscription?.retry?.();
    this.subscription = null;
  }

  private async subscribe(sub: Subscription, first: boolean, spawn = first): Promise<void> {
    for (let wait = RECONNECT_BASE_MS; this.subscription === sub; wait = Math.min(wait * 2, RECONNECT_MAX_MS)) {
      try {
        return await this.trySubscribe(sub, spawn && wait === RECONNECT_BASE_MS);
      } catch (err) {
        const unreachable = err instanceof ProtocolError ? err.code === "unavailable" : true;
        if (first && !(unreachable && sub.reconnect)) {
          if (this.subscription === sub) this.subscription = null;
          throw err;
        }
      }
      if (this.subscription !== sub) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait);
        sub.retry = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      sub.retry = undefined;
    }
    throw new ProtocolError("unavailable", "the subscription was closed");
  }

  private async trySubscribe(sub: Subscription, spawn: boolean): Promise<void> {
    await this.reach(spawn);
    const sock = this.sock;
    const assertCurrent = (): void => {
      if (this.subscription !== sub || !sock || this.sock !== sock || sock.destroyed) {
        throw new ProtocolError("unavailable", "daemon connection closed");
      }
    };
    assertCurrent();
    sub.held = [];
    const from = sub.cursor;
    await this.request("watch", { agentId: sub.agentId });
    assertCurrent();
    let missed: MachineEvent[] = [];
    if (from) {
      const pulled = await pullNewEvents(this, from, sub.agentId === "*" ? {} : { agentId: sub.agentId });
      assertCurrent();
      sub.cursor = pulled.cursor;
      missed = pulled.events;
    }
    const held = sub.held;
    sub.held = null;
    for (const ev of missed) this.emit(sub, { ...ev, event: true });
    for (const ev of held) this.deliver(sub, ev);
  }

  private handlePush(msg: Record<string, unknown>): void {
    const sub = this.subscription;
    if (!sub) return;
    if (msg.type === "watch_started") {
      sub.cursor ??= cursorAt(msg as unknown as EventsResult);
      this.emit(sub, msg);
    } else if (sub.held) sub.held.push(msg);
    else this.deliver(sub, msg);
  }

  private deliver(sub: Subscription, ev: Record<string, unknown>): void {
    if (typeof ev.id === "number") {
      if (sub.cursor && ev.id <= sub.cursor.id) return;
      sub.cursor = { ...sub.cursor, id: ev.id };
    }
    this.emit(sub, ev);
  }

  private emit(sub: Subscription, ev: Record<string, unknown>): void {
    if (this.subscription !== sub) return;
    // The daemon still pushes for the earlier subscriptions of the connection.
    const wanted = [undefined, "*", sub.agentId].includes(ev.targetAgent as string | undefined);
    if (sub.agentId !== "*" && !wanted) return;
    try {
      sub.onEvent(ev);
    } catch {
      /* consumer errors must not break the subscription */
    }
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
    this.closes++;
    this.closing.abort();
    this.closing = new AbortController();
    this.connecting = null;
    this.endSubscription();
    this.sock?.destroy();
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

const NOTHING_ANSWERS = { nothingAnswers: true };

/** Whether a client that may not start a daemon failed because none listens: not for a refused access, nor for one that answers badly. */
export function nothingAnswers(err: unknown): boolean {
  return err instanceof ProtocolError && err.details === NOTHING_ANSWERS;
}

/** Copied by plugins/hermes/tools.py. */
export const NO_DAEMON_BRIEF = "No load-lock daemon is running. The next load-lock tool call or `load-lock service start` starts one.";

/** What a session is told, in place of the state of the machine, when its client could not reach a daemon, nor start one if it may. */
export function unreachableBrief(err: unknown): string {
  if (nothingAnswers(err) && !noSpawnRequested()) return NO_DAEMON_BRIEF;
  return `load-lock daemon is not reachable right now: ${(err as Error).message}\nEach load-lock tool call tries again.`;
}

function notRunning(sockPath: string): string {
  return `load-lock daemon is not running on ${sockPath}: it starts with the next load-lock tool call, or with \`load-lock service start\``;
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
  const own = join(packageRoot(), "dist", "core", "daemon-main.js");
  // Issue #39: a harness (e.g. opencode's timestamped plugin cache) may
  // prune this copy's directory while a session still executes it from
  // memory — resolve to the PATH-installed CLI's daemon entry instead of
  // spawning an ENOENT forever.
  return resolveDaemonEntry(own);
}

function startFailure(stateDir: string, sockPath: string): string {
  const command = [process.execPath, daemonMainPath(), "--state-dir", stateDir, "--socket", sockPath].map((word) => JSON.stringify(word)).join(" ");
  return (
    `load-lock daemon did not come up within 10s on ${sockPath}: the end of ${join(stateDir, "daemon.log")} says why, if it got that far; ` +
    `else start it in a terminal to see: ${command}`
  );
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

/** Idempotently ensure a daemon is running and listening on `sockPath`. Aborting `signal` ends the wait. */
export async function ensureDaemon(stateDir: string, sockPath: string, signal?: AbortSignal): Promise<void> {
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
      await delay(250, undefined, { signal });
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
          // It outlives the job whose command may have started it, and is not of that job.
          env: { ...process.env, LOAD_LOCK_DAEMON_SPAWNED: "1", [JOB_MARK_ENV]: undefined },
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
      await delay(250, undefined, { signal });
    }
    throw new ProtocolError("unavailable", startFailure(stateDir, sockPath));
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
