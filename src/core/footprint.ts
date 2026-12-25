/**
 * Prototype, off by default: the CPU and the memory that the process group of each tracked job uses,
 * from samples of `/proc`. Linux only, for the stats only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Footprint } from "../shared/protocol.js";
import { processIds, procStat, type ProcStat } from "../shared/proc-stat.js";

/** `/proc` counts the CPU time in ticks of 10 ms, whatever the kernel's own: a shorter time says little. */
const TICKS_PER_SECOND = 100;
const MIN_SPAN_MS = 1_000;

export interface SampledJob {
  requestId: string;
  pgid: number;
}

/** The processes of a group in one sample, by pid. */
type Group = Map<number, ProcStat>;

interface Track {
  since: number;
  cpu: GroupCpu;
  memoryBytes: number;
}

/** Where the samples are read, for tests to plant processes. */
export interface FootprintSources {
  procRoot?: string;
  now?: () => number;
}

export const footprintSupported = (platform: NodeJS.Platform = process.platform): boolean => platform === "linux";

export class FootprintSampler {
  private tracks = new Map<string, Track>();
  private readonly procRoot: string;
  private readonly now: () => number;

  constructor({ procRoot = "/proc", now = () => performance.now() }: FootprintSources = {}) {
    this.procRoot = procRoot;
    this.now = now;
  }

  /** Reads the groups of `jobs`, forgets the others, and gives the footprint of the jobs followed long enough. */
  sample(jobs: SampledJob[]): Map<string, Footprint> {
    const tracks = new Map<string, Track>();
    const footprints = new Map<string, Footprint>();
    const groups = jobs.length ? this.readGroups(new Set(jobs.map(({ pgid }) => pgid))) : undefined;
    const at = this.now();
    for (const { requestId, pgid } of jobs) {
      const group = groups?.get(pgid);
      let track = this.tracks.get(requestId);
      if (group) {
        track ??= { since: at, cpu: new GroupCpu(group), memoryBytes: 0 };
        track.cpu.update(group);
        track.memoryBytes = Math.max(track.memoryBytes, this.residentBytes(group));
        const span = at - track.since;
        if (span >= MIN_SPAN_MS) {
          const cores = track.cpu.used() / TICKS_PER_SECOND / (span / 1000);
          footprints.set(requestId, { cores, memoryBytes: track.memoryBytes });
        }
      }
      if (track) tracks.set(requestId, track);
    }
    this.tracks = tracks;
    return footprints;
  }

  private readGroups(pgids: Set<number>): Map<number, Group> {
    const groups = new Map<number, Group>();
    for (const pid of processIds(this.procRoot) ?? []) {
      const stat = procStat(pid, this.procRoot);
      if (!stat || !pgids.has(stat.pgid)) continue;
      const group = groups.get(stat.pgid) ?? new Map();
      groups.set(stat.pgid, group.set(Number(pid), stat));
    }
    return groups;
  }

  /** Nothing for a process that has exited. */
  private residentBytes(group: Group): number {
    let kib = 0;
    for (const pid of group.keys()) {
      try {
        kib += Number(/^VmRSS:\s*(\d+) kB$/m.exec(readFileSync(join(this.procRoot, String(pid), "status"), "utf8"))?.[1] ?? 0);
      } catch {
        /* gone meanwhile */
      }
    }
    return kib * 1024;
  }
}

interface ProcessCpu {
  first: ProcStat;
  last: ProcStat;
  /** Counted already, for descendants that ended: their time comes again with that of the children it reaps. */
  inheritedTicks: number;
}

/**
 * The CPU time that a group used since its first sample. Each process counts for its own time, and for the time of
 * the children it reaped beyond what was counted while they ran. That holds for a child that nobody in the group
 * reaped, and for one that is reaped while a sample is taken.
 */
class GroupCpu {
  private processes: Map<number, ProcessCpu>;
  private endedTicks = 0;

  constructor(group: Group) {
    this.processes = new Map([...group].map(([pid, stat]) => [pid, { first: stat, last: stat, inheritedTicks: 0 }]));
  }

  update(group: Group): void {
    const isThere = (pid: number, { last }: ProcessCpu) => group.get(pid)?.startTime === last.startTime;
    for (const [pid, ended] of this.processes) {
      if (isThere(pid, ended)) continue;
      this.endedTicks += ticksOf(ended);
      const heir = this.ancestor(ended, isThere);
      if (heir) heir.inheritedTicks += ended.last.ownTicks + ended.last.reapedTicks;
    }
    const known = this.processes;
    this.processes = new Map();
    for (const [pid, stat] of group) {
      const before = known.get(pid);
      const same = before?.last.startTime === stat.startTime ? before : undefined;
      this.processes.set(pid, same ? { ...same, last: stat } : { first: { ...stat, ownTicks: 0, reapedTicks: 0 }, last: stat, inheritedTicks: 0 });
    }
  }

  used(): number {
    return [...this.processes.values()].reduce((sum, process) => sum + ticksOf(process), this.endedTicks);
  }

  /** The closest one that is still there. */
  private ancestor(process: ProcessCpu, isThere: (pid: number, process: ProcessCpu) => boolean): ProcessCpu | undefined {
    const seen = new Set<number>();
    for (let pid = process.last.ppid; !seen.has(pid); ) {
      const parent = this.processes.get(pid);
      if (!parent || isThere(pid, parent)) return parent;
      seen.add(pid);
      pid = parent.last.ppid;
    }
    return undefined;
  }
}

function ticksOf({ first, last, inheritedTicks }: ProcessCpu): number {
  return last.ownTicks - first.ownTicks + Math.max(0, last.reapedTicks - first.reapedTicks - inheritedTicks);
}
