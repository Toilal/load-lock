/**
 * load-lock core: the synchronous state machine of the machine-wide counting
 * semaphore. The daemon drives timers, process liveness checks, journaling
 * and persistence. All mutations are serialized by construction
 * (single-threaded event loop of the daemon), so every method of Machine is
 * atomic with respect to every other call. Notably,
 * execution association (start_job) is atomic with respect to reclamation:
 * a start either observes a live claimed permit and transitions it, or fails.
 *
 * Permit lifecycle (see docs/ARCHITECTURE.md):
 *   acquire --grant--> held(phase=claimed, start deadline)
 *   offer --claim----> held(phase=claimed, start deadline)
 *   claimed --start_job-------> held(phase=running_tracked, pid+pgid tracked)
 *   claimed --mark_started----> held(phase=running_untracked, heartbeat lease)
 *   running_* --job end-------> released (automatic or explicit, idempotent)
 *   claimed past deadline ----> released (reclaimed)
 *   untracked lease expired --> released (reclaimed)
 *
 * Invariants (covered by tests):
 *  - used(pool) = sum(weights of held) + sum(weights of offered) <= capacity,
 *    except temporarily after a capacity decrease (holders always finish), and
 *    in a pool whose mode is "auto", which grants by budget.ts instead.
 *  - Queue admission is strict FIFO per pool: a request is granted at once only
 *    when its pool has no queue.
 *  - No request weighs more than its pool can ever admit, unless the capacity
 *    was lowered after it was made. A pool of capacity 0 is paused: it queues
 *    requests of weight 1.
 *  - Offers reserve capacity; an expired/declined offer passes capacity to
 *    the next waiter and the request becomes `paused` (never auto-recycled),
 *    and is cancelled when it has not rejoined within PAUSED_FOR_MS.
 *  - Tokens (offer/permit) are opaque and single-use; terminal states
 *    invalidate them (kept briefly for idempotency). Permit tokens go to
 *    their owner; offer tokens also to whoever watches "*" or matches offers
 *    by cwd.
 *  - claim, cancel and rejoin are refused to a caller that names itself and
 *    is not the owner, by agent id or by harness process; one that sends no
 *    agentId is not checked.
 *  - acquire() is idempotent per (agentId, opKey) while a request is live.
 *  - A forgotten release cannot permanently block the queue: every held
 *    permit has an automatic exit (start deadline, tracked process death, or
 *    untracked lease). A known-running tracked job is never revoked on
 *    duration alone.
 */
import {
  DAEMON_PROTOCOL_VERSION,
  AcquireParams,
  AcquireResult,
  CancelParams,
  CancelResult,
  ClaimResult,
  ConfigChange,
  ConfigHistoryEntry,
  ConfigureParams,
  ConfigureResult,
  EndCause,
  EntrySnapshot,
  EntryState,
  EventType,
  EventsParams,
  EventsResult,
  Footprint,
  JobMeasure,
  JobUse,
  GetConfigResult,
  ExpectedStart,
  HolderAhead,
  HolderDiag,
  JobIdentity,
  Lowered,
  WaitsFor,
  JournalEntry,
  MachineConfig,
  MachineEvent,
  OwnerEntrySnapshot,
  PermitInfoResult,
  PermitPhase,
  PoolBudget,
  PoolChange,
  PoolConfig,
  PoolStatus,
  ProtocolError,
  RejoinParams,
  ReleaseParams,
  ReleaseResult,
  RunningJob,
  StatsResult,
  StatusResult,
} from "../shared/protocol.js";
import { withoutAdapterCopies } from "../shared/configure.js";
import { boundedJob, boundedRequestText, boundedText, MAX_LABEL, MAX_OUTCOME, MAX_REASON } from "../shared/text.js";
import { checkConfigChanges, checkNewPoolName, readJournalEntry } from "../shared/validate.js";
import { Budget, expectedOf, type MachineFigures, type Need, type Obstacle, startedBesideOthers, turnNotFor, type Unmeasured, waitsFor } from "./budget.js";
import { expectedStarts, type Start, type UsualHold, withinCapacity, type Work } from "./expected-start.js";
import type { FollowedJob } from "./footprint.js";
import { jobMark } from "../shared/job-mark.js";
import { EndedPermits } from "./stats.js";
import { type EndedRun, LearntJobs } from "./learnt.js";
import { checkWeight } from "../shared/weight.js";

import { randomBytes } from "node:crypto";

const MAX_EVENTS = 2000;
const MAX_PULLED_EVENTS = 500;
const MAX_HISTORY = 50;
export const LONG_HOLD_MS = 30 * 60_000; // diagnostics threshold, never a revocation
const UNKNOWN_PERMIT = "unknown permit token: the permit was released, or taken back, and then other heavy work may have overlapped yours";
const PRUNE_AFTER_MS = 60 * 60_000; // terminal entries kept this long for idempotent retries
const PAUSED_FOR_MS = 60 * 60_000; // a request paused this long is cancelled
const MAX_AGENT_GUIDANCE = 50; // agent ids can come from sessions: the oldest entries go

export function defaultConfig(): MachineConfig {
  return {
    version: 1,
    pools: { heavy: { capacity: 1 } },
    offerTimeoutMs: 30_000,
    maxWaitMs: 5_000,
    maxTurnWaitMs: 600_000,
    startTimeoutMs: 120_000,
    untrackedLeaseMs: 15 * 60_000,
    sampleFootprint: true,
    lowerPriority: true,
    heavyCommands: "refuse",
    guidance: {},
  };
}

interface Entry {
  id: string;
  pool: string;
  agentId: string;
  /** See AcquireParams.harness. */
  harness?: string;
  agentLabel?: string;
  cwd?: string;
  opKey: string;
  reason: string;
  weight: number;
  state: EntryState;
  since: number; // ms, when entered current state
  offerToken?: string;
  offerExpiresAt?: number;
  permitToken?: string;
  phase?: PermitPhase;
  startDeadline?: number;
  pid?: number;
  pgid?: number;
  pidStartTime?: string;
  startedAt?: number;
  leaseDeadline?: number;
  lastSeen?: number;
  enqueuedAt?: number;
  /** Unknown for a permit that a daemon up to 1.7.4 journaled. */
  requestedAt?: number;
  /** See AcquireParams.unnamed. */
  unnamed?: boolean;
  /** See OwnerEntrySnapshot.job. */
  job?: JobIdentity;
  endCause?: EndCause;
  footprint?: Footprint;
  /** At the last sample. */
  use?: JobUse;
  /** The memory of `use` when the machine was last looked at. */
  usedBytes?: number;
  /** See JobStoppingParams. */
  stopping?: boolean;
  /** See CommandExitedParams. */
  exitCode?: number;
  /** See JobRun.untimed. */
  untimed?: boolean;
  /** See EntrySnapshot.lowered. */
  lowered?: Lowered;
  /** See JournalEntry. */
  mayLower?: boolean;
  /** See JournalEntry. */
  runnerTellsEnd?: boolean;
  /** When its processes were first found gone. */
  goneAt?: number;
  /** Another job ran at some time of this one. */
  overlapped?: boolean;
  /** Journal fields this version doesn't know (written by a newer daemon); written back as-is (issue #51). */
  journalExtra?: Record<string, unknown>;
}

/** Who asks: see ClaimParams. */
interface Caller {
  agentId: string;
  harness?: string;
}

/** What an `acquire` finds: the daemon claims an offer before it answers. `created`: the request is this call's. */
export type FoundRequest = (AcquireResult | { state: "offered"; entry: OwnerEntrySnapshot }) & { created?: true };

/** An offer that ended without a claim. */
interface PastOffer {
  requestId: string;
  how: "expired" | "declined" | "cancelled";
  at: number;
}

/** Typed so that a field added to JournalEntry has to be added here. */
const JOURNAL_FIELDS: Record<keyof JournalEntry, true> = {
  formatVersion: true, requestId: true, pool: true, agentId: true, harness: true, agentLabel: true, cwd: true, opKey: true,
  reason: true, weight: true, permitToken: true, phase: true, pid: true, pgid: true, pidStartTime: true, claimedAt: true,
  startDeadline: true, startedAt: true, state: true, enqueuedAt: true, requestedAt: true,
  unnamed: true, job: true, overlapped: true, stopping: true, exitCode: true, untimed: true,
  lowered: true, mayLower: true, runnerTellsEnd: true,
};
/**
 * Journal entry fields this version understands; everything else is carried through (issue #51).
 * `leaseDeadline`, written up to 1.7.4, is dropped: a restart gives a fresh lease.
 */
const KNOWN_JOURNAL_KEYS = new Set([...Object.keys(JOURNAL_FIELDS), "leaseDeadline"]);
const KNOWN_PHASES = new Set<string>(["claimed", "running_tracked", "running_untracked"]);

function journalExtra(j: JournalEntry): Record<string, unknown> | undefined {
  let out: Record<string, unknown> | undefined;
  for (const [k, v] of Object.entries(j)) {
    if (KNOWN_JOURNAL_KEYS.has(k)) continue;
    (out ??= {})[k] = v;
  }
  return out;
}

/** What a held and a waiting request have in common, as stored. */
function entryOf(j: JournalEntry) {
  return {
    id: j.requestId,
    pool: j.pool,
    agentId: j.agentId,
    harness: j.harness,
    agentLabel: j.agentLabel,
    cwd: j.cwd,
    opKey: j.opKey,
    reason: j.reason,
    weight: j.weight,
    requestedAt: j.requestedAt,
    unnamed: j.unnamed,
    job: j.job,
    journalExtra: journalExtra(j),
  };
}

/** The converse of entryOf(). */
function journaled(e: Entry) {
  return {
    ...e.journalExtra,
    requestId: e.id,
    pool: e.pool,
    agentId: e.agentId,
    harness: e.harness,
    agentLabel: e.agentLabel,
    cwd: e.cwd,
    opKey: e.opKey,
    reason: e.reason,
    weight: e.weight,
    requestedAt: e.requestedAt,
    unnamed: e.unnamed,
    job: e.job,
  };
}

/** What `timeout` exits with when it stops its command. */
const TIMED_OUT = 124;
/** 128 plus the number of the signal that ended a command. */
const endedBySignal = (exitCode: number) => exitCode > 128 && exitCode <= 192;

const RECLAIMED: Record<EndCause, boolean> = { released: false, job_ended: false, start_deadline: true, lease_expired: true, admin: true };

/** Whether its processes, once found gone, are left to its runner, still to tell the exit code. */
const leftToRunner = (e: Entry): boolean => e.runnerTellsEnd === true && e.exitCode === undefined && e.goneAt === undefined;

/** What the stats count a request under. */
const operationOf = (e: Entry): string => (e.unnamed && e.reason) || e.opKey;

const ownKey = (agentId: string, opKey: string) => `${agentId}\u0000${opKey}`;
const rid = () => "req_" + randomBytes(12).toString("hex");
const tok = (p: string) => p + "_" + randomBytes(16).toString("hex");

export class Machine {
  config: MachineConfig;
  private entries = new Map<string, Entry>();
  private byKey = new Map<string, string>(); // ownKey() -> entryId (live requests only)
  private offerTokens = new Map<string, string>(); // offerToken -> entryId
  private permitTokens = new Map<string, string>(); // permitToken -> entryId (survives release for idempotency until prune)
  private queues = new Map<string, string[]>(); // pool -> FIFO of entryIds
  private lastEnqueuedAt = 0; // never goes back, unlike the system clock: restore() sorts by enqueue time
  private pastOffers = new Map<string, PastOffer>(); // by offer token, for precise errors
  private events: MachineEvent[] = [];
  private nextEventId = 1;
  private endedPermits = new EndedPermits();
  readonly learnt: LearntJobs;
  /** Called before each decision of a pool whose mode is "auto". */
  readMachine: () => MachineFigures | Unmeasured = () => ({ unmeasured: "the machine is not looked at" });
  private machineSeen: MachineFigures | Unmeasured = { unmeasured: "the machine was not looked at yet" };
  private clock: () => number;
  startedAt: number;

  constructor(clock: () => number = Date.now, config?: MachineConfig) {
    this.clock = clock;
    this.startedAt = clock();
    this.config = config ?? defaultConfig();
    this.learnt = new LearntJobs(clock);
    this.pushEvent({ type: "daemon_started", targetAgent: "*" });
  }

  now(): number {
    return this.clock();
  }

  // ------------------------------------------------------------------ events

  private pushEvent(e: Omit<MachineEvent, "id" | "ts">): MachineEvent {
    const ev: MachineEvent = { id: this.nextEventId++, ts: this.now(), ...e };
    this.events.push(ev);
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    return ev;
  }

  /** Events with id > since, newest last. */
  eventsSince(since: number, agentId?: string): MachineEvent[] {
    return this.events.filter(
      (e) => e.id > since && (!agentId || e.targetAgent === agentId || e.targetAgent === "*"),
    );
  }

  /** The answer to `events`. */
  pullEvents(p: EventsParams): EventsResult {
    const otherEpoch = p.epoch !== undefined && p.epoch !== this.startedAt;
    const since = otherEpoch ? 0 : Math.max(0, p.sinceEventId ?? 0);
    const limit = Math.min(Math.floor(p.limit ?? MAX_PULLED_EVENTS), MAX_PULLED_EVENTS);
    const matching = this.eventsSince(since, p.agentId);
    const truncated = matching.length > limit || since < this.events[0].id - 1;
    return {
      events: matching.slice(Math.max(0, matching.length - limit)),
      latestEventId: this.latestEventId(),
      epoch: this.startedAt,
      ...(truncated ? { truncated } : {}),
    };
  }

  latestEventId(): number {
    return this.nextEventId - 1;
  }

  /**
   * Newest event with id > `since` whose entry is the given request, or null.
   * Scans backwards, so the first match is the most recent one.
   */
  lastEventForRequest(requestId: string, since: number): MachineEvent | null {
    for (let i = this.events.length - 1; i >= 0; i--) {
      const ev = this.events[i];
      if (ev.id <= since) break;
      if (ev.entry?.requestId === requestId) return ev;
    }
    return null;
  }

  private emit(type: EventType, entry: Entry | null, extra?: Partial<MachineEvent>): void {
    const targetAgent = entry ? entry.agentId : "*";
    const ev: Omit<MachineEvent, "id" | "ts"> = {
      type,
      targetAgent,
      pool: entry?.pool ?? extra?.pool,
      entry: entry ? this.snapshot(entry) : undefined,
      ...extra,
    };
    if (ev.entry) delete (ev.entry as OwnerEntrySnapshot).offerToken;
    this.pushEvent(ev);
  }

  // ---------------------------------------------------------------- snapshots

  snapshot(e: Entry): EntrySnapshot {
    const s: EntrySnapshot = {
      requestId: e.id,
      pool: e.pool,
      agentId: e.agentId,
      agentLabel: e.agentLabel,
      cwd: e.cwd,
      opKey: e.opKey,
      reason: e.reason,
      weight: e.weight,
      state: e.state,
      since: e.since,
    };
    if (e.state === "queued") s.position = this.position(e) ?? undefined;
    if (e.state === "offered") s.offerExpiresAt = e.offerExpiresAt;
    if (e.state === "held") {
      s.phase = e.phase;
      s.heldFor = this.now() - e.since;
      s.lastSeen = e.lastSeen;
      if (e.phase === "claimed") s.startDeadline = e.startDeadline;
      if (e.phase === "running_untracked") s.leaseDeadline = e.leaseDeadline;
      if (e.phase === "running_tracked") {
        s.pid = e.pid;
        s.pgid = e.pgid;
        s.pidStartTime = e.pidStartTime;
      }
    }
    if (e.startedAt !== undefined) s.startedAt = e.startedAt;
    if (e.lowered) s.lowered = e.lowered;
    if (e.endCause) s.endCause = e.endCause;
    return s;
  }

  private ownerSnapshot(e: Entry): OwnerEntrySnapshot {
    const s = this.snapshot(e) as OwnerEntrySnapshot;
    if (e.state === "offered" && e.offerToken) s.offerToken = e.offerToken;
    if (e.state === "held" && e.permitToken) s.permitToken = e.permitToken;
    if (e.harness) s.harness = e.harness;
    if (e.job) s.job = e.job;
    if (e.state === "queued") {
      s.expectedStart = this.expectedStarts(e.pool).get(e.id);
      const waiting = this.waitsFor(e);
      if (waiting) s.waitsFor = waiting;
    }
    return s;
  }

  private position(e: Entry): number | null {
    const q = this.queues.get(e.pool);
    if (!q) return null;
    const idx = q.indexOf(e.id);
    return idx === -1 ? null : idx + 1;
  }

  // ------------------------------------------------------------- pool maths

  private poolNames(): string[] {
    return Object.keys(this.config.pools);
  }

  private unknownPool(name: string, advice = ""): ProtocolError {
    return new ProtocolError("invalid", `unknown pool "${name}"; the pools are: ${this.poolNames().join(", ")}${advice}`);
  }

  private capacity(pool: string): number {
    return this.config.pools[pool]?.capacity ?? 0;
  }

  /** Weight currently consuming capacity (held + offered). */
  used(pool: string): number {
    let n = 0;
    for (const e of this.entries.values()) {
      if (e.pool === pool && (e.state === "held" || e.state === "offered")) n += e.weight;
    }
    return n;
  }

  /** Whether the figures of the machine count for some pool. */
  hasAutoPool(): boolean {
    return Object.values(this.config.pools).some(({ mode }) => mode === "auto");
  }

  private lookAtMachine(): void {
    if (!this.hasAutoPool()) return;
    this.machineSeen = this.readMachine();
    for (const e of this.entries.values()) e.usedBytes = e.use?.memoryBytes;
  }

  /** Offers what fits now, in each pool: a pool whose mode is "auto" counts the jobs of the others, and the machine changes by itself. */
  admitAll(): void {
    this.lookAtMachine();
    for (const pool of this.poolNames()) this.admit(pool);
  }

  /** What a pool whose mode is "auto" goes by; undefined for a fixed capacity. */
  private measuresOf(pool: string): MachineFigures | Unmeasured | undefined {
    if (this.config.pools[pool]?.mode !== "auto") return undefined;
    return this.config.sampleFootprint ? this.machineSeen : { unmeasured: "the footprints of the jobs are off" };
  }

  /** The figures of the machine, when they decide what the pool grants. */
  private figuresFor(pool: string): MachineFigures | undefined {
    const measures = this.measuresOf(pool);
    return !measures || "unmeasured" in measures || this.capacity(pool) === 0 ? undefined : measures;
  }

  private needOf(pool: string, e: Pick<Entry, "job" | "usedBytes"> & { pool: string }): Need {
    return { expected: expectedOf(e.job && this.learnt.forecast(e.job)), usedBytes: e.usedBytes ?? 0, ...(e.pool !== pool && { elsewhere: true }) };
  }

  private inUse(): Entry[] {
    return [...this.entries.values()].filter((e) => e.state === "held" || e.state === "offered");
  }

  /** What keeps the first request of the queue from being granted. */
  private obstacle(pool: string, next: Pick<Entry, "job" | "weight">): "capacity" | Obstacle | MachineFigures | undefined {
    const figures = this.figuresFor(pool);
    if (!figures) return this.used(pool) + next.weight > this.capacity(pool) ? "capacity" : undefined;
    const inUse = this.inUse().map((e) => this.needOf(pool, e));
    const obstacle = new Budget(figures, inUse).obstacle(inUse, this.needOf(pool, { pool, job: next.job }));
    if (obstacle === "alone" || obstacle === "beside_unknown") return obstacle;
    return (figures.short.length || figures.cpuUnknown) && inUse.some(({ elsewhere }) => !elsewhere) ? figures : obstacle;
  }

  /** What keeps `job` from the turn that `e` was given for another one. A shortage of the machine does not. */
  private misfit(e: Entry, job: JobIdentity): Obstacle | undefined {
    this.lookAtMachine();
    const figures = this.figuresFor(e.pool);
    const idOf = (one: JobIdentity) => this.learnt.idOf(one) ?? one.job.id;
    if (!figures || (e.job && idOf(e.job) === idOf(job))) return undefined;
    const others = this.inUse().filter((other) => other !== e).map((other) => this.needOf(e.pool, other));
    const next = this.needOf(e.pool, { pool: e.pool, job });
    const budget = new Budget(figures, others);
    return budget.needsNoMore(next, this.needOf(e.pool, e)) ? undefined : budget.obstacle(others, next);
  }

  private waitsFor(e: Entry): WaitsFor | undefined {
    const measures = this.measuresOf(e.pool);
    if (!measures || this.capacity(e.pool) === 0) return undefined;
    const obstacle = this.position(e) === 1 ? this.obstacle(e.pool, e) : "turn";
    if (obstacle === "capacity") return "unmeasured" in measures ? waitsFor(measures, e.job !== undefined) : undefined;
    return obstacle && waitsFor(obstacle, e.job !== undefined);
  }

  private liveEntryByOpKey(agentId: string, opKey: string): Entry | undefined {
    const id = this.byKey.get(ownKey(agentId, opKey));
    if (!id) return undefined;
    return this.entries.get(id);
  }

  /**
   * Fill the pool from the FIFO queue. Strict FIFO: the head of the queue is
   * admitted only if it fits; otherwise we stop (no bypassing heavier
   * requests by lighter ones behind them).
   */
  private admit(pool: string): void {
    const q = this.queues.get(pool);
    if (!q) return;
    while (q.length > 0) {
      const headId = q[0];
      const e = this.entries.get(headId);
      if (!e || e.state !== "queued") {
        q.shift();
        continue;
      }
      if (this.obstacle(pool, e)) return; // FIFO head blocks
      q.shift();
      this.offer(e);
    }
  }

  private offer(e: Entry): void {
    e.state = "offered";
    e.since = this.now();
    e.offerToken = tok("off");
    e.offerExpiresAt = this.now() + this.config.offerTimeoutMs;
    this.offerTokens.set(e.offerToken, e.id);
    this.emit("offered", e);
  }

  private enqueue(e: Entry): void {
    this.lastEnqueuedAt = Math.max(this.now(), this.lastEnqueuedAt);
    e.enqueuedAt = this.lastEnqueuedAt;
    if (!this.queues.has(e.pool)) this.queues.set(e.pool, []);
    this.queues.get(e.pool)!.push(e.id);
  }

  /** Remove an entry from its pool queue if present. */
  private dequeue(e: Entry): void {
    const q = this.queues.get(e.pool);
    if (!q) return;
    const i = q.indexOf(e.id);
    if (i !== -1) q.splice(i, 1);
  }

  /** Remove op-key association and invalidate live tokens (terminal-ish). */
  private retire(e: Entry): void {
    this.byKey.delete(ownKey(e.agentId, e.opKey));
    if (e.offerToken) this.offerTokens.delete(e.offerToken);
    // permitToken mapping is intentionally KEPT so that a duplicate/retried
    // release() is answered idempotently; pruned later by tick().
  }

  // ----------------------------------------------------------------- acquire

  private newPermit(e: Entry): void {
    e.state = "held";
    e.since = this.now();
    e.phase = "claimed";
    e.permitToken = tok("prm");
    e.startDeadline = this.now() + this.config.startTimeoutMs;
    this.permitTokens.set(e.permitToken, e.id);
  }

  acquire(p: AcquireParams): FoundRequest {
    const pool = p.pool ?? "heavy";
    if (!Object.hasOwn(this.config.pools, pool)) throw this.unknownPool(pool);
    if (!p.agentId) throw new ProtocolError("invalid", "agentId is required");
    if (!p.opKey) throw new ProtocolError("invalid", "opKey is required");
    if (!p.reason) throw new ProtocolError("invalid", "reason is required");
    const weight = p.weight ?? 1;
    if (!Number.isInteger(weight) || weight < 1) throw new ProtocolError("invalid", "weight must be a positive integer");
    // Holder-label prefix (sandbox tagging): composed here so every adapter
    // gets identical behavior; falls back to agentId when no label is given.
    const { opKey, reason, cwd, job, ...bounded } = boundedRequestText(p);
    let agentLabel = bounded.agentLabel;
    if (p.labelPrefix !== undefined) {
      if (!p.labelPrefix.trim()) throw new ProtocolError("invalid", "labelPrefix must be a non-empty string");
      const prefix = boundedText(p.labelPrefix.trim(), MAX_LABEL).trim();
      if (prefix) agentLabel = `${prefix}:${agentLabel ?? boundedText(p.agentId, MAX_LABEL)}`;
    }

    // Idempotency: a live request for the same (agent, op) returns its state
    // (including its offer/permit token for the owner).
    const existing = this.liveEntryByOpKey(p.agentId, opKey);
    if (existing) {
      if (existing.pool !== pool) {
        throw new ProtocolError(
          "invalid",
          `op key "${opKey}" already has request ${existing.id} in pool "${existing.pool}"; name that pool to get it, or use another op key for pool "${pool}"`,
        );
      }
      if (job && existing.startedAt === undefined) {
        const turn = existing.state === "held" ? "permit" : existing.state === "offered" ? "offer" : undefined;
        const misfit = turn && this.misfit(existing, job);
        if (misfit) throw new ProtocolError("wrong_state", `request ${existing.id}: ${turnNotFor(misfit, turn)}`);
        existing.job = job;
        this.admitAll();
      }
      return this.acquireResult(existing.id);
    }

    checkWeight(pool, weight, this.capacity(pool));
    this.lookAtMachine();

    if (!this.queues.get(pool)?.length && !this.obstacle(pool, { weight, job })) {
      // Immediate grant: there is room. A permit token is issued directly;
      // the start deadline still applies (execution must begin, then track).
      const e: Entry = {
        id: rid(),
        pool,
        agentId: p.agentId,
        harness: p.harness,
        agentLabel,
        cwd,
        opKey,
        reason,
        weight,
        unnamed: p.unnamed,
        job,
        requestedAt: this.now(),
        state: "held",
        since: this.now(),
        startedAt: undefined,
      };
      this.entries.set(e.id, e);
      this.newPermit(e);
      this.byKey.set(ownKey(e.agentId, e.opKey), e.id);
      this.emit("granted", e);
      return { state: "granted", entry: this.ownerSnapshot(e), created: true };
    }

    if (p.subscribeIfBusy === false) {
      return { state: "denied", entry: null };
    }

    const e: Entry = {
      id: rid(),
      pool,
      agentId: p.agentId,
      harness: p.harness,
      agentLabel,
      cwd,
      opKey,
      reason,
      weight,
      unnamed: p.unnamed,
      job,
      requestedAt: this.now(),
      state: "queued",
      since: this.now(),
    };
    this.entries.set(e.id, e);
    this.byKey.set(ownKey(e.agentId, e.opKey), e.id);
    this.enqueue(e);
    this.emit("queued", e);
    return { state: "queued", entry: this.ownerSnapshot(e), created: true };
  }

  /** What an `acquire` that finds this live request answers. */
  acquireResult(requestId: string): FoundRequest {
    const e = this.entryById(requestId);
    if (e.state === "cancelled" || e.state === "released") {
      throw new ProtocolError("wrong_state", `request ${requestId} was ${e.state} meanwhile`);
    }
    return { state: e.state === "held" ? "granted" : e.state, entry: this.ownerSnapshot(e) };
  }

  // ------------------------------------------------------------------- claim

  claim(offerToken: string, caller: Partial<Caller> = {}): ClaimResult {
    const id = this.offerTokens.get(offerToken);
    if (!id) throw this.notAnOffer(offerToken);
    const e = this.entries.get(id)!;
    this.checkOwner(e, caller);
    if (e.state !== "offered") throw new ProtocolError("wrong_state", `request is ${e.state}, not offered`);
    if (this.now() >= e.offerExpiresAt!) {
      // Deterministic even if the expiry timer has not fired yet.
      this.pauseOffer(e, "expired");
      throw this.notAnOffer(offerToken);
    }
    e.offerToken = undefined;
    this.offerTokens.delete(offerToken);
    this.newPermit(e);
    this.emit("claimed", e);
    return { state: "granted", entry: this.ownerSnapshot(e) };
  }

  /** Why a token no longer stands for an offer, and what became of its request. */
  private notAnOffer(offerToken: string): ProtocolError {
    const past = this.pastOffers.get(offerToken);
    if (!past) return new ProtocolError("stale_token", "unknown offer token (it may have expired, been claimed, or the daemon restarted)");
    const state = this.entries.get(past.requestId)?.state;
    if (past.how === "cancelled" || state === "cancelled") {
      return new ProtocolError("wrong_state", "the request was cancelled; acquire again if the work is still needed", { cause: "cancelled" });
    }
    const ended = past.how === "declined" ? "the offer was declined" : "claim window elapsed";
    const now = state === "paused" ? "is now paused — rejoin when ready" : state === undefined ? "has ended" : `is now ${state}`;
    return new ProtocolError("offer_expired", `${ended}; the request ${now}`, { cause: past.how });
  }

  private owns({ agentId, harness }: Caller, e: Entry): boolean {
    return e.agentId === agentId || (harness !== undefined && (e.harness === harness || e.agentId === harness));
  }

  private checkOwner(e: Entry, { agentId, harness }: Partial<Caller>): void {
    if (agentId === undefined || this.owns({ agentId, harness }, e)) return;
    throw new ProtocolError("denied", `request ${e.id} belongs to another agent, not to "${agentId}"; if it is yours, give the agent id it was acquired with`);
  }

  /** Daemon-side claim by request id (used for bounded waits). */
  claimByRequestId(requestId: string): { entry: OwnerEntrySnapshot } {
    const e = this.entryById(requestId);
    if (e.state !== "offered") throw new ProtocolError("wrong_state", `request is ${e.state}, not offered`);
    return this.claim(e.offerToken!);
  }

  /** Undo the claim of a permit nothing started under: its request keeps its turn, with a new offer. */
  offerAgain(permitToken: string): void {
    const e = this.heldByPermit(permitToken);
    if (e?.phase !== "claimed") throw new ProtocolError("wrong_state", "only a claimed permit can be offered again");
    this.permitTokens.delete(permitToken);
    e.permitToken = undefined;
    e.phase = undefined;
    e.startDeadline = undefined;
    this.offer(e);
  }

  // -------------------------------------------------------------- start / run

  /** Whether the token is held and startJob() would accept it. Changes nothing. */
  permitInfo(permitToken: string): PermitInfoResult {
    const e = this.heldByPermit(permitToken);
    if (!e) return { held: false, startable: false };
    return { held: true, startable: e.phase === "claimed", requestId: e.id, phase: e.phase };
  }

  /** See StartedResult.warning. Asked before startJob(), which replaces the job of the permit. */
  startWarning(permitToken: string, job: JobIdentity | undefined): string | undefined {
    const e = this.heldByPermit(permitToken);
    const misfit = job && e?.phase === "claimed" ? this.misfit(e, boundedJob(job)) : undefined;
    return misfit && startedBesideOthers(misfit);
  }

  /**
   * Associate a claimed permit with a real process. Atomic with respect to
   * reclamation: succeeds only if the permit is held and still in a startable
   * phase; afterwards the permit is protected by process tracking instead of
   * the start deadline. Callers that spawn the job first must kill it if this
   * call fails (see `load-lock run` / run_with_permit helpers).
   */
  startJob(permitToken: string, pid: number, pgid?: number, pidStartTime?: string, job?: JobIdentity, mayLower?: boolean, runnerTellsEnd?: boolean): OwnerEntrySnapshot {
    const e = this.heldByPermit(permitToken);
    if (!e) throw new ProtocolError("stale_token", UNKNOWN_PERMIT);
    if (e.phase !== "claimed") {
      throw new ProtocolError("wrong_state", `permit is ${e.phase ?? e.state}; cannot start`);
    }
    if (!Number.isInteger(pid) || pid <= 0) throw new ProtocolError("invalid", "pid must be a positive integer");
    e.phase = "running_tracked";
    e.startDeadline = undefined;
    e.pid = pid;
    e.pgid = pgid;
    e.pidStartTime = pidStartTime;
    e.mayLower = mayLower || undefined;
    e.runnerTellsEnd = runnerTellsEnd || undefined;
    if (job) e.job = boundedJob(job);
    e.startedAt = this.now();
    this.noteOverlap();
    this.emit("started", e, { detail: `tracked pid ${pid}` });
    return this.ownerSnapshot(e);
  }

  /**
   * Explicit "I started the work, but I cannot associate a process".
   * The untracked lease applies: renewed by automatic adapter heartbeats,
   * reclaimed when the owning agent is gone. Documented weaker guarantee.
   */
  markStarted(permitToken: string): OwnerEntrySnapshot {
    const e = this.heldByPermit(permitToken);
    if (!e) throw new ProtocolError("stale_token", UNKNOWN_PERMIT);
    if (e.phase !== "claimed") throw new ProtocolError("wrong_state", `permit is ${e.phase ?? e.state}; cannot start`);
    e.phase = "running_untracked";
    e.startDeadline = undefined;
    e.startedAt = this.now();
    e.lastSeen = this.now();
    e.leaseDeadline = this.now() + this.config.untrackedLeaseMs;
    this.noteOverlap();
    this.emit("started", e, { detail: "untracked (lease applies)" });
    return this.ownerSnapshot(e);
  }

  private noteOverlap(): void {
    const running = [...this.entries.values()].filter((e) => e.state === "held" && e.startedAt !== undefined);
    if (running.length > 1) for (const e of running) e.overlapped = true;
  }

  /** See JobStoppingParams. */
  jobStopping(permitToken: string): void {
    const e = this.heldByPermit(permitToken);
    if (e) e.stopping = true;
  }

  /** The clock went on without the jobs that run, or back. */
  clockJumped(): void {
    for (const e of this.entries.values()) if (e.state === "held" && e.startedAt !== undefined) e.untimed = true;
  }

  /** The job was lowered, or given back what it had. */
  recordLowered(requestId: string, lowered: Lowered): void {
    const e = this.entries.get(requestId);
    if (e?.state !== "held") return;
    e.lowered = lowered;
    if (lowered.until === undefined) this.emit("lowered", e, { detail: "the machine is short of CPU" });
    else this.emit("priority_restored", e, { detail: "it no longer gives way to the rest of the machine" });
  }

  /** See CommandExitedParams. */
  commandExited(permitToken: string, exitCode: number): void {
    const e = this.heldByPermit(permitToken);
    if (e) e.exitCode = exitCode;
  }

  /** Adapter heartbeat: extends untracked leases and records agent liveness. */
  heartbeat(agentId: string, harness?: string): void {
    const now = this.now();
    for (const e of this.entries.values()) {
      if (!this.owns({ agentId, harness }, e)) continue;
      if (e.state === "held") {
        e.lastSeen = now;
        if (e.phase === "running_untracked") e.leaseDeadline = now + this.config.untrackedLeaseMs;
      }
    }
  }

  // ------------------------------------------------------------------ release

  /** Idempotent release: a second release returns the terminal state. */
  release(permitToken: string, { outcome = "", reason = "", unused = false, exitCode }: Omit<ReleaseParams, "permitToken"> = {}): ReleaseResult {
    const id = this.permitTokens.get(permitToken);
    if (!id) throw new ProtocolError("stale_token", UNKNOWN_PERMIT);
    const e = this.entries.get(id)!;
    if (e.state === "released") {
      return { entry: this.snapshot(e), releasedNow: false }; // idempotent
    }
    if (e.state !== "held") throw new ProtocolError("wrong_state", `request is ${e.state}, not held`);
    this.finish(e, "released", "released", {
      outcome: boundedText(outcome.trim(), MAX_OUTCOME).trim() || undefined,
      detail: boundedText(reason.trim(), MAX_REASON).trim() || undefined,
    }, { unused, exitCode, succeeded: exitCode === undefined ? outcome.trim() !== "failure" : exitCode === 0 });
    return { entry: this.snapshot(e), releasedNow: true };
  }

  /**
   * Daemon-internal release with positive evidence of job death (tracked).
   * Never expires a permit whose process is merely unknown — callers must
   * only invoke this with confirmed death of pid/pgid.
   * A first call leaves the release to the runner of the job when it is still
   * to tell the exit code.
   */
  autoRelease(entryId: string, cause: string): void {
    const e = this.entries.get(entryId);
    if (!e || e.state !== "held") return;
    const leave = leftToRunner(e);
    e.goneAt ??= this.now();
    if (leave) return;
    this.finish(e, "auto_released", "job_ended", { detail: cause }, { exitCode: e.exitCode, succeeded: e.exitCode === 0 });
  }

  private finish(e: Entry, eventType: EventType, cause: EndCause, says: Pick<MachineEvent, "outcome" | "detail">, { unused = false, exitCode, succeeded = false }: Pick<ReleaseParams, "unused" | "exitCode"> & { succeeded?: boolean } = {}): void {
    if (!unused) {
      const measure = e.footprint && this.measureOf(e, e.footprint, cause === "released", exitCode);
      this.endedPermits.add({
        operation: operationOf(e),
        agentId: e.agentId,
        waitMs: e.requestedAt === undefined ? undefined : Math.max(0, e.since - e.requestedAt),
        heldMs: Math.max(0, this.now() - e.since),
        reclaimed: RECLAIMED[cause],
        footprint: measure,
      });
      if (e.job && e.startedAt !== undefined) this.learnt.add(e.job, { ...this.runOf(e, cause, measure, exitCode), succeeded });
    }
    e.state = "released";
    e.endCause = cause;
    e.since = this.now();
    this.retire(e);
    this.emit(eventType, e, says);
    this.admitAll();
  }

  private jobMs(e: Entry): number {
    return Math.max(0, (e.goneAt ?? this.now()) - (e.startedAt ?? e.since));
  }

  private measureOf(e: Entry, footprint: Footprint, seenAtOnce: boolean, exitCode?: number): JobMeasure {
    const durationMs = this.jobMs(e);
    // Only the end of a command that load-lock ran comes at once: another is seen by the next sweep, or told by its agent.
    const cpuMs = Math.round(footprint.cores * (seenAtOnce && exitCode !== undefined && !e.untimed ? durationMs : footprint.sampledMs));
    return { ...footprint, durationMs, cpuMs, exitCode, alone: !e.overlapped };
  }

  private runOf(e: Entry, cause: EndCause, measure?: JobMeasure, exitCode?: number): Omit<EndedRun, "succeeded"> {
    const durationMs = this.jobMs(e);
    const stopped = e.stopping || (exitCode !== undefined && (exitCode === TIMED_OUT || endedBySignal(exitCode)));
    const partial = measure && !e.untimed && measure.sampledMs < durationMs / 2;
    return {
      durationMs,
      exitCode,
      alone: !e.overlapped,
      ...(e.untimed ? { untimed: true as const } : e.lowered && { untimed: true as const, slowed: true as const }),
      ...(measure && { memoryBytes: measure.memoryBytes, memory: measure.memory, ...(partial ? { partial } : { cores: measure.cores }) }),
      ...(RECLAIMED[cause] ? { notLearnt: "reclaimed" } : stopped ? { notLearnt: "stopped" } : {}),
    };
  }

  // ------------------------------------------------------------------ expiry

  /** End an offer without a claim: capacity passes on, and the request pauses. */
  private pauseOffer(e: Entry, how: "expired" | "declined"): void {
    e.state = "paused";
    e.since = this.now();
    this.endOffer(e, how);
    this.emit(how === "expired" ? "offer_expired" : "declined", e);
    this.emit("paused", e);
    this.admitAll();
  }

  /** Nearest future deadline of any kind, or null. The daemon arms timers with this. */
  nextExpiry(): number | null {
    let best: number | null = null;
    const consider = (t: number | undefined) => {
      if (t !== undefined && (best === null || t < best)) best = t;
    };
    for (const e of this.entries.values()) {
      if (e.state === "offered") consider(e.offerExpiresAt);
      if (e.state === "held") {
        if (e.phase === "claimed") consider(e.startDeadline);
        if (e.phase === "running_untracked") consider(e.leaseDeadline);
      }
    }
    return best;
  }

  /** Called by the daemon at each tick: expire offers, reclaim stale permits, cancel requests left paused, prune. */
  tick(now: number): void {
    for (const e of [...this.entries.values()]) {
      if (e.state === "offered" && e.offerExpiresAt !== undefined && now >= e.offerExpiresAt) {
        this.pauseOffer(e, "expired");
      } else if (e.state === "held" && e.phase === "claimed" && e.startDeadline !== undefined && now >= e.startDeadline) {
        this.finish(e, "reclaimed", "start_deadline", { detail: "start deadline exceeded: permit was claimed but execution never started" });
      } else if (
        e.state === "held" &&
        e.phase === "running_untracked" &&
        e.leaseDeadline !== undefined &&
        now >= e.leaseDeadline
      ) {
        this.finish(e, "reclaimed", "lease_expired", { detail: "untracked lease expired: no heartbeat from the owning agent" });
      } else if (e.state === "paused" && now - e.since >= PAUSED_FOR_MS) {
        this.giveUp(e, `paused for ${PAUSED_FOR_MS / 60_000} min without rejoining`);
      }
    }
    this.prune(now);
  }

  /** Drop terminal entries (and their idempotency token mappings) after 1h. */
  private prune(now: number): void {
    for (const e of [...this.entries.values()]) {
      if ((e.state === "released" || e.state === "cancelled") && now - e.since > PRUNE_AFTER_MS) {
        if (e.permitToken) this.permitTokens.delete(e.permitToken);
        if (e.offerToken) this.offerTokens.delete(e.offerToken);
        this.entries.delete(e.id);
      }
    }
    if (this.pastOffers.size > 500) {
      for (const [token, { at }] of [...this.pastOffers]) {
        if (now - at > 10 * 60_000) this.pastOffers.delete(token);
      }
    }
  }

  private endOffer(e: Entry, how: PastOffer["how"]): void {
    if (!e.offerToken) return;
    this.offerTokens.delete(e.offerToken);
    this.pastOffers.set(e.offerToken, { requestId: e.id, how, at: this.now() });
    e.offerToken = undefined;
    e.offerExpiresAt = undefined;
  }

  // ------------------------------------------------------------ decline/rejoin

  decline(offerToken: string): void {
    const id = this.offerTokens.get(offerToken);
    if (!id) throw this.notAnOffer(offerToken);
    const e = this.entries.get(id)!;
    if (e.state !== "offered") throw new ProtocolError("wrong_state", `request is ${e.state}, not offered`);
    this.pauseOffer(e, "declined");
  }

  rejoin(p: RejoinParams): OwnerEntrySnapshot {
    const e = this.entryById(p.requestId);
    this.checkOwner(e, p);
    if (e.state !== "paused") throw new ProtocolError("wrong_state", `request is ${e.state}; only paused requests can rejoin`);
    checkWeight(e.pool, e.weight, this.capacity(e.pool), "raise the capacity, or cancel this request and acquire again with");
    e.state = "queued";
    e.since = this.now();
    this.enqueue(e);
    this.emit("rejoined", e);
    this.emit("queued", e);
    this.admitAll();
    return this.ownerSnapshot(e);
  }

  // ------------------------------------------------------------------ cancel

  /** The request a `cancel` names, refused unless it is the caller's. */
  requestToCancel(p: CancelParams): Entry {
    const e = this.entryById(p.requestId);
    if (!p.admin) this.checkOwner(e, p);
    return e;
  }

  cancel(p: CancelParams): CancelResult {
    const e = this.requestToCancel(p);
    if (e.state === "held") {
      if (p.admin) {
        this.adminRelease(e.id);
        return { entry: this.snapshot(e) };
      }
      throw new ProtocolError("wrong_state", "request holds a permit; release it instead of cancelling (or force-release it: load-lock recover force-release)");
    }
    if (e.state === "released" || e.state === "cancelled") {
      return { entry: this.snapshot(e) }; // idempotent
    }
    this.giveUp(e);
    return { entry: this.snapshot(e) };
  }

  private giveUp(e: Entry, detail?: string): void {
    e.state = "cancelled";
    e.since = this.now();
    this.endOffer(e, "cancelled");
    this.dequeue(e);
    this.retire(e);
    this.emit("cancelled", e, detail ? { detail } : undefined);
    this.admitAll();
  }

  // ------------------------------------------------------------------ pending

  pending(agentId: string, harness?: string): {
    offers: OwnerEntrySnapshot[];
    queue: OwnerEntrySnapshot[];
    paused: OwnerEntrySnapshot[];
    held: OwnerEntrySnapshot[];
  } {
    const offers: OwnerEntrySnapshot[] = [];
    const queue: OwnerEntrySnapshot[] = [];
    const paused: OwnerEntrySnapshot[] = [];
    const held: OwnerEntrySnapshot[] = [];
    for (const e of this.entries.values()) {
      if (!this.owns({ agentId, harness }, e)) continue;
      if (e.state === "offered") offers.push(this.ownerSnapshot(e));
      else if (e.state === "queued") queue.push(this.ownerSnapshot(e));
      else if (e.state === "paused") paused.push(this.ownerSnapshot(e));
      else if (e.state === "held") held.push(this.ownerSnapshot(e));
    }
    offers.sort((a, b) => a.since - b.since);
    return { offers, queue, paused, held };
  }

  /** All outstanding offers (owner-scoped snapshots) — for cwd-matched wakeup. */
  allOffers(): OwnerEntrySnapshot[] {
    const out: OwnerEntrySnapshot[] = [];
    for (const e of this.entries.values()) if (e.state === "offered") out.push(this.ownerSnapshot(e));
    return out.sort((a, b) => a.since - b.since);
  }

  // ------------------------------------------------------------------- status

  /** `jobs`: see StatusParams. */
  status(pool?: string, jobs = false): StatusResult {
    const pools: PoolStatus[] = [];
    for (const name of pool ? [pool] : this.poolNames()) {
      if (!Object.hasOwn(this.config.pools, name)) throw this.unknownPool(name);
      const holders: EntrySnapshot[] = [];
      const offers: EntrySnapshot[] = [];
      const starts = this.expectedStarts(name);
      const measures = this.measuresOf(name);
      const queue = (this.queues.get(name) ?? []).map((id): EntrySnapshot => {
        const e = this.entries.get(id)!;
        const auto = measures && { waitsFor: this.waitsFor(e), ...(jobs && { forecast: e.job && this.learnt.forecast(e.job) }) };
        return { ...this.snapshot(e), expectedStart: starts.get(id), ...auto };
      });
      const paused: EntrySnapshot[] = [];
      for (const e of this.entries.values()) {
        if (e.pool !== name) continue;
        if (e.state === "held") holders.push({ ...this.snapshot(e), ...(jobs && { running: this.runningJob(e) }) });
        else if (e.state === "offered") offers.push(this.snapshot(e));
        else if (e.state === "paused") paused.push(this.snapshot(e));
      }
      holders.sort((a, b) => a.since - b.since);
      offers.sort((a, b) => a.since - b.since);
      paused.sort((a, b) => a.since - b.since);
      const auto = measures && { mode: "auto" as const, ...("unmeasured" in measures ? measures : jobs && { budget: this.poolBudget(name) }) };
      pools.push({ pool: name, capacity: this.capacity(name), used: this.used(name), ...auto, holders, offers, queue, paused });
    }
    return {
      daemon: { pid: process.pid, startedAt: this.startedAt, protocolVersion: DAEMON_PROTOCOL_VERSION },
      config: {
        version: this.config.version,
        pools: this.config.pools,
        offerTimeoutMs: this.config.offerTimeoutMs,
        maxWaitMs: this.config.maxWaitMs,
        maxTurnWaitMs: this.config.maxTurnWaitMs,
        startTimeoutMs: this.config.startTimeoutMs,
        untrackedLeaseMs: this.config.untrackedLeaseMs,
      },
      pools,
      events: { latestEventId: this.latestEventId() },
    };
  }

  private poolBudget(pool: string): PoolBudget | undefined {
    const figures = this.figuresFor(pool);
    if (!figures) return undefined;
    const needs = this.inUse().filter((e) => e.pool === pool).map((e) => this.needOf(pool, e));
    return { ...new Budget(figures, needs).setAside(needs), machineMemoryBytes: figures.memoryBytes, machineCores: figures.cores };
  }

  private runningJob({ pool, job, startedAt, use, footprint }: Entry): RunningJob | undefined {
    if (!job || startedAt === undefined) return undefined;
    const forecast = this.learnt.forecast(job);
    const expected = this.config.pools[pool]?.mode === "auto" && forecast?.memory === footprint?.memory ? expectedOf(forecast) : undefined;
    return {
      id: this.learnt.idOf(job),
      name: job.job.name,
      project: job.project.name,
      directory: job.directory,
      forecast,
      uses: use && footprint && { ...use, highestMemoryBytes: footprint.memoryBytes, memory: footprint.memory },
      ...(footprint && expected && footprint.memoryBytes > expected.memoryBytes && { aboveForecast: true }),
    };
  }

  // ------------------------------------------------------------------- stats

  stats(): StatsResult {
    return { since: this.startedAt, ...this.endedPermits.report() };
  }

  /** The latest measure of a job. Only a pool whose mode is "auto" grants by it. */
  recordFootprint(requestId: string, footprint: Footprint, use?: JobUse): void {
    const e = this.entries.get(requestId);
    if (e?.state !== "held" || !this.config.sampleFootprint) return;
    e.footprint = footprint;
    e.use = use;
  }

  /**
   * How long the permit is usually held: by the forecast of its job, else as those of the operation were, else by the
   * forecast of the family of its job. That of its project says too little.
   */
  private usualHold(e: Entry): UsualHold | undefined {
    const forecast = e.job && this.learnt.forecast(e.job);
    const ofOperation = this.endedPermits.usualHoldMs(operationOf(e));
    if (forecast?.durationMs === undefined || forecast.from === "project" || (forecast.from === "family" && ofOperation !== undefined)) {
      return ofOperation === undefined ? undefined : { ms: ofOperation, confidence: "low" };
    }
    return { ms: forecast.durationMs + (e.startedAt === undefined ? 0 : Math.max(0, e.startedAt - e.since)), confidence: forecast.confidence };
  }

  /** By request id, when each queued request of the pool should start; those of which nothing is known are left out. */
  private expectedStarts(pool: string): Map<string, ExpectedStart> {
    const now = this.now();
    const ids = this.queues.get(pool) ?? [];
    if (!ids.length) return new Map();
    const inUse = this.inUse();
    const queued = ids.map((id) => this.entries.get(id)!);
    const works = <Cost>(entries: Entry[], costOf: (e: Entry) => Cost) =>
      entries.map((e): Work<Cost> => {
        const usual = this.usualHold(e);
        const leftMs = usual && usual.ms - (e.state === "held" ? Math.max(0, now - e.since) : 0);
        const overdue = e.state !== "queued" && leftMs !== undefined && leftMs <= 0;
        return { cost: costOf(e), confidence: usual?.confidence, ...(overdue ? { overdue } : { leftMs }) };
      });
    const byId = (starts: (Start | undefined)[], more?: Pick<ExpectedStart, "atLeast">) =>
      new Map(starts.flatMap((start, i) => (start ? [[ids[i], { at: now + start.inMs, ...start.known, ...more }]] : [])));

    const figures = this.figuresFor(pool);
    if (!figures) {
      const weightOf = (e: Entry) => e.weight;
      return byId(expectedStarts(withinCapacity(this.capacity(pool)), works(inUse.filter((e) => e.pool === pool), weightOf), works(queued, weightOf)));
    }
    const needOf = (e: Entry) => this.needOf(pool, e);
    const budget = new Budget(figures, inUse.map(needOf));
    const rule = { ever: () => true, fits: (running: Need[], next: Need) => !budget.obstacle(running, next) };
    // A machine short of something may hold the request longer.
    return byId(expectedStarts(rule, works(inUse, needOf), works(queued, needOf)), { atLeast: true });
  }

  /** Undefined when nothing tells it for the holders of the pool. A holder past its usual time may never end: it comes last. */
  holderAhead(pool: string): HolderAhead | undefined {
    let first: HolderAhead | undefined;
    const sooner = (a: HolderAhead, b: HolderAhead) => {
      const [left, other] = [a, b].map((h) => h.usualHoldMs - h.heldForMs);
      return left < 0 === other < 0 ? Math.abs(left) < Math.abs(other) : left >= 0;
    };
    for (const e of this.entries.values()) {
      if (e.pool !== pool || e.state !== "held") continue;
      const usualHoldMs = this.usualHold(e)?.ms;
      if (usualHoldMs === undefined) continue;
      const holder = { usualHoldMs, heldForMs: Math.max(0, this.now() - e.since) };
      if (!first || sooner(holder, first)) first = holder;
    }
    return first;
  }

  /** Held permits — input for daemon liveness sweeps and CLI recovery. */
  heldEntries(): (EntrySnapshot & { pgid?: number })[] {
    const out: (EntrySnapshot & { pgid?: number })[] = [];
    for (const e of this.entries.values()) if (e.state === "held") out.push(this.snapshot(e) as EntrySnapshot & { pgid?: number });
    return out;
  }

  /** The running jobs whose processes are known, from the first started to the last. */
  trackedJobs(): FollowedJob[] {
    const entries = [...this.entries.values()];
    const harnesses = entries.flatMap(({ harness }) => /^proc:(\d+):/.exec(harness ?? "")?.[1] ?? []).map(Number);
    return entries
      .filter((e) => e.state === "held" && e.phase === "running_tracked")
      .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
      .flatMap(({ id, pid, pgid, permitToken, mayLower, lowered }) =>
        pid === undefined ? [] : [{ requestId: id, pid, pgid, mark: permitToken && jobMark(permitToken), agentPids: harnesses, mayLower, lowered }],
      );
  }

  entryByPermit(permitToken: string): Entry | undefined {
    const id = this.permitTokens.get(permitToken);
    return id ? this.entries.get(id) : undefined;
  }

  private heldByPermit(permitToken: string): Entry | undefined {
    const e = this.entryByPermit(permitToken);
    if (e && e.state === "held") return e;
    return undefined;
  }

  /** Throws `not_found` when there is none. */
  entryById(requestId: string): Entry {
    const e = this.entries.get(requestId);
    if (!e) throw new ProtocolError("not_found", "unknown request id");
    return e;
  }

  ownerSnapshotById(requestId: string): OwnerEntrySnapshot | undefined {
    const e = this.entries.get(requestId);
    return e ? this.ownerSnapshot(e) : undefined;
  }

  offerTokenOf(requestId: string): string | undefined {
    const e = this.entries.get(requestId);
    return e?.offerToken;
  }

  /** Admin (CLI recovery) force-release of a held permit — reclaims capacity. */
  adminRelease(requestId: string): void {
    const e = this.entryById(requestId);
    if (e.state !== "held") throw new ProtocolError("wrong_state", `request is ${e.state}; only held permits can be force-released`);
    this.finish(e, "reclaimed", "admin", { detail: "admin force-release" });
  }

  // ------------------------------------------------------------- diagnostics

  /**
   * Recovery diagnostics for held permits. `liveness(pid, pgid, pidStartTime)`
   * is supplied by the daemon (reads /proc). Returns holder + job info and
   * which automatic cleanup applies. Long holds are flagged, never revoked
   * here.
   */
  diagnose(liveness: (e: { pid?: number; pgid?: number; pidStartTime?: string }) => boolean | null): HolderDiag[] {
    const now = this.now();
    const out: HolderDiag[] = [];
    for (const e of this.entries.values()) {
      if (e.state !== "held") continue;
      const snap = this.snapshot(e);
      const tracked = e.phase === "running_tracked";
      let processAlive: boolean | null = null;
      let note: string;
      if (e.phase === "claimed") {
        note = `claimed ${Math.round((now - e.since) / 1000)}s ago; execution must start within ${Math.round((e.startDeadline! - now) / 1000)}s or the permit is reclaimed`;
      } else if (tracked) {
        processAlive = liveness(e);
        note =
          processAlive === true
            ? `tracked process (pid ${e.pid}${e.pgid ? `, pgid ${e.pgid}` : ""}) is running; released automatically when it exits; never revoked on duration alone`
            : processAlive === false
              ? `tracked process appears dead; daemon will release on ${leftToRunner(e) ? "the sweep after next, unless its runner does before" : "next sweep"}`
              : `tracked liveness unknown on this platform; permit surfaces here until force-released`;
      } else {
        const leaseLeft = e.leaseDeadline ? Math.round((e.leaseDeadline - now) / 1000) : 0;
        note = `untracked; heartbeat lease ${leaseLeft}s remaining — reclaimed when the owning agent stops heartbeating (overlap with an unobserved survivor is possible; see docs)`;
      }
      out.push({
        entry: snap,
        diagnostics: {
          tracked,
          processAlive,
          phaseAgeMs: now - e.since,
          lastSeenAgeMs: e.lastSeen ? now - e.lastSeen : undefined,
          longHold: now - e.since > LONG_HOLD_MS,
          note,
        },
      });
    }
    return out;
  }

  /** Announces a problem met while restoring the persisted state. */
  reportRecovery(problem: string): void {
    this.pushEvent({ type: "state_recovered", targetAgent: "*", detail: problem });
  }

  // ------------------------------------------------------------------- config

  getConfig(): GetConfigResult {
    return {
      config: JSON.parse(JSON.stringify(this.config)) as MachineConfig,
      history: [...this.history],
    };
  }

  /** `save` gets the next config and history before they apply: when it throws, nothing changes. */
  configure(p: ConfigureParams, save: (config: MachineConfig, history: ConfigHistoryEntry[]) => void = () => {}): ConfigureResult {
    const c: unknown = withoutAdapterCopies(p.changes);
    checkConfigChanges(c);
    if (p.expectedVersion !== this.config.version) {
      throw new ProtocolError(
        "version_conflict",
        `config version is ${this.config.version}, not ${p.expectedVersion}; re-read and retry`,
        { currentVersion: this.config.version },
      );
    }
    const next = structuredClone(this.config);
    next.version += 1;
    if (c.pools) this.changePools(next.pools, c.pools);
    if (c.offerTimeoutMs !== undefined) next.offerTimeoutMs = c.offerTimeoutMs;
    if (c.maxWaitMs !== undefined) next.maxWaitMs = c.maxWaitMs;
    if (c.maxTurnWaitMs !== undefined) next.maxTurnWaitMs = c.maxTurnWaitMs;
    if (c.startTimeoutMs !== undefined) next.startTimeoutMs = c.startTimeoutMs;
    if (c.untrackedLeaseMs !== undefined) next.untrackedLeaseMs = c.untrackedLeaseMs;
    if (c.sampleFootprint !== undefined) next.sampleFootprint = c.sampleFootprint;
    if (c.lowerPriority !== undefined) next.lowerPriority = c.lowerPriority;
    if (c.heavyCommands !== undefined) next.heavyCommands = c.heavyCommands;
    next.guidance = next.guidance ?? {};
    if (c.guidance) {
      if (c.guidance.heavyWorkHeuristic !== undefined) next.guidance.heavyWorkHeuristic = c.guidance.heavyWorkHeuristic;
      if (c.guidance.notes !== undefined) next.guidance.notes = c.guidance.notes;
      if (c.guidance.agent) {
        const { id, remove, parallelism, note } = c.guidance.agent;
        const agents = next.guidance.agents ?? {};
        const prev = Object.hasOwn(agents, id) ? agents[id] : undefined;
        if (remove && !prev) throw new ProtocolError("invalid", `there is no guidance for agent "${id}"`);
        const kept = Object.entries(agents).filter(([other]) => other !== id);
        if (!remove) {
          kept.sort(([, a], [, b]) => (a.updatedAt ?? 0) - (b.updatedAt ?? 0)).splice(0, kept.length + 1 - MAX_AGENT_GUIDANCE);
          kept.push([id, { parallelism: parallelism ?? prev?.parallelism, note: note ?? prev?.note, updatedBy: p.author, updatedAt: this.now() }]);
        }
        next.guidance.agents = Object.fromEntries(kept);
      }
    }

    const entry: ConfigHistoryEntry = {
      ts: this.now(),
      author: p.author,
      reason: p.reason,
      changes: JSON.parse(JSON.stringify(c)) as ConfigChange,
      resultingVersion: next.version,
    };
    const history = [...this.history, entry].slice(-MAX_HISTORY);

    save(next, history);
    this.config = next;
    this.history = history;
    // A figure of the first part of a job would pass for that of the whole job.
    if (!next.sampleFootprint) for (const e of this.entries.values()) e.footprint = e.use = e.usedBytes = undefined;

    this.pushEvent({
      type: "config_changed",
      targetAgent: "*",
      detail: `by ${p.author}: ${p.reason}`,
    });

    // Capacity increase: admit queued immediately. Decrease: holders keep
    // running; admissions wait until usage drops below the new capacity.
    this.admitAll();

    return this.getConfig();
  }

  /** Applies `changes` to `pools`, or throws. */
  private changePools(pools: Record<string, PoolConfig>, changes: Record<string, PoolChange>): void {
    for (const [name, { capacity, mode, create, remove }] of Object.entries(changes)) {
      const exists = Object.hasOwn(pools, name);
      if (!exists && !remove) checkNewPoolName(name);
      if (!exists && !create) {
        throw this.unknownPool(name, remove ? "" : ". To make a new one, add create: true (CLI: --create)");
      }
      if (!remove) {
        // Spread the previous pool config so fields from a newer format survive (issue #51).
        const pool: Partial<PoolConfig> = { ...(exists ? pools[name] : {}), ...(capacity !== undefined && { capacity }), ...(mode && { mode }) };
        if (pool.capacity === undefined) throw new ProtocolError("invalid", `pool "${name}" is new: give its capacity`);
        pools[name] = { ...pool, capacity: pool.capacity };
        continue;
      }
      const live = [...this.entries.values()].filter((e) => e.pool === name && e.state !== "released" && e.state !== "cancelled").length;
      if (live > 0) throw new ProtocolError("invalid", `pool "${name}" cannot be removed: it has ${live} live request${live === 1 ? "" : "s"}`);
      delete pools[name];
    }
    if (Object.keys(pools).length === 0) throw new ProtocolError("invalid", "the last pool cannot be removed");
  }

  history: ConfigHistoryEntry[] = [];

  // ----------------------------------------------------------------- journal

  /** Held permits (first) and queued/offered/paused requests to persist across restarts. */
  journalEntries(): JournalEntry[] {
    const out: JournalEntry[] = [];
    for (const e of this.entries.values()) {
      if (e.state !== "held") continue;
      out.push({
        ...journaled(e),
        state: "held",
        permitToken: e.permitToken,
        phase: e.phase ?? "claimed",
        pid: e.pid,
        pgid: e.pgid,
        pidStartTime: e.pidStartTime,
        claimedAt: e.since,
        startDeadline: e.startDeadline,
        startedAt: e.startedAt,
        overlapped: e.overlapped,
        stopping: e.stopping,
        exitCode: e.exitCode,
        untimed: e.untimed,
        lowered: e.lowered,
        mayLower: e.mayLower,
        runnerTellsEnd: e.runnerTellsEnd,
      });
    }
    // In queue order: enqueue times can be equal.
    const queued = [...this.queues.values()].flat().map((id) => this.entries.get(id)!);
    const outOfQueue = [...this.entries.values()].filter((e) => e.state === "offered" || e.state === "paused");
    for (const e of [...outOfQueue, ...queued]) {
      out.push({
        ...journaled(e),
        state: e.state === "paused" ? "paused" : "queued",
        enqueuedAt: e.enqueuedAt ?? e.since,
        claimedAt: e.since,
      });
    }
    return out;
  }

  /**
   * Restore state after a daemon restart (conservative reconciliation):
   *  - queued (incl. previously offered): re-queued FIFO by original enqueue
   *    time, same requestIds so idempotent re-acquire still works; requests
   *    of pools that do not exist are dropped and counted. Offered entries restart as queued
   *    and get a fresh offer (old offer tokens are invalid after restart).
   *  - paused: kept paused, since the time it was, out of the queue.
   *  - tracked: re-check liveness via the supplied probe; dead => release,
   *    alive => keep (same token, so a late explicit release still works).
   *  - held in a pool no longer in the config: the pool is made again with
   *    capacity 0, so that the permit shows and nothing new is admitted.
   *  - claimed: keep the start deadline (reclaimed by tick if already past).
   *  - untracked: keep, with a FRESH lease window from restore time.
   *  - forward compatibility (issue #51): entries of an unknown `state`
   *    (written by a newer daemon) or without a sound id, owner, weight, token or time are
   *    skipped and reported, never fatal; a held entry with an unknown `phase`,
   *    or tracked without a process, is kept as untracked with a fresh lease
   *    (capacity stays accounted, but the lease reclaims it if nobody
   *    heartbeats). Unknown fields are kept and written back to the journal
   *    while the entry lives.
   */
  restore(journal: unknown[], liveness: (e: { pid?: number; pgid?: number; pidStartTime?: string }) => boolean | null): {
    kept: number;
    releasedDead: number;
    queued: number;
    skipped: number;
    /** Waiting requests of pools that do not exist. */
    dropped: number;
    /** Pools made again for the permits held in them. */
    recreatedPools: string[];
  } {
    let kept = 0;
    let releasedDead = 0;
    let skipped = 0;
    const recreatedPools: string[] = [];
    /** The jobs of the daemon before, those that ended since included. */
    const running: Entry[] = [];
    const waitingEntries: Array<{ j: JournalEntry; at: number }> = [];
    for (const stored of journal) {
      const j = readJournalEntry(stored);
      if (!j) {
        skipped++;
        continue;
      }
      if (j.state === "queued" || j.state === "paused") {
        waitingEntries.push({ j, at: j.enqueuedAt ?? j.claimedAt });
        continue;
      }
      const e: Entry = {
        ...entryOf(j),
        state: "held",
        since: j.claimedAt,
        permitToken: j.permitToken,
        phase: j.phase ?? "claimed",
        pid: j.pid,
        pgid: j.pgid,
        pidStartTime: j.pidStartTime,
        startedAt: j.startedAt,
        overlapped: j.overlapped,
        stopping: j.stopping,
        exitCode: j.exitCode,
        untimed: j.untimed,
        lowered: j.lowered,
        mayLower: j.mayLower,
        runnerTellsEnd: j.runnerTellsEnd,
        lastSeen: this.now(),
      };
      if (e.startedAt !== undefined) running.push(e);
      const unobservable = e.phase === "running_tracked" && e.pid === undefined && e.pgid === undefined;
      if (unobservable || !KNOWN_PHASES.has(e.phase as string)) e.phase = "running_untracked";
      if (e.phase === "claimed") {
        e.startDeadline = j.startDeadline ?? j.claimedAt + this.config.startTimeoutMs;
      } else if (e.phase === "running_untracked") {
        e.leaseDeadline = this.now() + this.config.untrackedLeaseMs; // fresh window
      } else if (e.phase === "running_tracked") {
        const alive = liveness(e);
        if (alive === false) {
          // Confirmed dead while we were down: release, but keep a terminal
          // entry + token mapping so a late/duplicate release is idempotent.
          e.state = "released";
          e.endCause = "job_ended";
          e.since = this.now();
          this.entries.set(e.id, e);
          if (e.permitToken) this.permitTokens.set(e.permitToken, e.id);
          this.emit("auto_released", e, { detail: "tracked process ended while the daemon was down" });
          releasedDead++;
          continue;
        }
      }
      this.entries.set(e.id, e);
      if (e.permitToken) this.permitTokens.set(e.permitToken, e.id);
      this.byKey.set(ownKey(e.agentId, e.opKey), e.id);
      if (!Object.hasOwn(this.config.pools, e.pool)) {
        this.config = { ...this.config, pools: { ...this.config.pools, [e.pool]: { capacity: 0 } } };
        recreatedPools.push(e.pool);
      }
      kept++;
    }
    if (running.length > 1) for (const e of running) e.overlapped = true;
    // Re-queue queued requests, oldest first, preserving FIFO fairness.
    waitingEntries.sort((a, b) => a.at - b.at);
    let queued = 0;
    let paused = 0;
    let dropped = 0;
    for (const { j, at } of waitingEntries) {
      this.lastEnqueuedAt = Math.max(at, this.lastEnqueuedAt);
      if (!Object.hasOwn(this.config.pools, j.pool)) {
        dropped++;
        continue;
      }
      const e: Entry = {
        ...entryOf(j),
        state: j.state === "paused" ? "paused" : "queued",
        since: j.state === "paused" ? Math.min(j.claimedAt, this.now()) : this.now(),
        enqueuedAt: j.enqueuedAt ?? j.claimedAt,
        requestedAt: j.requestedAt ?? j.enqueuedAt ?? j.claimedAt,
      };
      this.entries.set(e.id, e);
      this.byKey.set(ownKey(e.agentId, e.opKey), e.id);
      if (e.state === "paused") {
        paused++;
        continue;
      }
      if (!this.queues.has(e.pool)) this.queues.set(e.pool, []);
      this.queues.get(e.pool)!.push(e.id);
      queued++;
    }
    // Admit newly-eligible waiters (capacity freed while we were down).
    this.admitAll();
    this.pushEvent({
      type: "daemon_recovered",
      targetAgent: "*",
      detail:
        `restored ${kept} held permit(s) from journal (${releasedDead} confirmed dead and released); re-queued ${queued} waiting request(s)` +
        (paused ? `; kept ${paused} paused` : "") +
        (skipped ? `; skipped ${skipped} unrecognized journal entr${skipped === 1 ? "y" : "ies"} (newer format?)` : ""),
    });
    return { kept, releasedDead, queued, skipped, dropped, recreatedPools };
  }
}
