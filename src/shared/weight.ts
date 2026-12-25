/** The weight of a request: how much of the capacity of its pool it takes. */
import type { RequestOptions } from "./client.js";
import { type AcquireResult, type HelloResult, type PendingResult, ProtocolError, type StatusResult } from "./protocol.js";

interface Daemon {
  request<T>(method: string, params?: Record<string, unknown>, opts?: RequestOptions): Promise<T>;
}

/** A pool of capacity 0 is paused, and takes a weight of 1. */
const heaviestIn = (capacity: number) => Math.max(1, capacity);

/** Refuses a weight that the pool never admits. */
export function checkWeight(pool: string, weight: number, capacity: number, advice = "ask for"): void {
  const heaviest = heaviestIn(capacity);
  if (weight <= heaviest) return;
  throw new ProtocolError("invalid", `weight ${weight} can never be admitted: pool "${pool}" has a capacity of ${capacity}; ${advice} a weight of ${heaviest} at most`);
}

type PermitRequest = { agentId: string; opKey: string; pool?: string; weight?: number } & Record<string, unknown>;

/**
 * Refuses a weight above the capacity for the daemons up to 1.7.4, which give
 * no epoch: they queue it, and nothing behind it is ever admitted. A request
 * that exists is theirs to answer.
 */
export async function refuseTooHeavy(client: Daemon, { agentId, opKey, pool = "heavy", weight = 1 }: PermitRequest, opts?: RequestOptions): Promise<void> {
  if (weight <= 1 || (await client.request<HelloResult>("hello", {}, opts)).epoch !== undefined) return;
  const { pools } = await client.request<StatusResult>("status", {}, opts);
  const asked = pools.find((p) => p.pool === pool);
  if (!asked || weight <= heaviestIn(asked.capacity)) return;
  const { offers, queue, paused, held } = await client.request<PendingResult>("pending", { agentId }, opts);
  if ([...offers, ...queue, ...paused, ...held].some((e) => e.opKey === opKey)) return;
  checkWeight(pool, weight, asked.capacity);
}

/** Asks for a permit, whatever the version of the daemon. */
export async function requestPermit(client: Daemon, params: PermitRequest, opts?: RequestOptions): Promise<AcquireResult> {
  await refuseTooHeavy(client, params, opts);
  return client.request<AcquireResult>("acquire", params, opts);
}
