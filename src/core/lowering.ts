/** Makes jobs give way to the rest of the machine, only while it is short of CPU: which job, when, and until when. */
import type { Lowered } from "../shared/protocol.js";
import type { CpuFigure, CpuReader } from "./cpu-shortage.js";
import type { FollowedJob } from "./footprint.js";
import type { Way } from "./lowering-ways.js";
import type { JobProcess } from "./process-readers.js";

/** How long a shortage lasts before a job is lowered, then before the next one is. */
export const SHORT_FOR_MS = 10_000;
/** How long there is enough CPU before a job is given back what it had: twice as long after each time. */
export const ENOUGH_FOR_MS = 30_000;
/** What the rest of the machine uses, for each core and at least, to be counted as asking for CPU: less is what a system does at rest, or what the figures miss. */
const ASKING_PER_CORE = 0.03;
const ASKING_LEAST = 0.1;
/** Those that are not lowered are still short of CPU when they take this share of it: beside them, a lowered job keeps about a tenth. */
const TAKEN = 0.8;
/** How many times a way that does not say in time is asked before the job is left as it is. */
const MOST_ASKED = 3;
/** The figures of a shorter time say little. */
const MIN_SPAN_MS = 200;

/** The jobs at one sample, from the first started to the last. */
export interface JobsSeen {
  jobs: FollowedJob[];
  processesOf(requestId: string): JobProcess[];
  /** See FootprintSampler. */
  usedMs(requestId: string): number;
  outsideMs?: number;
}

interface Given {
  way: Way;
  lowered: Lowered;
  /** The processes at the last look, for a job that has ended since. */
  processes: JobProcess[];
}

interface Lasting {
  requestId: string;
  since: number;
}

export interface LoweringOptions {
  cpu: CpuReader;
  /** The best first; the last is also for the processes that the others do not reach. */
  ways: Way[];
  tell: (requestId: string, lowered: Lowered) => void;
  /** No way was accepted. */
  refused?: (requestId: string) => void;
  now?: () => number;
}

export class Lowering {
  private known = new Set<string>();
  private lowered = new Map<string, Given>();
  /** What no way lowers, or that is as low already. */
  private left = new Set<string>();
  /** What a way may still lower, after it did not say in time. */
  private unsure = new Map<string, { way: Way; asked: number }>();
  private timesBack = new Map<string, number>();
  private short: Lasting | undefined;
  private enough: Lasting | undefined;
  private last: { at: number; usedMs: Map<string, number>; outsideMs?: number } | undefined;
  private readonly now: () => number;

  constructor(private readonly options: LoweringOptions) {
    this.now = options.now ?? (() => performance.now());
  }

  /** Looks at the jobs that were just sampled. Whether to sample them again at once: what a job starts while it is lowered may be missed. */
  async look(seen: JobsSeen): Promise<boolean> {
    await this.forgetEnded(seen);
    if (seen.jobs.length === 0) {
      this.missed();
      return false;
    }
    this.takeUp(seen.jobs);
    this.settleUnsure();
    let changed = false;
    for (const { requestId } of seen.jobs) if (this.keep(requestId, seen)) changed = true;
    if (this.last && this.now() - this.last.at < MIN_SPAN_MS) return changed;
    const figure = this.options.cpu.read();
    const uses = this.usesOf(seen);
    if (!figure || !uses) {
      this.short = this.enough = undefined;
      return changed;
    }
    const at = this.now();
    if (await this.lowerNext(seen, figure, uses, at)) return true;
    await this.giveBackNext(seen, figure, uses, at);
    return changed;
  }

  /** There was no sample: nothing is known to have lasted. */
  missed(): void {
    this.short = this.enough = this.last = undefined;
    this.options.cpu.reset();
  }

  /** Gives back what can be, what was lowered before this thread included. */
  async stop(seen: Pick<JobsSeen, "jobs" | "processesOf">): Promise<void> {
    this.takeUp(seen.jobs);
    this.settleUnsure();
    for (const [requestId, given] of this.lowered) {
      if (seen.jobs.some((job) => job.requestId === requestId)) given.processes = this.ownProcesses(requestId, seen);
      await this.giveBack(requestId);
    }
    this.missed();
  }

  /** The jobs that a daemon, or a thread, before this one lowered. */
  private takeUp(jobs: FollowedJob[]): void {
    for (const { requestId, lowered } of jobs) {
      if (this.known.has(requestId)) continue;
      this.known.add(requestId);
      const told = lowered && lowered.until === undefined ? lowered : undefined;
      const way = this.options.ways.find((way) => way.isLowered?.(requestId) ?? way.how === told?.how);
      if (way) this.record(requestId, way, told);
      else if (told) this.options.tell(requestId, { ...told, until: Date.now() });
    }
  }

  private settleUnsure(): void {
    for (const [requestId, { way }] of this.unsure) {
      if (!way.isLowered?.(requestId)) continue;
      this.unsure.delete(requestId);
      this.left.delete(requestId);
      this.record(requestId, way);
    }
  }

  private record(requestId: string, way: Way, told?: Lowered): void {
    const lowered = told ?? { how: way.how, since: Date.now() };
    this.lowered.set(requestId, { way, lowered, processes: [] });
    if (!told) this.options.tell(requestId, lowered);
  }

  private async forgetEnded({ jobs }: JobsSeen): Promise<void> {
    for (const requestId of this.known) {
      if (jobs.some((job) => job.requestId === requestId)) continue;
      // Processes that outlive their permit are of no job any more.
      if (this.lowered.has(requestId)) await this.giveBack(requestId, false);
      this.known.delete(requestId);
      this.lowered.delete(requestId);
      this.left.delete(requestId);
      this.unsure.delete(requestId);
      this.timesBack.delete(requestId);
      for (const way of this.options.ways) way.forget(requestId);
    }
  }

  private keep(requestId: string, seen: JobsSeen): boolean {
    const given = this.lowered.get(requestId);
    if (!given) return false;
    given.processes = this.ownProcesses(requestId, seen);
    const { changed, beyond } = given.way.keep(requestId, given.processes);
    const last = this.options.ways.at(-1)!;
    return changed + (beyond.length && last !== given.way ? last.keep(requestId, beyond).changed : 0) > 0;
  }

  /** Those of a job that a job started since, in it, does not have. */
  private ownProcesses(requestId: string, { jobs, processesOf }: Pick<JobsSeen, "jobs" | "processesOf">): JobProcess[] {
    const later = jobs.slice(jobs.findIndex((job) => job.requestId === requestId) + 1);
    const others = new Set(later.flatMap((job) => processesOf(job.requestId).map(({ pid }) => pid)));
    return processesOf(requestId).filter(({ pid }) => !others.has(pid));
  }

  /** The cores that each job used since the last look, without those of the jobs started in it, and the rest of the machine where it is known. */
  private usesOf({ jobs, processesOf, usedMs, outsideMs }: JobsSeen): { ofJob: Map<string, number>; outside?: number } | undefined {
    const at = this.now();
    const before = this.last;
    this.last = { at, usedMs: new Map(jobs.map(({ requestId }) => [requestId, usedMs(requestId)])), outsideMs };
    if (!before || at <= before.at) return undefined;
    const cores = (from: number, to: number) => Math.max(0, to - from) / (at - before.at);
    const ofJob = new Map<string, number>();
    const pids = new Map(jobs.map(({ requestId }) => [requestId, new Set(processesOf(requestId).map(({ pid }) => pid))]));
    for (const { requestId } of [...jobs].reverse()) {
      const inside = [...ofJob].filter(([id]) => [...pids.get(id)!].some((pid) => pids.get(requestId)!.has(pid)));
      const all = cores(before.usedMs.get(requestId) ?? 0, this.last.usedMs.get(requestId)!);
      ofJob.set(requestId, Math.max(0, all - inside.reduce((sum, [, used]) => sum + used, 0)));
    }
    return {
      ofJob,
      ...(outsideMs !== undefined && { outside: cores(before.outsideMs ?? outsideMs, outsideMs) }),
    };
  }

  /** The cores that all but `requestId` and the lowered jobs use. */
  private othersUse(requestId: string | undefined, { busyCores }: CpuFigure, { ofJob, outside }: { ofJob: Map<string, number>; outside?: number }): number {
    const total = [...ofJob.values()].reduce((sum, cores) => sum + cores, 0);
    const others = [...ofJob].filter(([id]) => id !== requestId && !this.lowered.has(id)).reduce((sum, [, cores]) => sum + cores, 0);
    return (outside ?? Math.max(0, busyCores - total)) + others;
  }

  private async lowerNext(seen: JobsSeen, figure: CpuFigure, uses: { ofJob: Map<string, number>; outside?: number }, at: number): Promise<boolean> {
    const next = seen.jobs.findLast(({ requestId }) => !this.lowered.has(requestId) && !this.left.has(requestId) && canLower(seen, requestId));
    const short =
      next !== undefined &&
      figure.state === "short" &&
      this.othersUse(next.requestId, figure, uses) >= asking(figure) &&
      (this.lowered.size === 0 || this.othersUse(undefined, figure, uses) >= TAKEN * figure.cores);
    if (!short) {
      this.short = undefined;
      return false;
    }
    const { requestId } = next;
    if (this.short?.requestId !== requestId) this.short = { requestId, since: at };
    if (at - this.short.since < SHORT_FOR_MS) return false;
    this.short = this.enough = undefined;
    const processes = this.ownProcesses(requestId, seen);
    if (processes.length === 0) return false;
    let low = false;
    for (const way of this.options.ways) {
      const result = await way.lower(requestId, processes);
      if (result === "unsure") {
        const asked = (this.unsure.get(requestId)?.asked ?? 0) + 1;
        this.unsure.set(requestId, { way, asked });
        if (asked < MOST_ASKED) return false;
        break;
      }
      if (result === true) {
        this.unsure.delete(requestId);
        this.record(requestId, way);
        this.keep(requestId, seen);
        return true;
      }
      low = result === "low";
      if (low) break;
    }
    this.left.add(requestId);
    if (!low) this.options.refused?.(requestId);
    return false;
  }

  /** The first started comes first: the last one gives way to it. */
  private async giveBackNext(seen: JobsSeen, figure: CpuFigure, uses: { ofJob: Map<string, number>; outside?: number }, at: number): Promise<void> {
    const next = seen.jobs.find(({ requestId }) => this.lowered.get(requestId)?.way.giveBack);
    if (!next || (figure.state !== "enough" && this.othersUse(next.requestId, figure, uses) >= asking(figure))) {
      this.enough = undefined;
      return;
    }
    const { requestId } = next;
    if (this.enough?.requestId !== requestId) this.enough = { requestId, since: at };
    if (at - this.enough.since < ENOUGH_FOR_MS * 2 ** (this.timesBack.get(requestId) ?? 0)) return;
    this.enough = undefined;
    await this.giveBack(requestId);
  }

  private async giveBack(requestId: string, tell = true): Promise<void> {
    const { way, lowered, processes } = this.lowered.get(requestId)!;
    if (!way.giveBack) return;
    if (!(await way.giveBack(requestId, processes))) return;
    this.lowered.delete(requestId);
    this.timesBack.set(requestId, (this.timesBack.get(requestId) ?? 0) + 1);
    if (tell) this.options.tell(requestId, { ...lowered, until: Date.now() });
  }
}

const asking = ({ cores }: CpuFigure) => Math.max(ASKING_LEAST, ASKING_PER_CORE * cores);

const canLower = ({ jobs, processesOf }: JobsSeen, requestId: string): boolean => {
  const { agentPids = [], mayLower } = jobs.find((job) => job.requestId === requestId)!;
  return mayLower === true && !processesOf(requestId).some(({ pid }) => agentPids.includes(pid));
};
