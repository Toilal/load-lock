/** Samples the jobs that the daemon names, and lowers them when the CPU runs short, in a thread of its own: neither ever holds the daemon. */
import { parentPort } from "node:worker_threads";
import type { Footprint, JobUse, Lowered } from "../shared/protocol.js";
import { FootprintSampler, type FollowedJob } from "./footprint.js";
import { cpuReader } from "./cpu-shortage.js";
import { Lowering, type LoweringOptions } from "./lowering.js";
import { waysOf } from "./lowering-ways.js";
import { processReader, type ProcessReader } from "./process-readers.js";

export interface Sampled {
  footprints: [requestId: string, Footprint, JobUse?][];
  /** Why this sample gives no figure. */
  failure?: string;
  /** Jobs that were lowered, or given back what they had. */
  lowered?: [requestId: string, Lowered][];
  /** Jobs that the system refused to lower. */
  refused?: string[];
}

/** What the daemon asks of this thread. */
export interface Followed {
  /** From the first started to the last. */
  jobs: FollowedJob[];
  /** Whether they may be lowered. */
  lower: boolean;
}

/** Between two samples, an eighth of the age of the youngest job: its last sample then covers most of it. */
const AGE_PART = 8;
const [SHORTEST_MS, LONGEST_MS] = [250, 2_000];
const AFTER_FAILURE_MS = 10_000;
/** How many samples in a row come at once, after a job was lowered or while it starts processes that were missed. */
const MOST_AT_ONCE = 5;
/** The first readings of a job cost more than the next ones: each job lets this much of the share be spent ahead, and at least so much CPU time. */
const AHEAD_MS = 30_000;
const LEAST_AHEAD_MS = 120;

/** Spaces the samples out, so that they take no more than `share` of the time. */
export class Pace {
  private creditMs: number;
  private at = 0;

  constructor(private readonly share: number) {
    this.creditMs = this.aheadMs();
  }

  private aheadMs(): number {
    return Math.max(LEAST_AHEAD_MS, this.share * AHEAD_MS);
  }

  jobStarted(): void {
    this.creditMs = this.aheadMs();
  }

  /** How long to wait after a sample that ended at `now` and took `tookMs`, for a youngest job of `ageMs`. */
  delayMs(now: number, tookMs: number, ageMs: number): number {
    this.creditMs = Math.min(this.aheadMs(), this.creditMs + (now - this.at) * this.share) - tookMs;
    this.at = now;
    return Math.max(Math.min(Math.max(ageMs / AGE_PART, SHORTEST_MS), LONGEST_MS), -this.creditMs / this.share);
  }
}

export function followJobs(reader: ProcessReader, send: (sampled: Sampled) => void, { cpu, ways, now }: Pick<LoweringOptions, "cpu" | "ways" | "now"> = { cpu: cpuReader(), ways: waysOf() }): (followed: Followed) => void {
  const sampler = new FootprintSampler(reader);
  const lowering = new Lowering({
    cpu,
    ways,
    now,
    tell: (...lowered) => send({ footprints: [], lowered: [lowered] }),
    refused: (requestId) => send({ footprints: [], refused: [requestId] }),
  });
  let lower = false;
  let atOnce = 0;
  const pace = new Pace(reader.share);
  const since = new Map<string, number>();
  let jobs: FollowedJob[] = [];
  let timer: NodeJS.Timeout | undefined;
  let sampling = false;
  let changed = false;
  let spent = reader.spentMs?.() ?? 0;

  const sample = async () => {
    sampling = true;
    changed = false;
    const sampled = jobs;
    const start = performance.now();
    let delay = AFTER_FAILURE_MS;
    try {
      const footprints = [...(await sampler.sample(sampled))].map(([requestId, footprint]): Sampled["footprints"][number] => [requestId, footprint, sampler.uses.get(requestId)]);
      const end = performance.now();
      const total = reader.spentMs?.();
      delay = pace.delayMs(end, total === undefined ? end - start : total - spent, end - Math.max(...sampled.map(({ requestId }) => since.get(requestId)!)));
      spent = total ?? 0;
      if (sampled.length) send({ footprints });
      const processesOf = (id: string) => sampler.processesOf(id);
      if (!lower) await lowering.stop({ jobs: sampled, processesOf });
      const again = lower && (await lowering.look({ jobs: sampled, processesOf, usedMs: (id) => sampler.usedMs(id), outsideMs: sampler.outsideMs }));
      atOnce = again && atOnce < MOST_AT_ONCE ? atOnce + 1 : 0;
      if (atOnce) delay = 0;
    } catch (err) {
      lowering.missed();
      send({ footprints: [], failure: (err as Error).message });
    }
    sampling = false;
    if (changed) void sample();
    else if (jobs.length) timer = setTimeout(() => void sample(), delay);
  };

  return ({ jobs: next, lower: mayLower }) => {
    lower = mayLower;
    const now = performance.now();
    for (const { requestId } of next) {
      if (since.has(requestId)) continue;
      since.set(requestId, now);
      pace.jobStarted();
    }
    for (const requestId of since.keys()) if (!next.some((job) => job.requestId === requestId)) since.delete(requestId);
    jobs = next;
    changed = true;
    if (sampling) return;
    clearTimeout(timer);
    void sample();
  };
}

if (parentPort) {
  const port = parentPort;
  const follow = followJobs(processReader(), (sampled) => port.postMessage(sampled));
  port.on("message", follow);
}
