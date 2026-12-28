/**
 * Dashboard view-model: pure shaping of daemon data (status / inspect /
 * events) into the cards every dashboard surface renders.
 *
 * Shared by `load-lock dashboard` (alias `top`, src/cli/top.ts) and the
 * OpenCode TUI plugin
 * (src/adapters/opencode/tui.tsx) so both show exactly the same state and
 * only differ in rendering. Everything here is pure and synchronous —
 * "now" is always an explicit parameter, which makes countdowns testable.
 */
import type * as P from "../shared/protocol.js";
import { startText, waitsForText } from "../shared/next-action.js";
import { fmtDuration, printable } from "../shared/text.js";
import { packageVersion, compareVersions } from "../shared/version.js";
import type { InstallDrift } from "../shared/installs.js";

// ------------------------------------------------------------------ feed state

/** Connection state of the dashboard's daemon feed. */
export type FeedState = "connecting" | "live" | "reconnecting" | "down";

// ---------------------------------------------------------------------- cards

export interface HolderCard {
  requestId: string;
  pool: string;
  agent: string; // agentLabel || agentId
  agentId: string;
  reason: string;
  weight: number;
  phase: P.PermitPhase;
  /** "claimed (must start)", "running (tracked)", "running (untracked)" */
  phaseLabel: string;
  pid?: number;
  pgid?: number;
  /** How long the permit has been held (now - claimedAt proxy). */
  heldMs: number;
  /** What its job is expected to need, and uses. */
  running?: string;
  /** That it used more memory than expected, where that counts. */
  aboveForecast?: string;
  /** That it was made to give way, how and why. */
  lowered?: string;
  /** Only for phase "claimed": ms until the start deadline reclaims it. */
  startDeadlineInMs?: number;
  /** Only for phase "running_untracked": ms until the lease lapses. */
  leaseDeadlineInMs?: number;
}

export interface OfferCard {
  requestId: string;
  pool: string;
  agent: string;
  agentId: string;
  reason: string;
  weight: number;
  /** ms remaining in the claim window (can be slightly negative pre-event). */
  claimInMs: number;
  expiresAt: number;
}

export interface QueueCard {
  requestId: string;
  pool: string;
  agent: string;
  agentId: string;
  reason: string;
  weight: number;
  position: number;
  /** How long the request has been queued. */
  waitMs: number;
  /** When it should start, if something tells it. */
  start?: string;
  /** In a pool whose mode is "auto": what keeps it from its turn, and what its job is expected to need. */
  waitsFor?: string;
  expected?: string;
}

export interface PausedCard {
  requestId: string;
  pool: string;
  agent: string;
  agentId: string;
  reason: string;
  weight: number;
  /** How long it has been paused. */
  pausedMs: number;
}

export interface PoolView {
  pool: string;
  capacity: number;
  used: number; // held + offered weight (daemon accounting)
  heldWeight: number;
  offeredWeight: number;
  free: number;
  /** Whether the capacity decides what is granted. */
  fixed: boolean;
  /** What it uses, out of what. */
  use: string;
  /** Why the capacity decides although the mode is "auto". */
  autoNote?: string;
  /** Weight above the capacity: holders keep their permit when it decreases. */
  overBy: number;
  utilization: number; // used/capacity, 0..1 (1 when capacity 0), or the part of the memory set aside
  holders: HolderCard[];
  offers: OfferCard[];
  queue: QueueCard[];
  paused: PausedCard[];
}

export interface EventLine {
  id: number;
  ts: number;
  agoMs: number;
  type: P.EventType;
  pool?: string;
  text: string;
}

export interface MachineView {
  cpuModel?: string;
  logicalCores: number;
  effectiveCores: number;
  cgroupVersion?: string;
  /** CPUs the cgroup quota allows; undefined without a quota. */
  cgroupCpus?: number;
  loadavg: [number, number, number];
  loadPerEffectiveCore: number;
  memTotalBytes: number;
  memAvailableBytes: number;
  memEffectiveLimitBytes: number;
  loadPressure: "low" | "moderate" | "high";
  memPressure: "low" | "moderate" | "high";
  note: string;
  suggestion?: string;
}

export interface DaemonView {
  pid: number;
  startedAt: number;
  uptimeMs: number;
  protocolVersion: number;
  configVersion: number;
  /** Package version of the daemon's code (pre-handshake daemons omit it). */
  daemonVersion?: string;
}

/** The complete render-ready snapshot of the machine-wide budget. */
export interface DashboardView {
  now: number;
  state: FeedState;
  /** Why the daemon was not reached, unless `state` is "live". */
  problem?: string;
  /** False when no daemon has answered yet: `pools` says nothing. */
  hasStatus: boolean;
  /**
   * Age of the data once the connection is lost. Its durations are those of the last
   * update.
   */
  staleMs?: number;
  /** False right after a daemon restart was detected (history was reset). */
  daemonRestartNote?: string;
  /** Set when the running daemon is older than the installed copy. */
  versionSkewNote?: string;
  /**
   * Set when the RUNNING copy is older than the PATH-resolved CLI install
   * (issue #39: harnesses like opencode load plugin code once and never
   * hot-reload it, so an update leaves this session running stale code).
   */
  installDriftNote?: string;
  daemon: DaemonView | null;
  pools: PoolView[];
  events: EventLine[]; // newest first
  latestEventId: number;
  machine: MachineView | null;
  lastSyncAt: number;
}

// ---------------------------------------------------------------- formatters

/** Byte counts: "12.4Gi", "512Mi", "3.4Ki". */
export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "–";
  const units = ["B", "Ki", "Mi", "Gi", "Ti"];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${v >= 100 || u === 0 ? Math.round(v) : v.toFixed(1)}${units[u]}`;
}

/** Local clock time HH:MM:SS. */
export function fmtClock(ts: number): string {
  const d = new Date(ts);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, "0")).join(":");
}

/** "45s, 3.2 cores, 1.1Gi": what is known of them. */
export const needsText = ({ durationMs, cores, memoryBytes }: { durationMs?: number; cores?: number; memoryBytes?: number }): string =>
  [durationMs !== undefined && fmtDuration(durationMs), cores !== undefined && `${cores.toFixed(1)} cores`, memoryBytes !== undefined && fmtBytes(memoryBytes)].filter(Boolean).join(", ");

const GUESS: Record<P.Forecast["from"], string> = { job: "", family: " (a guess from its family)", project: " (a guess from its project)" };

export const expectedText = (forecast: P.Forecast | undefined): string =>
  forecast ? `expected: ${needsText(forecast)}${forecast.confidence === "low" ? " (few runs)" : GUESS[forecast.from]}` : "expected: not known yet";

export const ABOVE_FORECAST = "above its forecast: it used more memory than expected";

/** Whether a pool grants by what the jobs need instead of its capacity. */
export const ignoresCapacity = ({ mode, unmeasured, capacity }: P.PoolStatus): boolean => mode === "auto" && unmeasured === undefined && capacity > 0;

/** What a pool that ignores its capacity counts for its jobs. */
export function setAsideText({ budget, holders, offers }: P.PoolStatus): string {
  if (!budget) return `${holders.length + offers.length} at once`;
  return `${fmtBytes(budget.memoryBytes)} of ${fmtBytes(budget.machineMemoryBytes)} of memory, ${budget.cores.toFixed(1)} of ${budget.machineCores} cores set aside`;
}

/** Why the capacity of a pool decides although its mode is "auto". */
export function autoNote(p: P.PoolStatus): string | undefined {
  if (p.mode !== "auto" || ignoresCapacity(p)) return undefined;
  return `auto mode, but the fixed capacity applies: ${p.unmeasured === undefined ? "0 pauses the pool" : printable(p.unmeasured)}`;
}

/** The job of a holder: its name, its forecast and what it uses now. */
export function runningText({ name, project, directory, forecast, uses }: P.RunningJob): string {
  const parts = [
    `job: ${name} (${project}${directory ? `, ${directory}` : ""})`,
    expectedText(forecast),
    ...(uses ? [`uses now: ${needsText(uses)}, at most ${fmtBytes(uses.highestMemoryBytes)}`] : []),
  ];
  return printable(parts.join(" · "));
}

const LOWERED_HOW: Record<string, string> = {
  cpu_weight: "a CPU weight of 10, in a systemd scope of its own",
  nice: "nice 10, until it ends",
  priority_class: "priority class below normal",
};

/** That a job gives way to the rest of the machine, or did. */
export function loweredText({ how, since, until }: P.Lowered, now: number): string {
  const way = printable(LOWERED_HOW[how] ?? how);
  if (until === undefined) return `priority lowered ${fmtDuration(now - since)} ago, for the machine ran short of CPU: ${way}`;
  return `priority was lowered for ${fmtDuration(until - since)}, while the machine was short of CPU: ${way}`;
}

/** One-line label for a permit phase. */
export function phaseLabel(p: P.PermitPhase): string {
  switch (p) {
    case "claimed":
      return "claimed (must start)";
    case "running_tracked":
      return "running (tracked)";
    case "running_untracked":
      return "running (untracked)";
  }
}

/** Truncate with ellipsis, keeping the head (ids, reasons). */
export function trunc(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)) + "…";
}

export function agentName(e: { agentLabel?: string; agentId: string }): string {
  return printable(e.agentLabel || e.agentId);
}

// -------------------------------------------------------------- event text

/** One-line human sentence for a daemon event. */
export const eventText = (ev: P.MachineEvent): string => printable(eventSentence(ev));

function eventSentence(ev: P.MachineEvent): string {
  const who = ev.entry ? agentName(ev.entry) : ev.targetAgent && ev.targetAgent !== "*" ? ev.targetAgent : undefined;
  const reason = ev.entry?.reason ? ` (${trunc(ev.entry.reason, 48)})` : "";
  const w = who ? ` ${who}` : "";
  const detail = ev.detail ? ` — ${ev.detail}` : "";
  switch (ev.type) {
    case "daemon_started":
      return `daemon started${detail}`;
    case "daemon_recovered":
      return `daemon recovered after restart${detail}`;
    case "state_recovered":
      return `state recovered${detail}`;
    case "granted":
      return `granted ${ev.pool ?? ""}${w}${reason}`;
    case "queued":
      return `queued${w}${reason}`;
    case "offered":
      return `offered ${ev.pool ?? ""}${w} — awaiting claim${reason}`;
    case "claimed":
      return `claimed${w} — permit held${reason}`;
    case "started":
      return `started${w}: ${ev.detail ?? "execution began"}`;
    case "lowered":
      return `priority lowered${w}${detail}${reason}`;
    case "priority_restored":
      return `priority given back${w}${detail}${reason}`;
    case "released":
      return `released ${ev.pool ?? ""}${w}${reason}${ev.outcome ? ` — ${ev.outcome}` : ""}${detail}`;
    case "auto_released":
      return `auto-released ${ev.pool ?? ""}${w}${detail}${reason}`;
    case "reclaimed":
      return `reclaimed ${ev.pool ?? ""}${w} — ${ev.detail ?? "permit revoked"}${reason}`;
    case "offer_expired":
      return `offer expired ${ev.pool ?? ""}${w} → paused (rejoin to requeue)`;
    case "declined":
      return `declined offer${w}${reason}`;
    case "paused":
      return `paused${w}${reason}`;
    case "rejoined":
      return `rejoined queue${w}${reason}`;
    case "cancelled":
      return `cancelled${w}${detail}${reason}`;
    case "config_changed":
      return `config changed: ${ev.detail ?? ""}`.trim();
    default:
      return `${String((ev as P.MachineEvent).type)}${w}${detail}`;
  }
}

// -------------------------------------------------------------- view builder

export interface DashboardInputs {
  status: P.StatusResult | null;
  inspect: P.InspectResult | null;
  /** Chronological (oldest first). The feed keeps the newest N. */
  events: P.MachineEvent[];
  latestEventId: number;
  state: FeedState;
  problem?: string;
  lastSyncAt: number;
  daemonRestartNote?: string;
  /** Running-copy vs PATH-install drift probe result (null = unknown). */
  installDrift?: InstallDrift | null;
  /** Wording hint for the drift note; the TUI plugin passes "opencode". */
  driftSurface?: "cli" | "opencode";
  now: number;
}

function holderCard(e: P.EntrySnapshot, now: number): HolderCard {
  const phase = e.phase ?? "claimed";
  return {
    requestId: e.requestId,
    pool: e.pool,
    agent: agentName(e),
    agentId: e.agentId,
    reason: printable(e.reason),
    weight: e.weight,
    phase,
    phaseLabel: phaseLabel(phase),
    pid: e.pid,
    pgid: e.pgid,
    heldMs: now - e.since,
    running: e.running && runningText(e.running),
    aboveForecast: e.running?.aboveForecast && ABOVE_FORECAST,
    lowered: e.lowered && loweredText(e.lowered, now),
    startDeadlineInMs: e.startDeadline !== undefined ? e.startDeadline - now : undefined,
    leaseDeadlineInMs: e.leaseDeadline !== undefined ? e.leaseDeadline - now : undefined,
  };
}

/** How many CPUs the quota allows; a period that is not given is the kernel's default. */
function cgroupCpus({ cgroupCpuQuota: quota, cgroupCpuPeriod: period }: P.CpuInfo): number | undefined {
  return quota ? quota / (period || 100_000) : undefined;
}

/** What is left under the memory limit of the cgroup, no more than the machine has. */
function memAvailable({ availableBytes, cgroupMemoryLimitBytes: limit, cgroupMemoryUsageBytes: usage }: P.MemInfo): number {
  return limit != null && usage != null ? Math.min(availableBytes, Math.max(0, limit - usage)) : availableBytes;
}

export function buildDashboardView(inps: DashboardInputs): DashboardView {
  const stale = inps.status !== null && (inps.state === "reconnecting" || inps.state === "down");
  const now = stale ? inps.lastSyncAt : inps.now;
  const pools: PoolView[] = [];
  for (const p of inps.status?.pools ?? []) {
    const heldWeight = p.holders.reduce((a, h) => a + h.weight, 0);
    const offeredWeight = p.offers.reduce((a, o) => a + o.weight, 0);
    const fixed = !ignoresCapacity(p);
    const ofMemory = p.budget && p.budget.memoryBytes / p.budget.machineMemoryBytes;
    pools.push({
      pool: printable(p.pool),
      capacity: p.capacity,
      used: p.used,
      heldWeight,
      offeredWeight,
      free: Math.max(0, p.capacity - p.used),
      fixed,
      use: fixed ? `${p.used}/${p.capacity} used` : `auto: ${setAsideText(p)}`,
      autoNote: autoNote(p),
      overBy: fixed ? Math.max(0, p.used - p.capacity) : 0,
      utilization: Math.min(1, ofMemory ?? (p.capacity > 0 ? p.used / p.capacity : 1)),
      holders: p.holders.map((h) => holderCard(h, now)),
      offers: p.offers.map((o) => ({
        requestId: o.requestId,
        pool: o.pool,
        agent: agentName(o),
        agentId: o.agentId,
        reason: printable(o.reason),
        weight: o.weight,
        claimInMs: (o.offerExpiresAt ?? 0) - now,
        expiresAt: o.offerExpiresAt ?? 0,
      })),
      queue: p.queue.map((q, i) => ({
        requestId: q.requestId,
        pool: q.pool,
        agent: agentName(q),
        agentId: q.agentId,
        reason: printable(q.reason),
        weight: q.weight,
        position: q.position ?? i + 1,
        waitMs: now - q.since,
        start: q.expectedStart && startText(q.expectedStart, now),
        ...(q.waitsFor && { waitsFor: `waits for ${printable(waitsForText(q.waitsFor))}` }),
        ...(p.budget && { expected: printable(expectedText(q.forecast)) }),
      })),
      paused: p.paused.map((q) => ({
        requestId: q.requestId,
        pool: q.pool,
        agent: agentName(q),
        agentId: q.agentId,
        reason: printable(q.reason),
        weight: q.weight,
        pausedMs: now - q.since,
      })),
    });
  }

  const d = inps.status?.daemon;
  const machine: MachineView | null = inps.inspect
    ? {
        cpuModel: inps.inspect.cpu.model,
        logicalCores: inps.inspect.cpu.logicalCores,
        effectiveCores: inps.inspect.cpu.effectiveCores,
        cgroupVersion: inps.inspect.cpu.cgroupVersion,
        cgroupCpus: cgroupCpus(inps.inspect.cpu),
        loadavg: inps.inspect.cpu.loadavg,
        loadPerEffectiveCore: inps.inspect.cpu.loadPerEffectiveCore,
        memTotalBytes: inps.inspect.memory.totalBytes,
        memAvailableBytes: memAvailable(inps.inspect.memory),
        memEffectiveLimitBytes: inps.inspect.memory.effectiveLimitBytes,
        loadPressure: inps.inspect.pressure.loadPressure,
        memPressure: inps.inspect.pressure.memPressure,
        note: inps.inspect.pressure.note,
        suggestion: inps.inspect.loadLock.suggestion,
      }
    : null;

  // Newest first; keep the tail (feed already bounds history length).
  const evs = [...inps.events].reverse();

  // Issue #39: make in-memory staleness visible. A harness that loads
  // plugin code once (opencode never hot-reloads plugins) keeps running
  // the OLD copy after `npm i -g @aron98/load-lock@latest`; the panel can
  // only hint at the recovery action, which differs per surface.
  const drift = inps.installDrift;
  let installDriftNote: string | undefined;
  if (drift?.stale && drift.pathVersion) {
    installDriftNote =
      inps.driftSurface === "opencode"
        ? `plugin updated — restart opencode to pick up v${drift.pathVersion} (this session still runs v${drift.ownVersion}; opencode does not hot-reload plugins)`
        : `PATH CLI v${drift.pathVersion} is newer than this copy v${drift.ownVersion} — you are running a stale install`;
  }

  return {
    now: inps.now,
    state: inps.state,
    problem: inps.problem === undefined ? undefined : printable(inps.problem),
    hasStatus: inps.status !== null,
    staleMs: stale ? Math.max(0, inps.now - inps.lastSyncAt) : undefined,
    daemonRestartNote: inps.daemonRestartNote,
    installDriftNote,
    versionSkewNote:
      d && typeof d.daemonVersion === "string" && compareVersions(d.daemonVersion, packageVersion()) < 0
        ? `run \`load-lock service restart\`${d.sandbox ? " on the host" : ""}: daemon v${d.daemonVersion} is older than installed v${packageVersion()}`
        : undefined,
    daemon: d
      ? {
          pid: d.pid,
          startedAt: d.startedAt,
          uptimeMs: now - d.startedAt,
          protocolVersion: d.protocolVersion,
          configVersion: inps.status?.config.version ?? 0,
          daemonVersion: d.daemonVersion,
        }
      : null,
    pools,
    events: evs.map((e) => ({
      id: e.id,
      ts: e.ts,
      agoMs: inps.now - e.ts,
      type: e.type,
      pool: e.pool,
      text: eventText(e),
    })),
    latestEventId: inps.latestEventId,
    machine,
    lastSyncAt: inps.lastSyncAt,
  };
}
