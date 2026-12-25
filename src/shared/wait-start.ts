import { setTimeout as delay } from "node:timers/promises";
import { type GetConfigResult, ProtocolError } from "./protocol.js";
import { LLClient } from "./client.js";

/** Thrown when the caller aborts the wait (AbortSignal). Benign — never an error surface. */
export class WaitAbortedError extends Error {
  constructor() {
    super("wait aborted by caller");
    this.name = "AbortError";
  }
}

/** Default bound of a wait. */
export const DEFAULT_WAIT_MS = 600_000;
/** Default cadence of the pulls of a wait. */
export const POLL_MS = 200;

/** Rejects with WaitAbortedError as soon as `signal` fires. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, { signal });
  } catch {
    throw new WaitAbortedError();
  }
}

/** How long a daemon that dropped the connection has to come back. */
const RESTART_GRACE_MS = 5_000;
const RETRY_MS = 200;

/**
 * A request made as a wait starts. A daemon that cannot be reached rejects at
 * once; one that drops the connection while the request is in flight may be
 * restarting, so the request is made again for a short while.
 */
export async function requestAtWaitStart<T>(
  client: LLClient,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  let dropped = false;
  const unregister = client.onDisconnect(() => {
    dropped = true;
  });
  const giveUpAt = Date.now() + RESTART_GRACE_MS;
  try {
    while (true) {
      try {
        return await client.request<T>(method, params);
      } catch (err) {
        const unavailable = err instanceof ProtocolError && err.code === "unavailable";
        if (!unavailable || !dropped || signal?.aborted || Date.now() >= giveUpAt) throw err;
      }
      await delay(RETRY_MS);
    }
  } finally {
    unregister();
  }
}

/**
 * The bound of a wait, clamped to the maxTurnWaitMs of the machine config;
 * `clamped` is what the answer then says of it. Rejects when the daemon
 * cannot be reached; a config it cannot give leaves the bound as asked.
 */
export async function waitBudget(client: LLClient, askedMs: number, signal?: AbortSignal): Promise<{ budget: number; clamped: { effectiveWaitMs?: number } }> {
  try {
    const { config } = await requestAtWaitStart<GetConfigResult>(client, "get_config", {}, signal);
    const cap = config?.maxTurnWaitMs;
    if (typeof cap === "number" && askedMs > cap) return { budget: cap, clamped: { effectiveWaitMs: cap } };
  } catch (err) {
    if (err instanceof ProtocolError && err.code === "unavailable") throw err;
  }
  return { budget: askedMs, clamped: {} };
}
