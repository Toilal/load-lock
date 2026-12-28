/**
 * Names of pools. Agents choose them, and the briefs put them in the context
 * of other sessions. A stored config may hold names that `configure` refuses
 * for a new pool: those pools work, unnamed in the briefs.
 */
import type { PoolStatus } from "./protocol.js";

export const POOL_NAME_FORM = 'letters, digits, ".", "_" and "-", 64 characters at most';

export const isPoolName = (name: unknown): boolean => typeof name === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(name);

/** Whether the needs of the jobs decide what the pool grants, and not its capacity. */
export const ignoresCapacity = ({ mode, unmeasured, capacity }: Pick<PoolStatus, "mode" | "unmeasured" | "capacity">): boolean => mode === "auto" && unmeasured === undefined && capacity > 0;

/** The usage of the pools, as injected into the context of a session. `plugins/hermes/tools.py` holds a copy of its rule. */
export function poolsBrief(pools: (Pick<PoolStatus, "pool" | "used" | "capacity" | "mode" | "unmeasured"> & { queue: unknown[] })[]): string {
  const parts = pools.map((status) => {
    const { pool, used, capacity, queue } = status;
    const name = isPoolName(pool) ? `pool "${pool}"` : "another pool";
    return `${name}: ${ignoresCapacity(status) ? "auto mode" : `${used}/${capacity} in use`}${queue.length ? `, ${queue.length} queued` : ""}`;
  });
  return `load-lock now: ${parts.join("; ")}.`;
}
