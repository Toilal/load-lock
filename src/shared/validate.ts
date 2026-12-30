/**
 * Checks of what the daemon receives and reads from disk, without a
 * dependency: the daemon and the CLI load only `node:` modules. A bad value is
 * refused with an `invalid` error naming the field, never converted; in a
 * stored config it gives way to its default.
 *
 * Unknown keys are ignored in RPC params, since copies of different versions
 * share one daemon, and refused in `configure.changes`, where they mean a
 * lost setting.
 */
import { ConfigChange, HEAVY_COMMANDS_SETTINGS, type JobIdentity, type JobRun, JournalEntry, MachineConfig, MAX_WAIT_MS, POOL_MODES, ProtocolError, type RpcMethod, type RpcParams, type StoredJob } from "./protocol.js";
import { isPoolName, POOL_NAME_FORM } from "./pool-names.js";
import { MAX_PREFIXED_LABEL, boundedJob, boundedRequestText } from "./text.js";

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
const positiveIntegers: Kind = { accepts: (v) => Array.isArray(v) && v.every(positiveInteger.accepts), expected: "a list of positive integers" };
const object: Kind = { accepts: isJsonObject, expected: "an object" };
const isRecognised = (v: unknown) => isJsonObject(v) && nonEmptyText.accepts(v.id) && text.accepts(v.name);
const jobIdentity: Kind = {
  accepts: (v) =>
    isJsonObject(v) &&
    [v.project, v.job, v.family, v.tool].every(isRecognised) &&
    (v.directory === undefined || text.accepts(v.directory)) &&
    (v.rules === undefined || integer.accepts(v.rules)) &&
    (v.variant === undefined || nonEmptyText.accepts(v.variant)) &&
    Array.isArray(v.ignored) &&
    v.ignored.every(text.accepts),
  expected: "a recognised job",
};

interface ParamSpec {
  required?: Record<string, Kind>;
  optional?: Record<string, Kind>;
}

type RequiredKey<P> = { [K in keyof P]-?: {} extends Pick<P, K> ? never : K }[keyof P];
type Kinds<Group extends keyof ParamSpec, K extends PropertyKey> = [K] extends [never] ? unknown : Record<Group, Record<K, Kind>>;
/** A kind for each field of `P`, required or optional as it is there. */
type SpecOf<P> = Kinds<"required", RequiredKey<P>> & Kinds<"optional", Exclude<keyof P, RequiredKey<P>>>;

export const RPC_PARAMS: { [M in RpcMethod]: SpecOf<RpcParams<M>> } = {
  hello: {},
  acquire: {
    required: { agentId: nonEmptyText, opKey: nonEmptyText, reason: nonEmptyText },
    optional: {
      pool: text,
      harness: nonEmptyText,
      agentLabel: text,
      labelPrefix: text,
      cwd: text,
      weight: positiveInteger,
      subscribeIfBusy: flag,
      waitMs: finite,
      session: nonEmptyText,
      unnamed: flag,
      job: jobIdentity,
    },
  },
  end_wait: { required: { callId: finite } },
  claim: { required: { offerToken: nonEmptyText }, optional: { agentId: nonEmptyText, harness: nonEmptyText } },
  release: { required: { permitToken: nonEmptyText }, optional: { outcome: text, reason: text, givenUp: flag, session: nonEmptyText, unused: flag, exitCode: integer } },
  decline: { required: { offerToken: nonEmptyText } },
  cancel: { required: { requestId: nonEmptyText }, optional: { agentId: nonEmptyText, harness: nonEmptyText, admin: flag, givenUp: flag, session: nonEmptyText, endedSession: nonEmptyText } },
  rejoin: { required: { requestId: nonEmptyText }, optional: { agentId: nonEmptyText, harness: nonEmptyText, session: nonEmptyText } },
  permit_info: { required: { permitToken: nonEmptyText } },
  start_job: { required: { permitToken: nonEmptyText, pid: positiveInteger }, optional: { pgid: positiveInteger, job: jobIdentity } },
  mark_started: { required: { permitToken: nonEmptyText } },
  attach_pid: { required: { permitToken: nonEmptyText, pid: positiveInteger }, optional: { ignorePgids: positiveIntegers, holdsCaller: flag, job: jobIdentity } },
  job_stopping: { required: { permitToken: nonEmptyText } },
  command_exited: { required: { permitToken: nonEmptyText, exitCode: integer } },
  heartbeat: { required: { agentId: nonEmptyText }, optional: { harness: nonEmptyText } },
  pending: { required: { agentId: nonEmptyText }, optional: { harness: nonEmptyText } },
  status: { optional: { pool: text, jobs: flag } },
  stats: {},
  explain_job: { optional: { id: nonEmptyText, job: jobIdentity } },
  keep_apart: { required: { job: jobIdentity } },
  forget_job: { optional: { id: nonEmptyText, job: jobIdentity, all: flag } },
  get_config: {},
  configure: { required: { expectedVersion: integer, changes: object, reason: nonEmptyText, author: nonEmptyText } },
  inspect: {},
  events: { optional: { agentId: text, sinceEventId: finite, epoch: finite, limit: nonNegative } },
  watch: { optional: { agentId: text } },
  offers_for_cwd: { required: { cwd: text } },
  hook_once: {
    required: { harness: nonEmptyText, sessionId: nonEmptyText, event: nonEmptyText },
    optional: { occurrence: text, ttlMs: finite, hold: flag },
  },
  admin_list: {},
  admin_release: { required: { requestId: nonEmptyText } },
  wait_for_completion: { required: { requestId: nonEmptyText }, optional: { timeoutMs: nonNegative } },
};

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isRpcMethod(method: unknown): method is RpcMethod {
  return typeof method === "string" && Object.hasOwn(RPC_PARAMS, method);
}

/** Throws unless `params` fits `method`. */
export function checkRpcParams<M extends RpcMethod>(method: M, params: unknown): asserts params is RpcParams<M> {
  if (!isJsonObject(params)) throw invalid(`${method}: params must be an object`);
  checkFields(method, params, RPC_PARAMS[method] as ParamSpec);
}

function checkFields(what: string, given: JsonObject, { required = {}, optional = {} }: ParamSpec): void {
  for (const [name, kind] of Object.entries(required)) {
    if (given[name] === undefined) throw invalid(`${what}: ${name} is required`);
    expectKind(`${what}: ${name}`, given[name], kind);
  }
  for (const [name, kind] of Object.entries(optional)) {
    if (given[name] !== undefined) expectKind(`${what}: ${name}`, given[name], kind);
  }
}

// ----------------------------------------------------------- configure changes

const DURATION_RANGES = {
  offerTimeoutMs: [1_000, 600_000],
  maxWaitMs: [0, MAX_WAIT_MS],
  maxTurnWaitMs: [1_000, 3_600_000],
  startTimeoutMs: [1_000, 3_600_000],
  untrackedLeaseMs: [10_000, 24 * 3_600_000],
} as const;

/** What configure accepts: a lease holds at least two heartbeats of the adapters, 30 s apart. */
const CONFIGURE_RANGES = { ...DURATION_RANGES, untrackedLeaseMs: [60_000, 24 * 3_600_000] } as const;

const DURATIONS = Object.keys(DURATION_RANGES) as (keyof typeof DURATION_RANGES)[];

const FLAGS = ["sampleFootprint", "lowerPriority"] as const;

const heavyCommands: Kind = {
  accepts: (v) => (HEAVY_COMMANDS_SETTINGS as readonly unknown[]).includes(v),
  expected: HEAVY_COMMANDS_SETTINGS.map((setting) => `"${setting}"`).join(" or "),
};

const CHANGE_KEYS = ["pools", ...DURATIONS, ...FLAGS, "heavyCommands", "guidance"];

/** Throws unless `changes` is made of known keys with valid values and changes something. */
export function checkConfigChanges(changes: unknown): asserts changes is ConfigChange {
  const c = strictObject("changes", changes, CHANGE_KEYS);
  if (c.pools !== undefined) checkPools(c.pools);
  for (const name of DURATIONS) if (c[name] !== undefined) checkDuration(name, c[name], CONFIGURE_RANGES);
  for (const name of FLAGS) if (c[name] !== undefined) expectKind(name, c[name], flag);
  if (c.heavyCommands !== undefined) expectKind("heavyCommands", c.heavyCommands, heavyCommands);
  if (c.guidance !== undefined) checkGuidance(c.guidance);
}

function checkDuration(name: keyof typeof DURATION_RANGES, value: unknown, ranges: typeof DURATION_RANGES | typeof CONFIGURE_RANGES): void {
  const [min, max] = ranges[name];
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw invalid(`${name} must be an integer within [${min}, ${max}]`);
  }
}

function checkCapacity(pool: string, capacity: unknown): void {
  if (!Number.isInteger(capacity) || (capacity as number) < 0) {
    throw invalid(`pool "${pool}": capacity must be a non-negative integer`);
  }
}

const poolMode: Kind = { accepts: (v) => (POOL_MODES as readonly unknown[]).includes(v), expected: POOL_MODES.map((mode) => `"${mode}"`).join(" or ") };

const checkMode = (pool: string, mode: unknown): void => expectKind(`pool "${pool}": mode`, mode, poolMode);

function checkPools(pools: unknown): void {
  expectKind("pools", pools, object);
  const entries = Object.entries(pools as JsonObject);
  if (entries.length === 0) throw invalid("pools names no pool");
  for (const [name, value] of entries) {
    if (name !== "") checkMapKey("pool name", name);
    const { capacity, mode, create, remove } = strictObject(`pool "${name}"`, value, ["capacity", "mode", "create", "remove"]);
    if (create !== undefined) expectKind(`pool "${name}": create`, create, flag);
    if (remove !== undefined) expectKind(`pool "${name}": remove`, remove, flag);
    if (mode !== undefined) checkMode(name, mode);
    if (!remove && (capacity !== undefined || mode === undefined)) checkCapacity(name, capacity);
    if (remove && (capacity !== undefined || mode !== undefined || create)) throw invalid(`pool "${name}": remove goes with neither capacity, mode nor create`);
  }
}

/** Throws unless a new pool can be named `name`; a stored one may have another name. */
export function checkNewPoolName(name: string): void {
  if (!isPoolName(name)) throw invalid(`a new pool cannot be named "${name}"; a pool name is made of ${POOL_NAME_FORM}`);
}

function checkGuidance(guidance: unknown): void {
  const g = strictObject("guidance", guidance, ["heavyWorkHeuristic", "notes", "agent"]);
  for (const name of ["heavyWorkHeuristic", "notes"]) {
    if (g[name] !== undefined) expectKind(`guidance.${name}`, g[name], text);
  }
  if (g.agent === undefined) return;
  const agent = strictObject("guidance.agent", g.agent, ["id", "parallelism", "note", "remove"]);
  expectKind("guidance.agent.id", agent.id, nonEmptyText);
  checkMapKey("guidance.agent.id", agent.id as string);
  if (agent.remove !== undefined) expectKind("guidance.agent.remove", agent.remove, flag);
  const says = agent.parallelism !== undefined || agent.note !== undefined;
  if (agent.remove && says) throw invalid("guidance.agent: remove goes with neither parallelism nor note");
  if (!agent.remove && !says) throw invalid("guidance.agent changes nothing; give parallelism or note, or remove");
  for (const name of ["parallelism", "note"]) {
    if (agent[name] !== undefined) expectKind(`guidance.agent.${name}`, agent[name], text);
  }
}

// --------------------------------------------------------------- stored state

/** Capacity of a stored pool whose own is unusable. */
const FALLBACK_CAPACITY = 1;

/**
 * `stored` over `defaults`, each unusable value replaced by its default and
 * named in `problems`. Unknown fields are kept: a newer version wrote them.
 */
export function checkStoredConfig(stored: JsonObject, defaults: MachineConfig): { config: MachineConfig; problems: string[] } {
  const problems: string[] = [];
  const accepts = (check: () => void, fallback: string): boolean => {
    try {
      check();
      return true;
    } catch (err) {
      problems.push(`${(err as Error).message}; ${fallback}`);
      return false;
    }
  };

  const config: JsonObject = { ...defaults, ...stored };
  const useDefaultUnless = (name: "version" | "heavyCommands" | (typeof FLAGS)[number] | keyof typeof DURATION_RANGES, check: () => void) => {
    if (!accepts(check, `using the default, ${defaults[name]}`)) config[name] = defaults[name];
  };
  useDefaultUnless("version", () => expectKind("version", config.version, positiveInteger));
  for (const name of DURATIONS) useDefaultUnless(name, () => checkDuration(name, config[name], DURATION_RANGES));
  for (const name of FLAGS) useDefaultUnless(name, () => expectKind(name, config[name], flag));
  useDefaultUnless("heavyCommands", () => expectKind("heavyCommands", config.heavyCommands, heavyCommands));

  const pools = accepts(() => expectKind("pools", config.pools, object), "it is ignored")
    ? Object.entries(config.pools as JsonObject)
        .filter(([name]) => accepts(() => checkMapKey("pool name", name), "the pool is left out"))
        .map(([name, stored]) => {
          const pool: JsonObject = isJsonObject(stored) ? { ...stored } : {};
          if (!accepts(() => checkCapacity(name, pool.capacity), `using ${FALLBACK_CAPACITY}`)) pool.capacity = FALLBACK_CAPACITY;
          if (pool.mode !== undefined && !accepts(() => checkMode(name, pool.mode), 'using "fixed"')) delete pool.mode;
          return [name, pool];
        })
    : [];
  if (pools.length === 0) problems.push("pools has no usable pool; using the default ones");
  config.pools = pools.length > 0 ? Object.fromEntries(pools) : defaults.pools;

  if (accepts(() => expectKind("guidance", config.guidance, object), "it is left out")) {
    config.guidance = checkStoredGuidance(config.guidance as JsonObject, accepts);
  } else {
    config.guidance = defaults.guidance;
  }
  return { config: config as unknown as MachineConfig, problems };
}

const AGENT_GUIDANCE: ParamSpec = { optional: { parallelism: text, note: text, updatedBy: text, updatedAt: finite } };

function checkStoredGuidance(stored: JsonObject, accepts: (check: () => void, fallback: string) => boolean): JsonObject {
  const guidance = { ...stored };
  for (const name of ["heavyWorkHeuristic", "notes"]) {
    if (guidance[name] === undefined) continue;
    if (!accepts(() => expectKind(`guidance.${name}`, guidance[name], text), "it is left out")) delete guidance[name];
  }
  if (guidance.agents === undefined) return guidance;
  if (!accepts(() => expectKind("guidance.agents", guidance.agents, object), "it is left out")) {
    delete guidance.agents;
    return guidance;
  }
  guidance.agents = Object.fromEntries(
    Object.entries(guidance.agents as JsonObject).filter(([id, agent]) =>
      accepts(() => {
        checkMapKey("guidance.agents id", id);
        expectKind(`guidance.agents "${id}"`, agent, object);
        checkFields(`guidance.agents "${id}"`, agent as JsonObject, AGENT_GUIDANCE);
      }, "it is left out"),
    ),
  );
  return guidance;
}

const lowered: Kind = { accepts: (v) => isJsonObject(v) && fits(v, LOWERED), expected: "when and how a job was lowered" };

const JOURNAL_ENTRY = {
  required: { requestId: nonEmptyText, pool: text, agentId: nonEmptyText, opKey: nonEmptyText, weight: positiveInteger, claimedAt: finite },
  optional: {
    harness: nonEmptyText,
    agentLabel: text,
    cwd: text,
    pid: positiveInteger,
    pgid: positiveInteger,
    pidStartTime: text,
    startDeadline: finite,
    startedAt: finite,
    enqueuedAt: finite,
    requestedAt: finite,
    unnamed: flag,
    overlapped: flag,
    stopping: flag,
    exitCode: integer,
    untimed: flag,
    lowered,
    mayLower: flag,
    runnerTellsEnd: flag,
    job: jobIdentity,
  },
};

/**
 * A stored journal entry fit to restore, or null when its state is unknown or
 * a field that capacity or ownership rests on is missing or mistyped. Its
 * other fields are left out when mistyped: dropping the permit of a running
 * job for one of them would free capacity in use. Its free text is bounded as
 * that of a new request.
 */
export function readJournalEntry(value: unknown): JournalEntry | null {
  if (!isJsonObject(value)) return null;
  const { state = "held", permitToken, reason } = value;
  if (state !== "held" && state !== "queued" && state !== "paused") return null;
  if (state === "held" && !nonEmptyText.accepts(permitToken)) return null;
  if (!Object.entries(JOURNAL_ENTRY.required).every(([name, kind]) => kind.accepts(value[name]))) return null;
  if (!isMapKey(value.pool as string)) return null;
  const entry: JsonObject = { ...value, reason: text.accepts(reason) ? reason : "" };
  for (const [name, kind] of Object.entries(JOURNAL_ENTRY.optional)) if (!kind.accepts(entry[name])) delete entry[name];
  return boundedRequestText(entry as unknown as JournalEntry, MAX_PREFIXED_LABEL);
}

const LOWERED = { required: { how: nonEmptyText, since: finite }, optional: { until: finite } };
const LEARNT_JOB = {
  required: { runs: nonNegative, lastAt: finite, history: { accepts: Array.isArray, expected: "a list" } },
};
const JOB_RUN = {
  required: { at: finite, durationMs: nonNegative, alone: flag },
  optional: { cores: nonNegative, memoryBytes: nonNegative, memory: nonEmptyText, partial: flag, exitCode: integer, untimed: flag, variant: nonEmptyText, notLearnt: nonEmptyText, expected: object },
};

/** A stored job fit to forecast from, without its malformed runs, or null. What a newer version wrote beside is kept. */
export function readLearntJob(value: unknown): StoredJob | null {
  if (!isJsonObject(value) || !jobIdentity.accepts(value) || !fits(value, LEARNT_JOB)) return null;
  const history = (value.history as unknown[]).filter((run): run is JobRun => isJsonObject(run) && fits(run, JOB_RUN));
  return { ...value, ...boundedJob(value as unknown as JobIdentity), history } as unknown as StoredJob;
}

function fits(value: JsonObject, { required = {}, optional = {} }: ParamSpec): boolean {
  return (
    Object.entries(required).every(([name, kind]) => kind.accepts(value[name])) &&
    Object.entries(optional).every(([name, kind]) => value[name] === undefined || kind.accepts(value[name]))
  );
}

/** Assigning the key `__proto__` sets a prototype instead of adding an entry. */
function isMapKey(key: string): boolean {
  return key !== "" && key !== "__proto__";
}

function checkMapKey(what: string, key: string): void {
  if (!isMapKey(key)) throw invalid(`${what} cannot be "${key}"`);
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
