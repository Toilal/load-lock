/**
 * Names of pools. Agents choose them, and the briefs put them in the context
 * of other sessions. A stored config may hold names that `configure` refuses
 * for a new pool: those pools work, unnamed in the briefs.
 */
export const POOL_NAME_FORM = 'letters, digits, ".", "_" and "-", 64 characters at most';

export const isPoolName = (name: unknown): boolean => typeof name === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(name);

/** The usage of the pools, as injected into the context of a session. `plugins/hermes/tools.py` holds a copy of its rule. */
export function poolsBrief(pools: { pool: string; used: number; capacity: number; queue: unknown[] }[]): string {
  const parts = pools.map(({ pool, used, capacity, queue }) => {
    const name = isPoolName(pool) ? `pool "${pool}"` : "another pool";
    return `${name}: ${used}/${capacity} in use${queue.length ? `, ${queue.length} queued` : ""}`;
  });
  return `load-lock now: ${parts.join("; ")}.`;
}
