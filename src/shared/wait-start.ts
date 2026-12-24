import { setTimeout as delay } from "node:timers/promises";
import { ProtocolError } from "./protocol.js";
import { LLClient } from "./client.js";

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
