/**
 * The `configure` tool of the adapters: its `changes` use snake_case names,
 * the daemon's config uses its own.
 */
import { ProtocolError } from "./protocol.js";
import { isJsonObject } from "./validate.js";

const CHANGE_NAMES = new Map([
  ["offer_timeout_ms", "offerTimeoutMs"],
  ["max_wait_ms", "maxWaitMs"],
  ["max_turn_wait_ms", "maxTurnWaitMs"],
  ["start_timeout_ms", "startTimeoutMs"],
  ["untracked_lease_ms", "untrackedLeaseMs"],
]);
const GUIDANCE_NAMES = new Map([["heavy_work_heuristic", "heavyWorkHeuristic"]]);

/** JSON Schema of `changes`. */
export const CONFIGURE_CHANGES_SCHEMA = {
  type: "object",
  description: "What to change; omitted keys stay unchanged",
  properties: {
    pools: {
      type: "object",
      additionalProperties: { type: "object", properties: { capacity: { type: "integer" } }, required: ["capacity"] },
    },
    offer_timeout_ms: { type: "integer" },
    max_wait_ms: { type: "integer" },
    max_turn_wait_ms: { type: "integer" },
    start_timeout_ms: { type: "integer" },
    untracked_lease_ms: { type: "integer" },
    guidance: {
      type: "object",
      properties: {
        heavy_work_heuristic: { type: "string" },
        notes: { type: "string" },
        agent: {
          type: "object",
          properties: { id: { type: "string" }, parallelism: { type: "string" }, note: { type: "string" } },
          required: ["id"],
        },
      },
    },
  },
};

/**
 * `changes` under the daemon's names. Anything else is passed on as it is:
 * the daemon checks it and refuses the keys it does not know.
 */
export function toConfigChanges(changes: unknown): unknown {
  if (!isJsonObject(changes)) return changes;
  const renamed = renameKeys(changes, CHANGE_NAMES);
  return isJsonObject(renamed.guidance) ? { ...renamed, guidance: renameKeys(renamed.guidance, GUIDANCE_NAMES) } : renamed;
}

function renameKeys(value: Record<string, unknown>, names: Map<string, string>): Record<string, unknown> {
  for (const [from, to] of names) {
    if (from in value && to in value) throw new ProtocolError("invalid", `${from} and ${to} are the same setting; give one`);
  }
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [names.get(key) ?? key, v]));
}
