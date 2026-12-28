/**
 * What each job needs, learnt from its runs: its duration, its cores and its memory. A forecast is worked out from
 * the runs that are kept, so that nothing else has to be stored. Permits depend on it in the auto mode only (budget.ts).
 */
import { type ExplainJobResult, type Forecast, type JobIdentity, type JobParams, type JobRun, type LearntJob, ProtocolError, type StoredJob } from "../shared/protocol.js";

export const JOBS_KEPT = 500;
export const KEPT_FOR_MS = 90 * 24 * 3_600_000;
/** Of each job: enough for a forecast to come down slowly. */
export const RUNS_KEPT = 10;
/** The runs that teach nothing are counted apart, so as never to push out one that does. */
export const UNLEARNT_KEPT = 5;

/** How far a run moves the usual duration and cores, by whether it is above or below them. */
const [RISE, FALL] = [0.5, 0.2];
/** What a run beside other jobs counts for, there. */
const CROWDED = 0.3;
/** The highest memory counts in full for so many lighter runs, then less with each one. */
const [HELD_RUNS, DECAY] = [2, 0.9];
const GOOD_RUNS = 3;
/** A run that is not known to have succeeded ended early below this part of its usual duration, or below this duration when none is known. */
const EARLY_PART = 0.5;
const EARLY_MS = 10_000;

/** What `forecastOf` works on: a run, and what is learnt from it. */
export type EndedRun = Omit<JobRun, "at" | "variant" | "expected"> & {
  succeeded: boolean;
  /** It is untimed for having been lowered only: it lasted no less than it would have. */
  slowed?: true;
};

export class LearntJobs {
  /** Whether something differs from what was last written. */
  changed = false;
  /** By id, the job that ran last at the end. */
  private jobs = new Map<string, StoredJob>();

  constructor(private readonly now: () => number) {}

  restore(jobs: StoredJob[]): void {
    const now = this.now();
    for (const job of jobs) job.lastAt = Math.min(job.lastAt, now);
    for (const job of jobs.sort((a, b) => a.lastAt - b.lastAt)) this.jobs.set(idOf(job), job);
    this.forgetOld();
  }

  stored(): StoredJob[] {
    return [...this.jobs.values()];
  }

  add(identity: JobIdentity, { succeeded, slowed, ...ended }: EndedRun): void {
    const { variant } = identity;
    const known = this.of(identity);
    const expected = this.forecast(identity);
    const usualMs = known && forecastOf(known.history)?.durationMs;
    const early = !succeeded && (!ended.untimed || slowed) && ended.durationMs < (usualMs === undefined ? EARLY_MS : usualMs * EARLY_PART);
    const run: JobRun = {
      ...ended,
      at: this.now(),
      ...(variant ? { variant } : {}),
      ...(early && !ended.notLearnt ? { notLearnt: "ended_early" } : {}),
      ...(expected ? { expected } : {}),
    };
    // The names of what ran last, under the id it is known by.
    const job = { ...known, ...identity, variant: known?.variant, runs: (known?.runs ?? 0) + 1, lastAt: run.at, history: keptRuns([...(known?.history ?? []), run]) };
    this.put(job);
  }

  /** The variant of `identity` is another job from now on, with the runs that were its own. */
  keepApart(identity: JobIdentity): { learnt: LearntJob; apartNow: boolean } {
    const { variant } = identity;
    if (!variant) throw new ProtocolError("invalid", "nothing tells this command from the others of its job: neither a file nor a variable");
    const already = this.jobs.get(variant);
    if (already) return { learnt: this.shown(already), apartNow: false };
    const together = this.jobs.get(identity.job.id);
    const own = together?.history.filter((run) => run.variant === variant) ?? [];
    if (together && own.length) {
      const history = together.history.filter((run) => run.variant !== variant);
      if (history.length) this.jobs.set(idOf(together), { ...together, runs: Math.max(history.length, together.runs - own.length), history });
      else this.jobs.delete(idOf(together));
    }
    const apart = { ...identity, runs: own.length, lastAt: this.now(), history: own };
    this.put(apart);
    return { learnt: this.shown(apart), apartNow: true };
  }

  forget({ id, job, all }: JobParams & { all?: boolean }): number {
    const ids = all ? [...this.jobs.keys()] : [idOf(this.find({ id, job }) ?? unknownJob())];
    for (const each of ids) this.jobs.delete(each);
    this.changed ||= ids.length > 0;
    return ids.length;
  }

  explain(asked: JobParams): ExplainJobResult {
    const known = this.find(asked);
    if (!known && !asked.job) unknownJob();
    return { learnt: known && this.shown(known), history: [...(known?.history ?? [])].reverse(), forecast: this.forecast(known ?? asked.job!) };
  }

  /** The job that ran last first. */
  report(): LearntJob[] {
    return this.stored().reverse().map((job) => this.shown(job));
  }

  idOf(identity: JobIdentity): string | undefined {
    const known = this.of(identity);
    return known && idOf(known);
  }

  /** From the runs of the job, else from the jobs of its family, else from those of its project. */
  forecast(identity: JobIdentity): Forecast | undefined {
    const known = this.of(identity);
    const own = known && forecastOf(known.history);
    if (own) return own;
    const others = (from: "family" | "project", isOne: (job: StoredJob) => boolean) => together(from, this.stored().filter((job) => job !== known && isOne(job)));
    return others("family", ({ family }) => family.id === identity.family.id) ?? others("project", ({ project }) => project.id === identity.project.id);
  }

  forgetOld(): void {
    const oldest = this.now() - KEPT_FOR_MS;
    for (const [id, { lastAt }] of this.jobs) {
      if (lastAt >= oldest && this.jobs.size <= JOBS_KEPT) return;
      this.jobs.delete(id);
      this.changed = true;
    }
  }

  private of({ job, variant }: JobIdentity): StoredJob | undefined {
    return (variant && this.jobs.get(variant)) || this.jobs.get(job.id);
  }

  private find({ id, job }: JobParams): StoredJob | undefined {
    if (job) return this.of(job);
    if (!id) throw new ProtocolError("invalid", "name a job, by its id or by its command");
    const found = [...this.jobs].filter(([known]) => known.startsWith(id));
    if (found.length > 1) throw new ProtocolError("invalid", `${found.length} jobs have an id that starts with "${id}"; give more of it`);
    return found[0]?.[1];
  }

  private put(job: StoredJob): void {
    this.jobs.delete(idOf(job));
    this.jobs.set(idOf(job), job);
    this.changed = true;
    this.forgetOld();
  }

  private shown(stored: StoredJob): LearntJob {
    const { rules, project, directory, job, family, variant, ignored, runs, lastAt, history } = stored;
    return { id: idOf(stored), rules, project, directory, job, family, variant, ignored, runs, lastAt, forecast: this.forecast(stored), last: history.at(-1) };
  }
}

const idOf = ({ job, variant }: Pick<StoredJob, "job" | "variant">) => variant ?? job.id;

function unknownJob(): never {
  throw new ProtocolError("not_found", "no such job was learnt");
}

function keptRuns(history: JobRun[]): JobRun[] {
  const teach = new Set(history.filter((run) => !run.notLearnt).slice(-RUNS_KEPT));
  const others = new Set(history.filter((run) => run.notLearnt).slice(-UNLEARNT_KEPT));
  return history.filter((run) => teach.has(run) || others.has(run));
}

/** Of a job, from its runs, the oldest first; undefined when nothing is learnt from any. */
export function forecastOf(history: JobRun[]): Forecast | undefined {
  const runs = history.filter((run) => !run.notLearnt);
  const durationMs = usual(runs, (run) => (run.untimed ? undefined : run.durationMs));
  const memory = highMemory(runs);
  if (durationMs === undefined && !memory.memory) return undefined;
  const timed = runs.filter((run) => !run.untimed).length;
  return {
    from: "job",
    confidence: timed >= GOOD_RUNS ? "good" : "low",
    runs: timed || runs.length,
    durationMs: durationMs && Math.round(durationMs),
    cores: usual(runs, (run) => (run.partial || run.untimed ? undefined : run.cores)),
    ...memory,
  };
}

/** Follows the values: more those above it than those below, and less the runs that had others beside them. */
function usual(runs: JobRun[], of: (run: JobRun) => number | undefined): number | undefined {
  let value: number | undefined;
  let seenAlone = false;
  for (const run of runs) {
    const next = of(run);
    if (next === undefined) continue;
    if (value === undefined || (run.alone && !seenAlone)) value = next;
    else value += (next - value) * (next > value ? RISE : FALL) * (run.alone ? 1 : CROWDED);
    seenAlone ||= run.alone;
  }
  return value;
}

/** The highest memory of the runs, each counting less once several lighter ones have followed. Two kinds of memory do not compare: the latest one counts. */
function highMemory(runs: JobRun[]): Pick<Forecast, "memoryBytes" | "memory" | "partial"> {
  const measured = runs.filter((run) => run.memoryBytes !== undefined);
  const memory = measured.at(-1)?.memory;
  if (!memory) return {};
  let highest = 0;
  let since = 0;
  const alike = measured.filter((run) => run.memory === memory);
  for (const run of [...alike].reverse()) {
    highest = Math.max(highest, run.memoryBytes! * DECAY ** Math.max(0, since - HELD_RUNS));
    if (!run.partial) since++;
  }
  return { memoryBytes: Math.round(highest), memory, ...(alike.every(({ partial }) => partial) && { partial: true as const }) };
}

/** Of a job that never ran, from others: their middle duration and cores, and their highest memory. */
function together(from: "family" | "project", jobs: StoredJob[]): Forecast | undefined {
  const forecasts = jobs.flatMap(({ history }) => forecastOf(history) ?? []);
  if (!forecasts.length) return undefined;
  const memory = forecasts.findLast((forecast) => forecast.memory)?.memory;
  return {
    from,
    confidence: "guess",
    runs: forecasts.reduce((sum, { runs }) => sum + runs, 0),
    durationMs: middle(forecasts.flatMap(({ durationMs }) => durationMs ?? [])),
    cores: middle(forecasts.flatMap(({ cores }) => cores ?? [])),
    ...(memory && { memory, memoryBytes: Math.max(...forecasts.flatMap((forecast) => (forecast.memory === memory ? forecast.memoryBytes! : []))) }),
  };
}

const middle = (values: number[]): number | undefined => values.sort((a, b) => a - b)[values.length >> 1];
