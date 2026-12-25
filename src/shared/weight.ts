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

type PermitRequest = { pool?: string; weight?: number } & Record<string, unknown>;

/**
 * Refuses a weight above the capacity for the daemons up to 1.7.4, which give
 * no epoch: they queue it, and nothing behind it is ever admitted.
 */
export async function refuseTooHeavy(client: Daemon, { pool = "heavy", weight = 1 }: PermitRequest, opts?: RequestOptions): Promise<void> {
  if (weight <= 1 || (await client.request<HelloResult>("hello", {}, opts)).epoch !== undefined) return;
  const { pools } = await client.request<StatusResult>("status", {}, opts);
  const asked = pools.find((p) => p.pool === pool);
  if (asked) checkWeight(pool, weight, asked.capacity);
}

/** Asks for a permit, whatever the version of the daemon. */
export async function requestPermit(client: Daemon, params: PermitRequest, opts?: RequestOptions): Promise<AcquireResult> {
  await refuseTooHeavy(client, params, opts);
  return client.request<AcquireResult>("acquire", params, opts);
}
