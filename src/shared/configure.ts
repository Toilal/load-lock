/**
 * The `configure` tool of the adapters: its `changes` use snake_case names,
 * the daemon's config uses its own.
 */
import type { InputSchema } from "./input-schema.js";
import { POOL_NAME_FORM } from "./pool-names.js";
import { ProtocolError } from "./protocol.js";
import { isJsonObject } from "./validate.js";

const CHANGE_NAMES = new Map([
  ["offer_timeout_ms", "offerTimeoutMs"],
  ["max_wait_ms", "maxWaitMs"],
  ["max_turn_wait_ms", "maxTurnWaitMs"],
  ["start_timeout_ms", "startTimeoutMs"],
  ["untracked_lease_ms", "untrackedLeaseMs"],
  ["sample_footprint", "sampleFootprint"],
  ["lower_priority", "lowerPriority"],
  ["heavy_commands", "heavyCommands"],
]);
const GUIDANCE_NAMES = new Map([["heavy_work_heuristic", "heavyWorkHeuristic"]]);

const POOL_MODES_TEXT = "\"fixed\", the default, grants by the capacity; \"auto\" by what the jobs are expected to need and what the machine has left";

/** JSON Schema of `changes`. */
export const CONFIGURE_CHANGES_SCHEMA = {
  type: "object",
  description: "What to change; omitted keys stay unchanged",
  properties: {
    pools: {
      type: "object",
      description: "By pool name: its new capacity or mode, or both, with create: true and a capacity for a pool that does not exist yet (its name: " + POOL_NAME_FORM + "), or remove: true alone. Mode: " + POOL_MODES_TEXT,
      additionalProperties: {
        type: "object",
        properties: { capacity: { type: "integer" }, mode: { type: "string" }, create: { type: "boolean" }, remove: { type: "boolean" } },
      },
    },
    offer_timeout_ms: { type: "integer" },
    max_wait_ms: { type: "integer" },
    max_turn_wait_ms: { type: "integer" },
    start_timeout_ms: { type: "integer" },
    untracked_lease_ms: { type: "integer" },
    sample_footprint: { type: "boolean", description: "Sample the CPU and memory of the processes of each job, for `load-lock stats`, and for the pools whose mode is auto, which go by their capacity without it; on by default" },
    lower_priority: { type: "boolean", description: "Make the last job started give way to the rest of the machine while it is short of CPU; on by default" },
    heavy_commands: { type: "string", description: "What becomes of a heavy command, declared by its repository or known by its learnt cost, that a shell tool is about to run without a permit, in Claude Code, Codex, OpenCode and Hermes: \"refuse\", the default, \"remind\", which lets it start and tells the agent, or \"off\"" },
    guidance: {
      type: "object",
      properties: {
        heavy_work_heuristic: { type: "string" },
        notes: { type: "string" },
        agent: {
          type: "object",
          properties: { id: { type: "string" }, parallelism: { type: "string" }, note: { type: "string" }, remove: { type: "boolean" } },
          required: ["id"],
        },
      },
    },
  },
} satisfies InputSchema;

/**
 * `changes` under the daemon's names. Anything else is passed on as it is:
 * the daemon checks it and refuses the keys it does not know.
 */
export function toConfigChanges(changes: unknown): unknown {
  return mapKeys(changes, renameKeys);
}

/**
 * `changes` without the snake_case copies that MCP servers up to 1.7.4 send
 * beside the daemon's own keys: they share the daemon with newer copies.
 */
export function withoutAdapterCopies(changes: unknown): unknown {
  return mapKeys(changes, (value, names) =>
    Object.fromEntries(Object.entries(value).filter(([key, v]) => !names.has(key) || value[names.get(key)!] !== v)),
  );
}

type KeyMapper = (value: Record<string, unknown>, names: Map<string, string>) => Record<string, unknown>;

function mapKeys(changes: unknown, map: KeyMapper): unknown {
  if (!isJsonObject(changes)) return changes;
  const mapped = map(changes, CHANGE_NAMES);
  return isJsonObject(mapped.guidance) ? { ...mapped, guidance: map(mapped.guidance, GUIDANCE_NAMES) } : mapped;
}

function renameKeys(value: Record<string, unknown>, names: Map<string, string>): Record<string, unknown> {
  for (const [from, to] of names) {
    if (from in value && to in value) throw new ProtocolError("invalid", `${from} and ${to} are the same setting; give one`);
  }
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [names.get(key) ?? key, v]));
}
