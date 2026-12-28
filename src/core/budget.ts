/**
 * What a pool whose mode is "auto" grants, from what the jobs are expected to need and what the machine has left.
 * The rule is in docs/ARCHITECTURE.md.
 */
import type { Forecast, WaitsFor } from "../shared/protocol.js";

/** Each forecast of memory is counted so many times. */
const MEMORY_MARGIN = 1.25;
/** The part of the memory of the machine that stays free. */
const MEMORY_KEPT_FREE = 0.1;
/** The jobs of a pool may be expected to use so many times the cores: a build takes all those it finds without needing them. */
const CORES_SHARED = 2;

export type Shortage = "memory" | "CPU" | "disk";

export interface MachineFigures {
  /** Those that the daemon may use, as the memory. */
  cores: number;
  memoryBytes: number;
  availableBytes: number;
  /** What the system says it is short of. */
  short: Shortage[];
  /** Whether the CPU is short is not known yet: two looks are needed. */
  cpuUnknown?: true;
}

/** Why the machine or the jobs give no figure, to end a sentence with "because". */
export interface Unmeasured {
  unmeasured: string;
}

/** What a job counts for. */
export interface Need {
  /** Undefined when nothing was learnt from runs of the job itself: it runs alone in its pool. */
  expected?: { memoryBytes: number; cores?: number };
  /** The memory it had when the machine was looked at. */
  usedBytes: number;
  /** It is in another pool: only its memory counts. */
  elsewhere?: true;
}

/** Of the job alone: neither a guess from others nor what a part of a run used counts. */
export function expectedOf(forecast: Forecast | undefined): Need["expected"] {
  if (forecast?.from !== "job" || forecast.partial || forecast.memoryBytes === undefined) return undefined;
  return { memoryBytes: forecast.memoryBytes, cores: forecast.cores };
}

const memoryOf = ({ expected, usedBytes }: Need): number => Math.max(usedBytes, (expected?.memoryBytes ?? 0) * MEMORY_MARGIN);

export type Obstacle = "alone" | "beside_unknown" | "memory" | "cores";

export class Budget {
  /** The memory that the jobs may have, that of the running ones included. */
  private readonly forJobs: number;

  /** `inUse`: the jobs that hold a permit or have an offer when the machine is looked at. */
  constructor(
    private readonly machine: MachineFigures,
    inUse: Need[],
  ) {
    this.forJobs = machine.availableBytes - machine.memoryBytes * MEMORY_KEPT_FREE + inUse.reduce((sum, { usedBytes }) => sum + usedBytes, 0);
  }

  /** What keeps `next` from starting beside `inUse`, a shortage of the machine aside. */
  obstacle(inUse: Need[], next: Need): Obstacle | undefined {
    const beside = inUse.filter(({ elsewhere }) => !elsewhere);
    if (!beside.length) return undefined;
    if (!next.expected) return "alone";
    if (beside.some(({ expected }) => !expected)) return "beside_unknown";
    if (memoryOf(next) + inUse.reduce((sum, need) => sum + memoryOf(need), 0) > this.forJobs) return "memory";
    return this.coresOf([...beside, next]) > this.machine.cores * CORES_SHARED ? "cores" : undefined;
  }

  /** Whether `next` is expected to need no more than `replaced`. */
  needsNoMore(next: Need, replaced: Need): boolean {
    if (!next.expected || !replaced.expected) return false;
    return next.expected.memoryBytes <= replaced.expected.memoryBytes && this.coresOf([next]) <= this.coresOf([replaced]);
  }

  /** What the jobs of a pool count for. */
  setAside(inUse: Need[]): { memoryBytes: number; cores: number } {
    return { memoryBytes: Math.round(inUse.reduce((sum, need) => sum + memoryOf(need), 0)), cores: this.coresOf(inUse) };
  }

  private coresOf(needs: Need[]): number {
    return needs.reduce((sum, { expected }) => sum + (expected?.cores ?? this.machine.cores), 0);
  }
}

const NO_COMMAND = " It was asked without its command: acquire it again with the same op key and the command to run, which tells what it needs.";

const OBSTACLES: Record<Obstacle, string> = {
  alone: "it runs alone in its pool, as what it needs is not known from runs of its own",
  beside_unknown: "a job runs alone in its pool, as what that one needs is not known",
  memory: "the memory it is expected to need does not fit in what the machine has left",
  cores: "the cores it is expected to need come on top of too many others",
};

const MISFITS: Record<Obstacle, string> = {
  ...OBSTACLES,
  alone: "it has to run alone in its pool, as what it needs is not known from runs of its own",
  beside_unknown: "a job beside it has to run alone in its pool, as what that one needs is not known",
};

/** Why a request keeps its turn for the command it had, and not for another one. It names no other job. */
export const turnNotFor = (why: Obstacle, turn: "permit" | "offer"): string =>
  `the request keeps its ${turn} for what it was first asked for: the new command does not fit beside the other jobs, because ${MISFITS[why]}. ` +
  "Run what the turn was given for, or acquire the new command under another op key, and give this turn back if you no longer need it";

/** What is told of a command that was started all the same. It names no other job. */
export const startedBesideOthers = (why: Obstacle): string =>
  `The permit was not given for this command, which does not fit beside the other jobs, because ${MISFITS[why]}. ` +
  "It runs, and counts for what it needs. Next time, acquire with the command that you will run.";

/** What a queued request is told. It names no other job. */
export function waitsFor(why: Obstacle | "turn" | Pick<MachineFigures, "short" | "cpuUnknown"> | Unmeasured, commandGiven: boolean): WaitsFor {
  const ask = commandGiven ? "" : NO_COMMAND;
  if (typeof why === "string") return { for: "job", why: `${why === "turn" ? "others are before it in the queue" : OBSTACLES[why]}.${ask}` };
  if ("unmeasured" in why) return { for: "job", why: `the fixed capacity of the pool applies, because ${why.unmeasured}.${ask}` };
  if (!why.short.length) return { for: "machine", why: `whether it is short of CPU is not known yet, and nothing starts beside another job meanwhile.${ask}` };
  const short = why.short.length > 1 ? `${why.short.slice(0, -1).join(", ")} and ${why.short.at(-1)}` : why.short[0];
  return { for: "machine", why: `it is short of ${short}, and nothing starts beside another job meanwhile.${ask}` };
}
