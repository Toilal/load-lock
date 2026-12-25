/**
 * `load-lock service start|stop|restart|status` (issue #38): daemon
 * lifecycle, extracted from main.ts so `service restart` and
 * `load-lock update` (which restarts after applying) compose the same
 * hardened stop + honest start paths instead of duplicating them.
 *
 *  - stop (hardened): SIGTERM → bounded wait → SIGKILL → verify the
 *    socket is actually free; crash leftovers cleaned either way. Only the
 *    pid the answering daemon gives in `hello` is ever signalled or, when
 *    none answers, the live process that `daemon.lock` names.
 *  - start (honest): auto-spawn via connect, hello confirmation;
 *    refusals name the conflicting pid.
 *  - restart: stop then start, reporting both phases; any failure names
 *    the phase and reason.
 *
 * Failures throw ServiceError (message + exit code); callers decide how
 * to exit so composition can annotate ("restart failed in the STOP
 * phase: ...").
 */
import { existsSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { answeringSocket, noSpawnReason, nothingAnswers, withClient } from "../shared/client.js";
import { isWindows, probeTransport } from "../shared/transport.js";
import { compareVersions, packageVersion, skewHint } from "../shared/version.js";
import { type HelloResult, ProtocolError } from "../shared/protocol.js";
import { rawHello, rawStatus } from "../shared/raw-hello.js";
import { lockHolder } from "../core/daemon-lock.js";
import { isProcessAlive } from "../core/daemon.js";
import { stateDir } from "../core/persist.js";
import { daemonElsewhere } from "../shared/runtimes.js";

/** A service-phase failure with the exit code the CLI should use. */
export class ServiceError extends Error {
  constructor(message: string, readonly exitCode: number = 70) {
    super(message);
  }
}

/** daemon.json contents, or null when missing/unreadable. */
export function readDaemonInfo(dir: string): { pid?: number; startedAt?: number; socket?: string } | null {
  try {
    return JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Poll the socket until nothing answers there (bounded). */
async function waitSocketFree(sockPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    if (!(await probeTransport(sockPath))) return true;
    if (Date.now() >= deadline) return false;
    await delay(100);
  }
}

/**
 * After contacting an older daemon, wait for it to come back running at
 * least `installed` (the version of this CLI copy). Resolves its hello
 * result, or null if it still runs older code (neither its own copy nor the
 * PATH install is that new).
 */
export async function awaitDaemonUpgraded(
  sockPath: string,
  timeoutMs: number,
  installed: string,
): Promise<Partial<HelloResult> | null> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    const h = await rawHello(sockPath, 1500);
    if (h && typeof h.daemonVersion === "string" && compareVersions(h.daemonVersion, installed) >= 0) return h;
    if (Date.now() >= deadline) return null;
    await delay(250);
  }
}

/**
 * Stop the daemon that holds the lock for `sock` without answering there: its
 * socket file was deleted, and it would listen again at its next sweep. The
 * start time in the lock proves that the pid is still that daemon.
 */
async function stopSilentDaemon(dir: string, sock: string, timeoutMs: number): Promise<string | null> {
  const holder = lockHolder(dir);
  if (!holder?.startTime || holder.socket !== sock) return null;
  const { pid, startTime } = holder;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    if (!isProcessAlive(pid, startTime)) return null;
    try {
      process.kill(pid, signal);
    } catch (e: any) {
      if (e?.code !== "ESRCH") throw new ServiceError(`cannot signal daemon pid ${pid}, which holds ${dir}: ${e?.message ?? e}`);
    }
    const deadline = Date.now() + timeoutMs;
    do {
      await delay(100);
      if (!isProcessAlive(pid, startTime)) return `daemon (pid ${pid}) stopped, which no longer answered on ${sock}`;
    } while (Date.now() < deadline);
  }
  throw new ServiceError(`daemon pid ${pid} did not stop within ${timeoutMs}ms even after SIGKILL — run \`load-lock doctor\``);
}

/** What becomes of the requests that wait on the daemon at `sock` once it stops; empty when none does. */
async function waitingNote(sock: string): Promise<string> {
  const pools = (await rawStatus(sock))?.pools ?? [];
  const queued = pools.reduce((n, p) => n + p.queue.length, 0);
  const offered = pools.reduce((n, p) => n + p.offers.length, 0);
  if (queued + offered === 0) return "";
  const one = queued + offered === 1;
  return (
    `; ${queued + offered} request${one ? " was" : "s were"} waiting (${queued} queued, ${offered} offered): ` +
    `${one ? "it is" : "they are"} back in the queue once a daemon runs, and an offer is made again with a new token`
  );
}

/**
 * Hardened stop: signal the daemon, wait bounded for its socket to go
 * silent, escalate to SIGKILL, and only report success once the endpoint
 * is verifiably free. A leftover silent socket file or daemon.json (crash
 * leftovers) is cleaned up either way. Returns the report line; throws
 * ServiceError on failure.
 */
export async function serviceStop(timeoutMs: number): Promise<string> {
  const dir = stateDir();
  let sock = await answeringSocket();
  let answering = await probeTransport(sock);
  const clientOnly = noSpawnReason();
  if (!answering && !clientOnly && !process.env.LOAD_LOCK_SOCKET) {
    const other = await daemonElsewhere(dir, sock);
    if (other) {
      sock = other.socket;
      answering = true;
    }
  }
  if (!answering) {
    if (clientOnly) return `no daemon answers on ${sock}; nothing cleaned, this client is client-only (${clientOnly})`;
    const silent = await stopSilentDaemon(dir, sock, timeoutMs);
    // Nothing is listening: clean crash leftovers.
    try {
      if (!isWindows() && existsSync(sock)) unlinkSync(sock);
    } catch {
      /* ignore */
    }
    try {
      rmSync(join(dir, "daemon.json"), { force: true });
    } catch {
      /* ignore */
    }
    return silent ?? "no running daemon found (stale files cleaned)";
  }
  // Only the pid the answering daemon gives is signalled. The hello carries
  // no version: stopping must not make the daemon look for newer code.
  const hello = await rawHello(sock, Math.max(1500, timeoutMs));
  if (hello?.sandbox) {
    throw new ServiceError(`${sock} is the daemon's sandbox socket, so nothing was signalled — stop or restart the daemon on the host`);
  }
  const pid = hello?.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    const named = readDaemonInfo(dir)?.pid;
    throw new ServiceError(
      `the socket ${sock} answers but the daemon did not give its pid, so nothing was signalled` +
        (typeof named === "number" ? ` (daemon.json names pid ${named}: check that it is a load-lock daemon before stopping it yourself)` : "") +
        ` — run \`load-lock doctor\``,
    );
  }
  const waiting = await waitingNote(sock);
  let how = "SIGTERM";
  let stopped = false;
  try {
    process.kill(pid, "SIGTERM");
  } catch (e: any) {
    if (e?.code !== "ESRCH") throw new ServiceError(`cannot signal daemon pid ${pid}: ${e?.message ?? e}`);
    stopped = await waitSocketFree(sock, timeoutMs);
    if (!stopped) {
      throw new ServiceError(
        `the daemon on ${sock} gives pid ${pid}, which does not exist here, so nothing was signalled — ` +
          `it runs in another PID namespace: stop or restart it there`,
      );
    }
  }
  if (!stopped) stopped = await waitSocketFree(sock, timeoutMs);
  if (!stopped) {
    how = "SIGKILL";
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* already dead */
    }
    stopped = await waitSocketFree(sock, timeoutMs);
  }
  if (!stopped) {
    throw new ServiceError(`daemon pid ${pid} did not stop within ${timeoutMs}ms even after SIGKILL — run \`load-lock doctor\``);
  }
  try {
    if (!isWindows() && existsSync(sock)) unlinkSync(sock);
  } catch {
    /* ignore */
  }
  try {
    rmSync(join(dir, "daemon.json"), { force: true });
  } catch {
    /* ignore */
  }
  return `daemon (pid ${pid}) stopped${how === "SIGKILL" ? " (required SIGKILL after SIGTERM)" : ""}${waiting}`;
}

/** The daemon that serves the state dir on another socket than `sock`. */
async function holderElsewhere(dir: string, sock: string): Promise<{ pid: number; socket: string } | null> {
  const locked = lockHolder(dir);
  return locked && locked.socket !== sock && isProcessAlive(locked.pid, locked.startTime) ? locked : daemonElsewhere(dir, sock);
}

/** The daemon's `hello`, or why there is none; `running` is null when one listens, or may, without answering. Never starts one. */
export async function serviceStatus(): Promise<{ running: true; hello: HelloResult } | { running: false | null; socket: string; reason: string }> {
  try {
    return { running: true, hello: await withClient((c) => c.request<HelloResult>("hello", {}, { timeoutMs: 5_000 }), { spawnDaemon: false }) };
  } catch (e) {
    if (!(e instanceof ProtocolError && e.code === "unavailable")) throw e;
    const socket = await answeringSocket();
    if (!nothingAnswers(e)) return { running: null, socket, reason: `no answer from the daemon on ${socket}: ${e.message}` };
    const other = await holderElsewhere(stateDir(), socket);
    const reason =
      `daemon not running on ${socket}` +
      (other ? `; daemon pid ${other.pid} serves ${stateDir()} on ${other.socket}` : "") +
      (noSpawnReason() ? `, or out of reach of this client: ${e.message}` : "");
    return { running: false, socket, reason };
  }
}

/**
 * Honest start: connecting auto-spawns a detached daemon (see
 * shared/client.ts); hello confirms it is up. Refusals name the
 * conflicting pid. Returns the report line; throws ServiceError on
 * failure.
 */
export async function serviceStart(timeoutMs: number): Promise<string> {
  let sock = await answeringSocket();
  const already = await probeTransport(sock);
  const installed = packageVersion();
  const running = already ? "daemon was already running" : "daemon started, running";
  try {
    const r = (await withClient((c) => c.request("hello", {}, { timeoutMs }))) as any;
    sock = await answeringSocket();
    const dv = typeof r.daemonVersion === "string" ? r.daemonVersion : undefined;
    if (dv && compareVersions(dv, installed) < 0) {
      if (r.sandbox) return `${running} on pid ${r.pid} (${sock}), daemon v${dv} — older than this CLI v${installed}; ${skewHint(true)}`;
      // The handshake lets this old daemon self-restart if it finds newer
      // code; see whether it does.
      const up = await awaitDaemonUpgraded(sock, 8000, installed);
      if (up) {
        return `daemon self-restarted ${r.pid} -> ${up.pid} (v${dv} -> v${up.daemonVersion}), running on ${sock}`;
      }
      return (
        `${running} on pid ${r.pid} (${sock}), daemon v${dv} — older than this CLI v${installed}, and neither its own ` +
        `copy nor the PATH install is newer; run \`load-lock service restart\` from this copy to move it (see docs/OPERATIONS.md)`
      );
    }
    return `${running} on pid ${r.pid} (${sock})${dv ? `, daemon v${dv}` : ""}`;
  } catch (e) {
    if (await probeTransport(sock)) {
      // Something owns the endpoint. Name it.
      const hello = await rawHello(sock, 1500);
      if (hello && typeof hello.pid === "number") {
        throw new ServiceError(
          `start refused: socket answered from pid ${hello.pid} — another daemon owns ${sock}; ` +
            `if it is stale, run \`load-lock service stop\` first`,
        );
      }
      const info = readDaemonInfo(stateDir());
      if (info && typeof info.pid === "number") {
        throw new ServiceError(
          `socket ${sock} answers but the daemon did not respond (daemon.json names pid ${info.pid}) — likely hung; ` +
            `check that this pid is a load-lock daemon, then stop it yourself`,
        );
      }
      throw new ServiceError(`start refused: ${sock} is in use but nothing responsive owns it — run \`load-lock doctor\``);
    }
    const holder = await holderElsewhere(stateDir(), sock);
    if (holder) {
      throw new ServiceError(
        `start refused: daemon pid ${holder.pid} already serves ${stateDir()} on ${holder.socket}, not on ${sock} — ` +
          `use that socket, run \`load-lock service stop\` without LOAD_LOCK_SOCKET, or use another state dir (LOAD_LOCK_STATE_DIR)`,
      );
    }
    throw e;
  }
}

/**
 * `service restart` (issue #38): hardened stop, then honest start — both
 * phases reported; a failure names the phase and reason. Stopping when
 * nothing runs is fine: the start phase simply spawns a fresh daemon.
 */
export async function serviceRestart(stopTimeoutMs = 5000, startTimeoutMs = 10_000): Promise<{ stop: string; start: string }> {
  const clientOnly = noSpawnReason();
  if (clientOnly) {
    throw new ServiceError(`restart refused, nothing was stopped: this client is client-only (${clientOnly}) and could not start the daemon again — run it on the host`);
  }
  let stop: string;
  try {
    stop = await serviceStop(stopTimeoutMs);
  } catch (e) {
    const reason = e instanceof ServiceError ? e.message : String((e as Error)?.message ?? e);
    throw new ServiceError(`restart failed in the STOP phase: ${reason}`, e instanceof ServiceError ? e.exitCode : 70);
  }
  let start: string;
  try {
    start = await serviceStart(startTimeoutMs);
  } catch (e) {
    const reason = e instanceof ServiceError ? e.message : String((e as Error)?.message ?? e);
    throw new ServiceError(
      `restart failed in the START phase (stop phase succeeded: ${stop}) — ${reason}`,
      e instanceof ServiceError ? e.exitCode : 70,
    );
  }
  return { stop, start };
}
