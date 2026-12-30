/**
 * load-lock shared wire protocol types.
 *
 * Transport: newline-delimited JSON (NDJSON) over a Unix domain socket.
 * Each line is one request or one response; watch connections additionally
 * receive unsolicited event lines.
 *
 * Request:  {"id": <number>, "method": "<name>", "params": {...}}
 *           Newer clients also stamp the envelope with their package
 *           version: {..., "clientVersion": "1.2.1"}. Old daemons ignore
 *           the extra field (forward-compatible); newer daemons use it
 *           for the update handshake: a client strictly newer than the
 *           running daemon triggers a daemon self-restart (issue #34) when
 *           the daemon's own copy or the PATH install is at least that new.
 *           Since #52 the envelope also carries "clientRoot" (the client
 *           copy's package root); the daemon records it as a known
 *           runtime copy (runtimes.json) and never executes it. Also
 *           ignored by older daemons.
 *           Both fields are ignored on the sandbox socket.
 *           An envelope may name the agent asking, {..., "agentId": "..."}:
 *           the result then has its `pending` (PendingResult). Without it,
 *           only a result that concerns an agent has one, that agent's.
 *           Older daemons ignore the field.
 * Response: {"id": <number>, "ok": true, "result": {...}}
 *           {"id": <number>, "ok": false, "error": {"code": "...", "message": "..."}}
 * Watch push: {"event": true, ...event fields...}
 */

/**
 * Raised only for a change that is not additive: new methods, fields and codes
 * show by themselves, and copies of different versions share one daemon.
 */
export const DAEMON_PROTOCOL_VERSION = 1;
/** Longest line a client may send, its newline excluded. */
export const MAX_LINE_BYTES = 1024 * 1024;

// ---------------------------------------------------------------------------
// Errors

export type ErrorCode =
  | "invalid" // malformed params
  | "not_found" // unknown request/token id
  | "stale_token" // token not recognized (e.g. reclaimed, or daemon restarted without a journal entry)
  | "offer_expired" // offer window elapsed, or offer declined; capacity was passed on
  | "wrong_state" // e.g. cancel on a held permit, claim on a non-offer
  | "version_conflict" // configure() expected_version mismatch
  | "denied" // another daemon already serves this state dir or socket, or the request belongs to another agent
  | "unavailable" // daemon not reachable
  | "unknown_method" // the daemon has no such method; daemons up to 1.7.4 answer "invalid"
  | "internal";

export class ProtocolError extends Error {
  code: ErrorCode;
  details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

/** Whether the daemon has no such method. Daemons up to 1.7.4 say it in the text only. */
export function isUnknownMethod(err: unknown): boolean {
  if (!(err instanceof ProtocolError)) return false;
  return err.code === "unknown_method" || (err.code === "invalid" && err.message.includes("unknown method"));
}

// ---------------------------------------------------------------------------
// Config

/**
 * "fixed": the weights within the capacity. "auto": what the jobs are expected to need within what the machine has
 * left, and the capacity while either is not measured.
 */
export const POOL_MODES = ["fixed", "auto"] as const;
export type PoolMode = (typeof POOL_MODES)[number];

export interface PoolConfig {
  /** Maximum total weight admitted concurrently (permits + outstanding offers). */
  capacity: number;
  /** "fixed" when absent. Daemons up to 1.7.4 ignore it. */
  mode?: PoolMode;
}

export interface MachineConfig {
  /** Monotonically increasing; used for compare-and-swap configure(). */
  version: number;
  pools: Record<string, PoolConfig>;
  /** Claim window for offers, in milliseconds. */
  offerTimeoutMs: number;
  /** Upper bound for bounded blocking waits in acquire (advisory). */
  maxWaitMs: number;
  /**
   * Upper bound for ONE wait_for_turn call, or wait_for_completion call on a
   * request_id, in milliseconds. A wait on a job_id is not clamped. Callers' timeout_ms is clamped to this —
   * operators tune how long an agent may block in a single tool call.
   */
  maxTurnWaitMs: number;
  /**
   * Start deadline: after a permit is claimed/granted, execution must begin
   * (run_with_permit / attach_pid / mark_started) within this window, or the
   * permit is reclaimed automatically. Covers "claimed but never started".
   */
  startTimeoutMs: number;
  /**
   * Lease for running permits that have NO process association: renewed by
   * automatic adapter heartbeats; expires when the owning agent is gone.
   * Tracked permits are never leased — they are released on confirmed job
   * death instead. See docs/ARCHITECTURE.md for the explicit tradeoff.
   */
  untrackedLeaseMs: number;
  /** Whether the CPU and the memory of tracked jobs are sampled for `stats`, the forecasts and the auto mode of a pool. Absent from an older daemon. */
  sampleFootprint?: boolean;
  /** Whether a tracked job is made to give way while the machine is short of CPU. Absent from an older daemon. */
  lowerPriority?: boolean;
  /** What becomes of a heavy command that starts without a permit, where the harness asks before. Absent from an older daemon. */
  heavyCommands?: HeavyCommands;
  /**
   * Free-form heavy-vs-light guidance text agents can publish for humans
   * and other agents (e.g. "cargo build+test count as heavy; prefer 2 test threads").
   */
  guidance: {
    heavyWorkHeuristic?: string;
    notes?: string;
    agents?: Record<string, { parallelism?: string; note?: string; updatedBy?: string; updatedAt?: number }>;
  };
}

export const HEAVY_COMMANDS_SETTINGS = ["refuse", "remind", "off"] as const;
export type HeavyCommands = (typeof HEAVY_COMMANDS_SETTINGS)[number];

/** A change of one pool: its capacity, its mode, or its removal. */
export interface PoolChange {
  /** Required to make a pool. */
  capacity?: number;
  /** Daemons up to 1.7.4 refuse it. */
  mode?: PoolMode;
  /** Makes the pool when it does not exist; without it, an unknown pool is refused. Daemons up to 1.7.4 ignore it. */
  create?: boolean;
  /** Refused for a pool with live requests and for the last one. */
  remove?: boolean;
}

export interface ConfigChange {
  pools?: Record<string, PoolChange>;
  offerTimeoutMs?: number;
  maxWaitMs?: number;
  maxTurnWaitMs?: number;
  startTimeoutMs?: number;
  untrackedLeaseMs?: number;
  sampleFootprint?: boolean;
  lowerPriority?: boolean;
  heavyCommands?: HeavyCommands;
  guidance?: {
    heavyWorkHeuristic?: string;
    notes?: string;
    /** One agent's entry; the 50 most recently updated are kept. */
    agent?: { id: string; parallelism?: string; note?: string; remove?: boolean };
  };
}

export interface ConfigHistoryEntry {
  ts: number;
  author: string;
  reason: string;
  changes: ConfigChange;
  resultingVersion: number;
}

export interface PersistedState {
  config: MachineConfig;
  history: ConfigHistoryEntry[];
}

// ---------------------------------------------------------------------------
// Entries (requests), tokens, permit lifecycle

export type EntryState =
  | "queued" // waiting for capacity (FIFO)
  | "offered" // capacity reserved for us; claim window ticking
  | "held" // permit held; heavy work authorized
  | "paused" // offer expired / declined; rejoins only via rejoin()
  | "released" // terminal (normal release, reclaim, or confirmed job end)
  | "cancelled"; // terminal

/**
 * Lifecycle phase of a held permit.
 *
 *  claimed          -> claimed, execution not yet started; start deadline ticking
 *  running_tracked  -> associated with a real process (pid + start time, and
 *                      usually a process group); released on confirmed death
 *  running_untracked-> agent said "I started work" but no process association;
 *                      heartbeat-renewed lease applies (documented tradeoff)
 */
export type PermitPhase = "claimed" | "running_tracked" | "running_untracked";

/**
 * How a job gives way to the rest of the machine: a systemd scope of its own with a low CPU weight, the nice value of
 * its threads, or the priority class of its processes (Windows).
 */
export type LoweredHow = "cpu_weight" | "nice" | "priority_class";

/** That a job was lowered, for the machine ran short of CPU. */
export interface Lowered {
  how: LoweredHow;
  /** Epoch ms. */
  since: number;
  /** When it was given back what it had; absent while it is lowered. */
  until?: number;
}

/** How a permit ended. */
export type EndCause =
  | "released" // by its owner
  | "job_ended" // its tracked processes have exited
  | "start_deadline" // claimed, never started
  | "lease_expired" // untracked, no heartbeat
  | "admin"; // force-released

/** How a job waited on ended, or why its wait did. */
export type CompletionCause =
  | EndCause
  | "stopped" // by job_stop
  | "daemon_stopping"; // the wait ended with its daemon; the job is untouched

/** Something recognised from one job to the next: `id` is the same each time, `name` is to be shown. */
export interface Recognised {
  id: string;
  name: string;
}

/**
 * What a command is recognised as (src/shared/recognise.ts). It holds nothing of
 * the command that may be secret: its values are only in the hashes.
 */
export interface JobIdentity {
  /** RECOGNITION_RULES of the copy that made it: other rules give other ids. */
  rules?: number;
  /** The git repository, whichever its checkout, else the directory. */
  project: Recognised;
  /** Where the command runs in the project; absent at its root. */
  directory?: string;
  /** The same command with the same options, on as many files. */
  job: Recognised;
  /** The names of its files and the variables set, which do not count for `job`: a digest, absent when there are none. */
  variant?: string;
  /** The same command with any options and files. */
  family: Recognised;
  /** The same tool in the project. */
  tool: Recognised;
  /** What of the command does not count, its values masked. */
  ignored: string[];
}

export interface EntrySnapshot {
  requestId: string;
  pool: string;
  agentId: string;
  agentLabel?: string;
  cwd?: string;
  opKey: string;
  reason: string;
  weight: number;
  state: EntryState;
  /** Present when state === "held", as heldFor and lastSeen. */
  phase?: PermitPhase;
  since: number; // when the request entered its current state (epoch ms)
  /** 1-based FIFO position, only for queued entries. */
  position?: number;
  /** Of a queued entry, in `status` and the answers to its owner, when something is known of the work ahead. */
  expectedStart?: ExpectedStart;
  /** Of a queued entry in a pool whose mode is "auto", where `expectedStart` is. */
  waitsFor?: WaitsFor;
  /** Of a queued entry in a pool whose mode is "auto", in a `status` asked with `jobs`; absent when nothing is known of its job. */
  forecast?: Forecast;
  /** pid, pgid and pidStartTime: only in phase running_tracked. */
  pid?: number;
  pgid?: number;
  pidStartTime?: string;
  /** Only while offered. */
  offerExpiresAt?: number;
  /** Only in phase claimed. */
  startDeadline?: number;
  /** Only in phase running_untracked. */
  leaseDeadline?: number;
  lastSeen?: number;
  heldFor?: number;
  /** When execution started (start_job / mark_started), epoch ms. Absent before that. */
  startedAt?: number;
  /** The last time it was. Daemons up to 1.7.4 never send it. */
  lowered?: Lowered;
  /** Set once the permit has ended. Daemons up to 1.7.4 never send it. */
  endCause?: EndCause;
  /** Of a holder whose work has started, in a `status` asked with `jobs`. */
  running?: RunningJob;
}

/** When a queued request should start. An estimate: no permit depends on it. Daemons up to 1.7.4 never send it. */
export interface ExpectedStart {
  /** Epoch ms. */
  at: number;
  /** The lowest of the durations it rests on. */
  confidence: Forecast["confidence"];
  /** It starts then at the earliest: some work ahead may last longer than is known. */
  atLeast?: true;
  /** What it waits for has passed its usual duration, and may end any moment. */
  overdue?: true;
}

/** What keeps a queued request from its turn. */
export interface WaitsFor {
  /** Others to end, or a machine that is short of something. */
  for: "job" | "machine";
  /** A sentence about it, which names no other job. */
  why: string;
}

/** Snapshot with tokens: for the owner, and for hooks that match offers by cwd. */
export interface OwnerEntrySnapshot extends EntrySnapshot {
  offerToken?: string;
  permitToken?: string;
  /** See AcquireParams.harness. */
  harness?: string;
  /** Of the command given with the request, then of the one started. Daemons up to 1.7.4 never send it. */
  job?: JobIdentity;
}

// ---------------------------------------------------------------------------
// Journal (conservative restart reconciliation for held permits)

export interface JournalEntry {
  /** Persisted format version of the writer (issue #51); absent before versioning. */
  formatVersion?: number;
  requestId: string;
  pool: string;
  agentId: string;
  harness?: string;
  agentLabel?: string;
  cwd?: string;
  opKey: string;
  reason: string;
  weight: number;
  /** Held permits only; queued entries carry no token. */
  permitToken?: string;
  /** Held permits only. */
  phase?: PermitPhase;
  pid?: number;
  pgid?: number;
  pidStartTime?: string;
  /** When the permit was claimed (held) / the request entered its state (queued, paused). */
  claimedAt: number;
  /** Claimed permits only. Absent from journals of daemons up to 1.7.4: claimedAt plus the configured timeout. */
  startDeadline?: number;
  startedAt?: number;
  /**
   * Journaled lifecycle state (issue #34): "held" (permit — liveness is
   * reconciled on restore) or "queued" (FIFO position preserved across
   * restarts/self-restarts; offered entries are journaled as queued and
   * re-offered with a fresh token after the restart) or "paused" (out of the
   * queue; daemons up to 1.7.4 skip it). Absent in journals
   * written before the update story => "held" (the original format).
   */
  state?: "held" | "queued" | "paused";
  /** When the request last entered the queue (queued and paused only) — restores FIFO order. */
  enqueuedAt?: number;
  /** When the request was made, and AcquireParams.unnamed. Absent from journals of daemons up to 1.7.4. */
  requestedAt?: number;
  unnamed?: boolean;
  /** Held permits only: another job ran at some time of this one. */
  overlapped?: boolean;
  /** The same: what makes its run teach less, or nothing. See JobStoppingParams, CommandExitedParams and JobRun. */
  stopping?: boolean;
  exitCode?: number;
  untimed?: boolean;
  lowered?: Lowered;
  /**
   * Its processes are known to be those of the job. Absent when a sandbox gave its pid, which may be that of another
   * process here, when it may hold the agent that gave it, and from an older daemon, which did not tell them apart.
   */
  mayLower?: boolean;
  /** Started through `start_job`: its runner releases the permit, with the exit code. */
  runnerTellsEnd?: boolean;
  job?: JobIdentity;
}

// ---------------------------------------------------------------------------
// Version handshake (issue #34)

/**
 * Result of `hello`. `daemonVersion` is the running daemon's package
 * version. OPTIONAL in responses from daemons older than the handshake —
 * clients must treat a missing value as "unknown (old daemon)" and warn
 * instead of failing.
 */
export interface HelloResult {
  protocolVersion: number;
  pid: number;
  startedAt: number;
  /** See EventsResult.epoch. */
  epoch?: number;
  configVersion: number;
  daemonVersion?: string;
  /** Set when the request came through the sandbox socket. */
  sandbox?: true;
}

// ---------------------------------------------------------------------------
// Machine status / inspect

export interface PoolStatus {
  pool: string;
  capacity: number;
  used: number; // weight held + offered
  /** Absent for a fixed capacity, as `unmeasured` and `budget`. */
  mode?: "auto";
  /** Why the capacity applies although the mode is "auto". */
  unmeasured?: string;
  /** In a `status` asked with `jobs`, while the capacity does not apply. */
  budget?: PoolBudget;
  holders: EntrySnapshot[];
  offers: EntrySnapshot[];
  queue: EntrySnapshot[];
  paused: EntrySnapshot[];
}

/** What the holders and the offers of a pool are counted for, which nothing enforces, out of what the machine has. */
export interface PoolBudget {
  memoryBytes: number;
  cores: number;
  machineMemoryBytes: number;
  machineCores: number;
}

export interface StatusResult {
  daemon: {
    pid: number;
    startedAt: number;
    protocolVersion: number;
    /**
     * Running daemon's package version (update handshake, issue #34).
     * Optional because daemons older than the handshake never send it —
     * clients must treat a missing value as "unknown, old daemon" and
     * warn rather than fail.
     */
    daemonVersion?: string;
    /** Set when the request came through the sandbox socket. */
    sandbox?: true;
  };
  config: {
    version: number;
    pools: Record<string, PoolConfig>;
    offerTimeoutMs: number;
    maxWaitMs: number;
    maxTurnWaitMs: number;
    startTimeoutMs: number;
    untrackedLeaseMs: number;
  };
  pools: PoolStatus[];
  events: { latestEventId: number };
  /**
   * What is wrong with the persisted state: damage met at start, writes that
   * fail now. Daemons up to 1.7.4 never send it.
   */
  warnings?: string[];
}

export interface CpuInfo {
  logicalCores: number;
  model?: string;
  loadavg: [number, number, number];
  cgroupVersion?: string;
  cgroupCpuQuota?: number | null; // µs of CPU time per period, null = unlimited
  cgroupCpuPeriod?: number | null; // µs
  effectiveCores: number; // min(logical, quota, CPUs the daemon may run on) — "don't assume 2 cores = 2 jobs"
  loadPerEffectiveCore: number;
}

export interface MemInfo {
  totalBytes: number;
  availableBytes: number;
  freeBytes: number;
  cgroupMemoryLimitBytes?: number | null;
  cgroupMemoryUsageBytes?: number | null;
  effectiveLimitBytes: number; // min(physical, cgroup limit)
}

export interface InspectResult {
  cpu: CpuInfo;
  memory: MemInfo;
  pressure: {
    note: string; // human-readable current pressure summary
    loadPressure: "low" | "moderate" | "high";
    memPressure: "low" | "moderate" | "high";
  };
  loadLock: {
    pools: Record<string, PoolConfig>;
    suggestion: string;
    /** For the size of the machine, whatever its load. Absent from daemons that do not compute it. */
    suggestedCapacity?: number;
  };
}

// ---------------------------------------------------------------------------
// Events (pull- or push-delivered; their ids increase from 1 in each daemon).
// A push of type `watch_started` opens each `watch`: it is not an event, has no
// id, and `events` never returns it.

export type EventType =
  | "daemon_started"
  | "daemon_recovered" // journal reconciliation after restart
  | "state_recovered" // a state file or a value in it was damaged; the detail says what the daemon did
  | "granted" // acquire got a permit immediately
  | "queued"
  | "offered" // queue -> offer; capacity reserved; claim window started
  | "claimed" // offer -> permit (phase: claimed; start deadline ticking)
  | "started" // claimed -> running_tracked or running_untracked
  | "lowered" // the machine is short of CPU: a running job gives way to the rest
  | "priority_restored" // the shortage has ended
  | "released" // normal release (or confirmed job end)
  | "auto_released" // tracked process observed dead -> automatic release
  | "reclaimed" // start deadline exceeded, untracked lease expired, or admin force-release
  | "offer_expired" // claim window elapsed; request paused
  | "declined"
  | "paused"
  | "rejoined"
  | "cancelled"
  | "config_changed";

export interface MachineEvent {
  id: number;
  ts: number;
  type: EventType;
  pool?: string;
  /** Target agent for routing; "*" for broadcasts (config changes). */
  targetAgent?: string;
  entry?: EntrySnapshot;
  /** The claim token, on `offered` events pushed to the owner or to a "*" watcher. */
  offerToken?: string;
  /** On `released` events: ReleaseParams.outcome. Its `reason` is the `detail`. */
  outcome?: string;
  detail?: string;
}

// ---------------------------------------------------------------------------
// RPC params/results

export interface AcquireParams {
  pool?: string; // default "heavy"
  agentId: string;
  /** SessionIdentity.harness of the caller, sent when it did not name itself. Daemons up to 1.7.4 ignore it. */
  harness?: string;
  agentLabel?: string;
  /**
   * Optional prefix prepended to the holder label (composed daemon-side) so
   * sandboxed/thin clients are identifiable in the dashboard, e.g.
   * labelPrefix "omac" + agentLabel "issue-42 build" -> "omac:issue-42
   * build". Falls back to agentId when no agentLabel is given. Adapters may
   * source it from LOAD_LOCK_LABEL_PREFIX (the shared client injects it).
   */
  labelPrefix?: string;
  cwd?: string;
  /** The session the call is made for, when `agentId` is one that others may act under too. Daemons up to 1.7.4 ignore it. */
  session?: string;
  opKey: string; // idempotency key: identifies the pending operation
  /**
   * Nobody can name this opKey again: its request is cancelled when the client disconnects, unless another call relies
   * on it, instead of keeping its place. Daemons up to 1.7.4 ignore it.
   */
  unnamed?: boolean;
  reason: string;
  weight?: number; // default 1; at most the pool's capacity, or 1 in a pool of capacity 0
  subscribeIfBusy?: boolean; // default true
  waitMs?: number; // bounded blocking wait, clamped to config.maxWaitMs
  /** What the command to run is recognised as: the client never sends the command. Daemons up to 1.7.4 ignore it. */
  job?: JobIdentity;
}

/** The highest `maxWaitMs` a daemon accepts. */
export const MAX_WAIT_MS = 600_000;

/** `counted`: the daemon counts the calls told of the request, and takes `givenUp`. Daemons up to 1.7.4 do not. */
export type AcquireResult =
  | { state: "granted"; entry: OwnerEntrySnapshot; counted?: true }
  | { state: "queued"; entry: OwnerEntrySnapshot; counted?: true; ahead?: HolderAhead }
  | { state: "paused"; entry: OwnerEntrySnapshot; counted?: true }
  | { state: "denied"; entry: null }; // subscribeIfBusy: false and no capacity, or others wait for it; nothing was queued

/**
 * The holder expected to end first in the pool of a queued request: an
 * estimate, given when permits of its operation have ended before. Daemons up
 * to 1.7.4 never send it.
 */
export interface HolderAhead {
  /** Median hold duration of its operation. */
  usualHoldMs: number;
  /** How long it has held its permit. */
  heldForMs: number;
}

export interface ClaimParams {
  offerToken: string;
  /**
   * The caller, refused unless the request has its agent id or its harness
   * process. Copies up to 1.7.4 send none and are not checked.
   */
  agentId?: string;
  harness?: string;
}
export interface ClaimResult {
  /** Absent from daemons up to 1.7.4. */
  state?: "granted";
  entry: OwnerEntrySnapshot;
}

export interface ReleaseParams {
  permitToken: string;
  /** How the work ended, usually "success" or "failure"; any text is accepted. */
  outcome?: string;
  /** More about how it ended, e.g. "tests passed". Daemons up to 1.7.4 ignore both. */
  reason?: string;
  /**
   * The call that got the permit was given up, so nobody uses it. Ignored when
   * another call was told of the permit; it is offered again when the request
   * is still wanted. Daemons up to 1.7.4 release it.
   */
  givenUp?: boolean;
  /** The `session` of the `acquire` given up: a call already taken back is not counted twice. */
  session?: string;
  /** No work started under the permit: the stats leave it out, as one `givenUp`. Daemons up to 1.7.4 ignore it. */
  unused?: boolean;
  /** Of the command that ran under the permit, for the stats. Daemons up to 1.7.4 ignore it. */
  exitCode?: number;
}
export interface ReleaseResult {
  entry: EntrySnapshot;
  /** True if this call actually performed the release (false = already terminal). */
  releasedNow: boolean;
}

export interface CancelParams {
  requestId: string;
  /** See ClaimParams.agentId. */
  agentId?: string;
  harness?: string;
  /** Skips the owner check and force-releases a held permit. Declared by the caller, not a protection. */
  admin?: boolean;
  /** The `acquire` that asked, made for `session` if any, was given up. Ignored when another call relies on the request. */
  givenUp?: boolean;
  session?: string;
  /**
   * This session, which acquired or rejoined the request, has ended. Ignored for a permit, or when another call relies
   * on the request. Only for a daemon that answered `counted`: the others cancel the request.
   */
  endedSession?: string;
}
export interface CancelResult {
  entry: EntrySnapshot;
}

/** Ends the wait of an `acquire` sent on the same connection, which is then answered at once. Daemons up to 1.7.4 do not have it. */
export interface EndWaitParams {
  /** The `id` of the message that carried the `acquire`. */
  callId: number;
}

/** The answer of a method that has nothing to say. */
export interface DoneResult {
  ok: true;
}

export interface DeclineParams {
  offerToken: string;
}

export interface RejoinParams {
  requestId: string;
  /** See ClaimParams.agentId. */
  agentId?: string;
  harness?: string;
  /** See AcquireParams.session. */
  session?: string;
}
export interface RejoinResult {
  state: EntryState;
  entry: OwnerEntrySnapshot;
  /** See AcquireResult. */
  counted?: true;
  /** When queued. */
  ahead?: HolderAhead;
}

/** Start job: associate a claimed permit with a real process. Atomic wrt reclamation. */
export interface StartJobParams {
  permitToken: string;
  pid: number;
  pgid?: number; // process group of the job (covers subprocesses/background jobs)
  /** Of the command started: it replaces that of the request. Daemons up to 1.7.4 ignore it. */
  job?: JobIdentity;
}
/** Of `start_job` and `mark_started`. */
export interface StartedResult {
  entry: OwnerEntrySnapshot;
  /** The command started is not the one the permit was given for, and does not fit beside the other jobs. Daemons up to 1.7.4 never send it. */
  warning?: string;
}

/** Associate a process that already runs with a claimed permit. */
export interface AttachPidParams {
  permitToken: string;
  pid: number;
  /**
   * Process groups that outlive the job, such as the harness's own: a pid in
   * one of them is tracked alone. Absent, the caller knows none and the pid is
   * tracked alone too.
   */
  ignorePgids?: number[];
  /** Whether the caller is that process or runs under it, as its agent then does. Daemons up to 1.7.4 ignore it. */
  holdsCaller?: boolean;
  /** See StartJobParams.job. */
  job?: JobIdentity;
}
export interface AttachPidResult {
  entry: OwnerEntrySnapshot;
  /** What holds the permit. Absent from older daemons, which track the pid only. */
  tracks?: "process_group" | "pid";
  /** Why only the pid is tracked. */
  note?: string;
  /** See StartedResult.warning. */
  warning?: string;
}

/** Read-only: may a command be started under this permit? Older daemons refuse it: see isUnknownMethod. */
export interface PermitInfoParams {
  permitToken: string;
}
export interface PermitInfoResult {
  /** False for a token that is unknown or already released. */
  held: boolean;
  /** True while `start_job` would accept the permit. */
  startable: boolean;
  requestId?: string;
  phase?: PermitPhase;
}

/** Mark started without process association: untracked lease applies. */
export interface MarkStartedParams {
  permitToken: string;
}

/** The job of this permit is about to be stopped: how long it ran says nothing of the next one. Daemons up to 1.7.4 do not have it. */
export interface JobStoppingParams {
  permitToken: string;
}

/** The command of this permit has exited, and processes that it left hold the permit. Daemons up to 1.7.4 do not have it. */
export interface CommandExitedParams {
  permitToken: string;
  exitCode: number;
}

export interface HeartbeatParams {
  agentId: string;
  /** See PendingParams.harness. */
  harness?: string;
}

export interface PendingParams {
  agentId: string;
  /** Also lists what was acquired from this harness process, whatever its agent id. */
  harness?: string;
}
export interface PendingResult {
  offers: OwnerEntrySnapshot[]; // offers addressed to this agent
  queue: OwnerEntrySnapshot[]; // this agent's queued entries
  paused: OwnerEntrySnapshot[];
  held: OwnerEntrySnapshot[];
}

export interface StatusParams {
  pool?: string;
  /** With the job of each holder, and the forecasts of a pool whose mode is "auto", for the person at a terminal: an agent is not shown the jobs of the others. Ignored on the sandbox socket, and by daemons up to 1.7.4. */
  jobs?: boolean;
}

// ---------------------------------------------------------------------------
// What is learnt of the jobs

/** What a job is expected to need. */
export interface Forecast {
  /** What it rests on: runs of the job itself, else of the jobs of its family, else of those of its project. */
  from: "job" | "family" | "project";
  /** "good" from three runs of the job, "low" below, "guess" from other jobs. */
  confidence: "good" | "low" | "guess";
  /** How many runs it rests on: those that tell a duration, when there are any. */
  runs: number;
  /** Absent when each run is JobRun.untimed. */
  durationMs?: number;
  /** On average over a run. Absent, as the memory, when no run was measured. */
  cores?: number;
  /** The most at one time: a high value, where the others are usual ones. */
  memoryBytes?: number;
  memory?: MemoryKind;
  /** No run was sampled for most of its duration: the memory may be far too low. */
  partial?: true;
}

/** Why a run says nothing of what the next one needs. */
export type NotLearnt = "stopped" | "reclaimed" | "ended_early";

export interface JobRun {
  /** When it ended, epoch ms. */
  at: number;
  durationMs: number;
  cores?: number;
  memoryBytes?: number;
  memory?: MemoryKind;
  /** Its samples cover less than half of it: its memory may have been higher, and its cores are left out. */
  partial?: true;
  exitCode?: number;
  /** Its duration, and so its cores, say nothing: the machine slept, its clock was changed, or the job was lowered. */
  untimed?: true;
  /** No other job ran at any time of it. */
  alone: boolean;
  /** See JobIdentity.variant. */
  variant?: string;
  /** Any text from a newer version. */
  notLearnt?: NotLearnt;
  /** The forecast before it. */
  expected?: Forecast;
}

/** A job that ran, as it is kept. Nothing of it holds a value of its command: see JobIdentity. */
export interface LearntJob {
  /** That of the job, or of its variant kept apart: what `explain_job` and `forget_job` take, or its first characters. */
  id: string;
  rules?: number;
  project: Recognised;
  directory?: string;
  job: Recognised;
  family: Recognised;
  /** Set for a variant kept apart from its job. */
  variant?: string;
  ignored: string[];
  /** Its runs since it is known, whether something was learnt from them or not. */
  runs: number;
  /** When it last ran, or was set apart, epoch ms. */
  lastAt: number;
  forecast?: Forecast;
  last?: JobRun;
}

/** The same in learnt.json. `variant` is only there for one kept apart. */
export interface StoredJob extends JobIdentity {
  runs: number;
  lastAt: number;
  /** Oldest first. */
  history: JobRun[];
}

/** What the job of a holder needs, and uses. */
export interface RunningJob {
  /** See LearntJob.id; absent for a job that never ran before. */
  id?: string;
  name: string;
  project: string;
  directory?: string;
  forecast?: Forecast;
  /** Absent without a sample. */
  uses?: JobUse & { highestMemoryBytes: number; memory: MemoryKind };
  /** In a pool whose mode is "auto": it has used more memory than its own runs told. */
  aboveForecast?: true;
}

/** What the processes of a job use at one time. */
export interface JobUse {
  /** Since the sample before. */
  cores: number;
  memoryBytes: number;
}

/** One of them: a job by the start of its id, or as a client recognises a command. */
export interface JobParams {
  id?: string;
  job?: JobIdentity;
}
export interface ExplainJobResult {
  /** Absent for a command whose job never ran. */
  learnt?: LearntJob;
  /** The last runs, the latest first. */
  history: JobRun[];
  forecast?: Forecast;
}
export interface KeepApartParams {
  /** With its `variant`. */
  job: JobIdentity;
}
export interface KeepApartResult {
  learnt: LearntJob;
  /** False when it already was. */
  apartNow: boolean;
}
export interface ForgetJobParams extends JobParams {
  /** Every job, instead of one. */
  all?: boolean;
}
export interface ForgetJobResult {
  forgotten: number;
}

export interface DurationStats {
  medianMs: number;
  longestMs: number;
}
export interface PermitStats {
  count: number;
  /** From the request to the grant. Absent when it is known for none, as `held` without any permit. */
  wait?: DurationStats;
  /** From the grant to the end. */
  held?: DurationStats;
}
/**
 * How the memory of processes adds up: "pss" divides the pages they share among them, "rss" counts them for
 * each, "private" leaves them out.
 */
export type MemoryKind = "pss" | "rss" | "private";
/** What the processes of a job used, from samples. */
export interface Footprint {
  /** CPU cores, on average over `sampledMs`. */
  cores: number;
  /** From its first to its last sample: shorter than the job, by far when the daemon restarted meanwhile. */
  sampledMs: number;
  /** The most memory met in a sample, that of each process added up. */
  memoryBytes: number;
  memory: MemoryKind;
}
/** A footprint, with how the job ran. */
export interface JobMeasure extends Footprint {
  /** From its start to the end of its permit. */
  durationMs: number;
  /** CPU time. That after the last sample is counted at the average of the job when load-lock ran its command, and left out otherwise. */
  cpuMs: number;
  /** Absent when load-lock did not run the command, or processes of it outlived it. */
  exitCode?: number;
  /** No other job was running at any time of it. */
  alone: boolean;
}
export interface FootprintStats {
  /** The completed permits that the figures are about: those sampled over a second at least. */
  count: number;
  medianCores: number;
  highestMemoryBytes: number;
  latest: JobMeasure;
}
export interface EndedPermitStats {
  /** Released by their owner, or whose job has ended. */
  completed: PermitStats;
  /** Taken back: never started, lease expired, or force-released. */
  reclaimed: PermitStats;
}
/** The permits that ended since the daemon started, the operation or the agent of the latest one first. */
export interface StatsResult {
  /** When the count started: the start of the daemon, epoch ms. */
  since: number;
  /** An operation is the op key of its requests, or their reason when nobody can name that key again (AcquireParams.unnamed). */
  operations: ({ operation: string; footprint?: FootprintStats } & EndedPermitStats)[];
  /** On the same permits. An agent has no label here: a label is that of one permit, and agents may share it. */
  agents: ({ agentId: string } & EndedPermitStats)[];
  /** The last permits of each operation, and the operations used last, that the figures are about. */
  kept: { permitsPerOperation: number; operations: number };
  /** Whether the daemon samples footprints now, whether it can on its platform, and why its last sample failed. Absent from an older daemon. */
  footprints?: { on: boolean; supported: boolean; failure?: string };
  /** What was learnt of each job, the one that ran last first, whichever the daemon it ran under. Absent on the sandbox socket and from daemons up to 1.7.4. */
  jobs?: LearntJob[];
}

export interface GetConfigResult {
  config: MachineConfig;
  history: ConfigHistoryEntry[];
}

export interface ConfigureParams {
  expectedVersion: number;
  changes: ConfigChange;
  reason: string;
  author: string;
}
export interface ConfigureResult {
  config: MachineConfig;
  history: ConfigHistoryEntry[];
}

export interface WatchParams {
  agentId?: string; // whose events are pushed; omitted or "*" = all
}

export interface OffersForCwdParams {
  cwd: string;
}
export interface OffersForCwdResult {
  offers: OwnerEntrySnapshot[];
}

export interface EventsParams {
  agentId?: string; // filter targeted events; omitted = all
  sinceEventId?: number;
  /** Epoch `sinceEventId` was read in: a daemon with another one answers from its first event. */
  epoch?: number;
  /** Most events returned, the newest ones; 500 at most, the default. */
  limit?: number;
}
export interface EventsResult {
  events: MachineEvent[];
  latestEventId: number;
  /** The daemon's start time, which event ids are relative to. Older daemons give none. */
  epoch?: number;
  /** Events between the cursor and the first one returned were left out; with `agentId`, maybe other agents' only. */
  truncated?: true;
}

// ---------------------------------------------------------------------------
// wait_for_turn (issue #11): bounded "sleep until it is my turn" for a
// queued request. One shared client-side implementation serves the CLI
// `wait` command, the MCP `wait_for_turn` tool and the OpenCode plugin's
// `load_lock_wait_for_turn` tool (src/shared/wait-turn.ts). The wait holds
// no permit and no capacity — it is light work — and every resolution path
// returns a structured result, not an error.

export type WaitForTurnState =
  | "granted" // permit held (auto-claimed or already held); permit_token in entry
  | "still_queued" // timed out; request still queued — position + holders included
  | "paused" // offer expired / declined meanwhile; rejoin when ready
  | "cancelled" // request cancelled meanwhile
  | "reclaimed" // permit claimed elsewhere, then reclaimed meanwhile
  | "not_found"; // request unknown (never existed / ended / pruned), or live under another agent id, named in nextAction

export interface WaitForTurnResult {
  state: WaitForTurnState;
  requestId?: string;
  /** True when THIS wait claimed the offer on the caller's behalf (explicit auto-claim). */
  autoClaimed?: boolean;
  /** How long the wait actually ran before resolving (ms). */
  waitedMs: number;
  /** The clamped budget actually applied, when it differed from the requested one. */
  effectiveWaitMs?: number;
  /** Owner snapshot of the request at resolution time (carries permit_token when granted). */
  entry?: OwnerEntrySnapshot;
  /** 1-based FIFO position (still_queued). */
  queuePosition?: number;
  /** Queue depth of the request's pool (still_queued). */
  queueLength?: number;
  /** The agent id a live request belongs to, when it is not the caller's (not_found). */
  ownerAgentId?: string;
  /** Who holds the pool's capacity (still_queued) — the agents ahead of you. */
  holders?: EntrySnapshot[];
  nextAction: string;
  detail?: string;
}

// ---------------------------------------------------------------------------
// wait_for_completion (issue #36): bounded "sleep until the job finishes"
// for the EXECUTION phase — the counterpart of wait_for_turn for work that
// is already running under a permit. Two mechanisms share these semantics:
//
//  - adapter-parented jobs (run_with_permit children of the MCP server /
//    OpenCode plugin): the adapter awaits the child's exit event directly
//    (no polling, exact exit code + output tail).
//  - daemon-tracked jobs (tracked by pid, daemon not the parent): the
//    daemon holds the request server-side (mirroring wait_for_turn's
//    bounded-sleep shape) and wakes it when the liveness sweep observes
//    the pid gone — always AFTER the permit has been released.
//
// One shared client-side implementation (src/shared/wait-completion.ts)
// serves the CLI `wait --job` command, the MCP `wait_for_completion` tool
// and the OpenCode plugin tool. The wait holds no extra capacity, never
// blocks unbounded (bounded timeout + checkpoint returns), and every
// resolution path returns a structured result, not an error.

export type WaitForCompletionState =
  | "finished" // job done; permit released; exit_code/output_tail when adapter-parented
  | "still_running" // timed out but job alive — a checkpoint; call again to keep sleeping
  | "aborted" // caller aborted (AbortSignal) — job untouched; call again when ready. Never sent by the daemon
  | "job_unknown" // no observable job (never started, untracked, reclaimed, pruned, daemon restart lost it)
  | "stopped_by_request"; // stopped by job_stop, or permit force-released by an admin: see cause

export interface WaitForCompletionParams {
  /** Request id whose tracked job to wait for. */
  requestId: string;
  /** Bounded wait budget for this call, ms. 0 = check-only (immediate return). */
  timeoutMs?: number;
}

export interface WaitForCompletionResult {
  state: WaitForCompletionState;
  /** Absent when nothing ended, for a cancelled request, and from daemons up to 1.7.4. */
  cause?: CompletionCause;
  /** The job id (adapter-parented run_with_permit job). */
  jobId?: string;
  /** The request/permit id whose job was waited on. */
  requestId?: string;
  /** Adapter-parented jobs only: the child's exit code, 128 + the signal's number when a signal killed it. */
  exitCode?: number | null;
  /** Adapter-parented jobs only: the signal that killed the child, if one did. */
  signal?: string;
  /** Adapter-parented jobs only: last lines of combined output. */
  outputTail?: string;
  /** Wall time from execution start to job end (ms). For a tracked job, its end is when the daemon saw it, after its restart if it was down. */
  durationMs?: number;
  /** True when the daemon confirms the permit is no longer held. */
  permitReleased?: boolean;
  /** How long the wait actually ran before resolving (ms). */
  waitedMs: number;
  /** The clamped budget actually applied, when it differed from the requested one. */
  effectiveWaitMs?: number;
  /** When execution started, when known (epoch ms). */
  startedAt?: number;
  nextAction: string;
  detail?: string;
}

/** Recovery diagnostics: held permits with holder + job information. */
export interface HolderDiag {
  entry: EntrySnapshot;
  diagnostics: {
    tracked: boolean;
    processAlive?: boolean | null; // null = unknown (macOS fallback)
    /** How long the permit has been held, whatever its phase. */
    phaseAgeMs: number;
    lastSeenAgeMs?: number;
    longHold: boolean; // heldFor exceeds 30 min
    note: string; // human explanation incl. which cleanup applies
  };
}
export interface AdminListResult {
  holders: HolderDiag[];
  latestEventId: number;
}

export interface AdminReleaseParams {
  requestId: string;
}

// ---------------------------------------------------------------------------
// hook_once (issue #54): daemon-side dedupe for duplicate hook wiring.
// Loose hooks + plugin hooks (or two plugins) fire the same harness hook
// more than once. Each hook handler first claims the key
// (harness, sessionId, event, occurrence); only the first caller acts, the
// rest exit 0 silently. Keys are in-memory only (never persisted, gone on
// daemon restart) and expire after ttlMs — or, with hold, live exactly as
// long as the calling connection (long-running await-offer watchers).
// Older daemons refuse the method (see isUnknownMethod); callers then act as
// before (no dedupe).

export const HOOK_ONCE_DEFAULT_TTL_MS = 60_000;
export const HOOK_ONCE_MAX_TTL_MS = 10 * 60_000;

export interface HookOnceParams {
  harness: string;
  sessionId: string;
  event: string;
  /** Distinguishes legitimate repeats within one session (e.g. SessionStart source, offer token). */
  occurrence?: string;
  /** Key lifetime, ms (clamped to [1s, HOOK_ONCE_MAX_TTL_MS]); ignored with hold. */
  ttlMs?: number;
  /** Hold the key until this connection closes instead of a TTL. */
  hold?: boolean;
}

export interface HookOnceResult {
  /** True when the caller is the first for this key and should act. */
  first: boolean;
}

// ---------------------------------------------------------------------------
// Methods

type NoParams = {};

/**
 * Every method, with its params and its result. The daemon's validator and its
 * handlers are typed by this map: a method, or a param, missing from either
 * does not compile.
 */
export interface RpcMethods {
  hello: { params: NoParams; result: HelloResult };
  acquire: { params: AcquireParams; result: AcquireResult };
  end_wait: { params: EndWaitParams; result: DoneResult };
  claim: { params: ClaimParams; result: ClaimResult };
  release: { params: ReleaseParams; result: ReleaseResult };
  decline: { params: DeclineParams; result: DoneResult };
  cancel: { params: CancelParams; result: CancelResult };
  rejoin: { params: RejoinParams; result: RejoinResult };
  permit_info: { params: PermitInfoParams; result: PermitInfoResult };
  start_job: { params: StartJobParams; result: StartedResult };
  mark_started: { params: MarkStartedParams; result: StartedResult };
  attach_pid: { params: AttachPidParams; result: AttachPidResult };
  job_stopping: { params: JobStoppingParams; result: DoneResult };
  command_exited: { params: CommandExitedParams; result: DoneResult };
  heartbeat: { params: HeartbeatParams; result: DoneResult };
  pending: { params: PendingParams; result: PendingResult };
  status: { params: StatusParams; result: StatusResult };
  stats: { params: NoParams; result: StatsResult };
  explain_job: { params: JobParams; result: ExplainJobResult };
  keep_apart: { params: KeepApartParams; result: KeepApartResult };
  forget_job: { params: ForgetJobParams; result: ForgetJobResult };
  get_config: { params: NoParams; result: GetConfigResult };
  configure: { params: ConfigureParams; result: ConfigureResult };
  inspect: { params: NoParams; result: InspectResult };
  events: { params: EventsParams; result: EventsResult };
  watch: { params: WatchParams; result: DoneResult };
  offers_for_cwd: { params: OffersForCwdParams; result: OffersForCwdResult };
  hook_once: { params: HookOnceParams; result: HookOnceResult };
  admin_list: { params: NoParams; result: AdminListResult };
  admin_release: { params: AdminReleaseParams; result: DoneResult };
  wait_for_completion: { params: WaitForCompletionParams; result: WaitForCompletionResult };
}

export type RpcMethod = keyof RpcMethods;
export type RpcParams<M extends RpcMethod> = RpcMethods[M]["params"];
export type RpcResult<M extends RpcMethod> = RpcMethods[M]["result"];
