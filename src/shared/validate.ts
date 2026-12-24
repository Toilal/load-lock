/**
 * Checks of what the daemon receives, without a dependency: the daemon and
 * the CLI load only `node:` modules. A bad value is refused with an `invalid`
 * error naming the field, never converted.
 *
 * Unknown keys are ignored in RPC params, since copies of different versions
 * share one daemon, and refused in `configure.changes`, where they mean a
 * lost setting.
 */
import { ConfigChange, ProtocolError } from "./protocol.js";

type JsonObject = Record<string, unknown>;

interface Kind {
  accepts: (value: unknown) => boolean;
  expected: string;
}

const text: Kind = { accepts: (v) => typeof v === "string", expected: "a string" };
const nonEmptyText: Kind = { accepts: (v) => typeof v === "string" && v !== "", expected: "a non-empty string" };
const flag: Kind = { accepts: (v) => typeof v === "boolean", expected: "a boolean" };
const finite: Kind = { accepts: Number.isFinite, expected: "a finite number" };
const nonNegative: Kind = { accepts: (v) => Number.isFinite(v) && (v as number) >= 0, expected: "a non-negative number" };
const integer: Kind = { accepts: Number.isInteger, expected: "an integer" };
const positiveInteger: Kind = { accepts: (v) => Number.isInteger(v) && (v as number) > 0, expected: "a positive integer" };
const object: Kind = { accepts: isJsonObject, expected: "an object" };

interface ParamSpec {
  required?: Record<string, Kind>;
  optional?: Record<string, Kind>;
}

const RPC_PARAMS = new Map<string, ParamSpec>([
  [
    "acquire",
    {
      required: { agentId: nonEmptyText, opKey: nonEmptyText, reason: nonEmptyText },
      optional: {
        pool: text,
        agentLabel: text,
        labelPrefix: text,
        cwd: text,
        weight: positiveInteger,
        subscribeIfBusy: flag,
        waitMs: finite,
      },
    },
  ],
  ["claim", { required: { offerToken: nonEmptyText } }],
  ["release", { required: { permitToken: nonEmptyText }, optional: { outcome: text } }],
  ["decline", { required: { offerToken: nonEmptyText } }],
  ["cancel", { required: { requestId: nonEmptyText }, optional: { admin: flag } }],
  ["rejoin", { required: { requestId: nonEmptyText } }],
  ["permit_info", { required: { permitToken: nonEmptyText } }],
  ["start_job", { required: { permitToken: nonEmptyText, pid: positiveInteger }, optional: { pgid: positiveInteger } }],
  ["mark_started", { required: { permitToken: nonEmptyText } }],
  ["attach_pid", { required: { permitToken: nonEmptyText, pid: positiveInteger } }],
  ["heartbeat", { required: { agentId: nonEmptyText } }],
  ["pending", { required: { agentId: nonEmptyText } }],
  ["status", { optional: { pool: text } }],
  ["configure", { required: { expectedVersion: integer, changes: object, reason: nonEmptyText, author: nonEmptyText } }],
  ["events", { optional: { agentId: text, sinceEventId: finite, limit: finite } }],
  ["watch", { optional: { agentId: text } }],
  ["offers_for_cwd", { required: { cwd: text } }],
  [
    "hook_once",
    {
      required: { harness: nonEmptyText, sessionId: nonEmptyText, event: nonEmptyText },
      optional: { occurrence: text, ttlMs: finite, hold: flag },
    },
  ],
  ["admin_release", { required: { requestId: nonEmptyText } }],
  ["wait_for_completion", { required: { requestId: nonEmptyText }, optional: { timeoutMs: nonNegative } }],
]);

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Throws unless `params` fits `method`. Methods without a spec take no params. */
export function checkRpcParams(method: string, params: unknown): void {
  if (!isJsonObject(params)) throw invalid(`${method}: params must be an object`);
  const { required = {}, optional = {} } = RPC_PARAMS.get(method) ?? {};
  for (const [name, kind] of Object.entries(required)) {
    if (params[name] === undefined) throw invalid(`${method}: ${name} is required`);
    expectKind(`${method}: ${name}`, params[name], kind);
  }
  for (const [name, kind] of Object.entries(optional)) {
    if (params[name] !== undefined) expectKind(`${method}: ${name}`, params[name], kind);
  }
}

// ----------------------------------------------------------- configure changes

const DURATION_RANGES = {
  offerTimeoutMs: [1_000, 600_000],
  maxWaitMs: [0, 600_000],
  maxTurnWaitMs: [1_000, 3_600_000],
  startTimeoutMs: [1_000, 3_600_000],
  untrackedLeaseMs: [10_000, 24 * 3_600_000],
} as const;

const CHANGE_KEYS = ["pools", ...Object.keys(DURATION_RANGES), "guidance"];

/** Throws unless `changes` is made of known keys with valid values and changes something. */
export function checkConfigChanges(changes: unknown): asserts changes is ConfigChange {
  const c = strictObject("changes", changes, CHANGE_KEYS);
  if (c.pools !== undefined) checkPools(c.pools);
  for (const [name, [min, max]] of Object.entries(DURATION_RANGES)) {
    const value = c[name];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
      throw invalid(`${name} must be an integer within [${min}, ${max}]`);
    }
  }
  if (c.guidance !== undefined) checkGuidance(c.guidance);
}

function checkPools(pools: unknown): void {
  expectKind("pools", pools, object);
  const entries = Object.entries(pools as JsonObject);
  if (entries.length === 0) throw invalid("pools names no pool");
  for (const [name, value] of entries) {
    checkMapKey("pool name", name);
    const { capacity } = strictObject(`pool "${name}"`, value, ["capacity"]);
    if (!Number.isInteger(capacity) || (capacity as number) < 0) {
      throw invalid(`pool "${name}": capacity must be a non-negative integer`);
    }
  }
}

function checkGuidance(guidance: unknown): void {
  const g = strictObject("guidance", guidance, ["heavyWorkHeuristic", "notes", "agent"]);
  for (const name of ["heavyWorkHeuristic", "notes"]) {
    if (g[name] !== undefined) expectKind(`guidance.${name}`, g[name], text);
  }
  if (g.agent === undefined) return;
  const agent = strictObject("guidance.agent", g.agent, ["id", "parallelism", "note"]);
  expectKind("guidance.agent.id", agent.id, nonEmptyText);
  checkMapKey("guidance.agent.id", agent.id as string);
  if (agent.parallelism === undefined && agent.note === undefined) {
    throw invalid("guidance.agent changes nothing; give parallelism or note");
  }
  for (const name of ["parallelism", "note"]) {
    if (agent[name] !== undefined) expectKind(`guidance.agent.${name}`, agent[name], text);
  }
}

/** Assigning the key `__proto__` sets a prototype instead of adding an entry. */
function checkMapKey(what: string, key: string): void {
  if (key === "" || key === "__proto__") throw invalid(`${what} cannot be "${key}"`);
}

function strictObject(what: string, value: unknown, keys: string[]): JsonObject {
  expectKind(what, value, object);
  const given = value as JsonObject;
  const unknown = Object.keys(given).filter((key) => !keys.includes(key));
  if (unknown.length > 0) throw invalid(`${what}: unknown key "${unknown[0]}"; valid keys: ${keys.join(", ")}`);
  if (keys.every((key) => given[key] === undefined)) throw invalid(`${what} is empty; valid keys: ${keys.join(", ")}`);
  return given;
}

function expectKind(what: string, value: unknown, kind: Kind): void {
  if (!kind.accepts(value)) throw invalid(`${what} must be ${kind.expected}`);
}

function invalid(message: string): ProtocolError {
  return new ProtocolError("invalid", message);
}
