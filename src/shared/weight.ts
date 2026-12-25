/** The weight of a request: how much of the capacity of its pool it takes. */
import type { RequestOptions } from "./client.js";
import { type AcquireResult, type HelloResult, ProtocolError, type StatusResult } from "./protocol.js";

interface Daemon {
  request<T>(method: string, params?: Record<string, unknown>, opts?: RequestOptions): Promise<T>;
}

/** Refuses a weight that the pool never admits; a pool of capacity 0 is paused and takes 1. */
export function checkWeight(pool: string, weight: number, capacity: number, advice = "ask for"): void {
  const heaviest = Math.max(1, capacity);
  if (weight <= heaviest) return;
  throw new ProtocolError("invalid", `weight ${weight} can never be admitted: pool "${pool}" has a capacity of ${capacity}; ${advice} a weight of ${heaviest} at most`);
}

/**
 * Asks for a permit. The daemons up to 1.7.4, which give no epoch, queue a
 * weight above the capacity, and nothing behind it is ever admitted: it is
 * refused here for them.
 */
export async function requestPermit(client: Daemon, params: { pool?: string; weight?: number } & Record<string, unknown>, opts?: RequestOptions): Promise<AcquireResult> {
  const { pool = "heavy", weight = 1 } = params;
  if (weight > 1 && (await client.request<HelloResult>("hello", {}, opts)).epoch === undefined) {
    const { pools } = await client.request<StatusResult>("status", {}, opts);
    const asked = pools.find((p) => p.pool === pool);
    if (asked) checkWeight(pool, weight, asked.capacity);
  }
  return client.request<AcquireResult>("acquire", params, opts);
}
