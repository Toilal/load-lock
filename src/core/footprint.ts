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
  group: Group;
  usedTicks: number;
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
        track ??= { since: at, group, usedTicks: 0, memoryBytes: 0 };
        track.usedTicks += ticksBetween(track.group, group);
        track.group = group;
        track.memoryBytes = Math.max(track.memoryBytes, this.residentBytes(group));
        const span = at - track.since;
        if (span >= MIN_SPAN_MS) {
          const cores = Math.max(0, track.usedTicks) / TICKS_PER_SECOND / (span / 1000);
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

/**
 * The CPU time that a group used from one sample to the next. The time of a process that was reaped goes to its
 * parent, so the total of the group stays right, except for a process that nobody in the group can reap: what it
 * had used stays counted. A sample taken while one is reaped may count it twice or not at all, and give a negative
 * time: the next sample makes up for it.
 */
function ticksBetween(before: Group, after: Group): number {
  const total = (group: Group) => [...group.values()].reduce((sum, { cpuTicks }) => sum + cpuTicks, 0);
  const lost = [...before].filter(([pid, stat]) => !isIn(after, pid, stat) && !hasAncestorIn(after, before, stat));
  return total(after) - total(before) + total(new Map(lost));
}

const isIn = (group: Group, pid: number, { startTime }: ProcStat) => group.get(pid)?.startTime === startTime;

function hasAncestorIn(after: Group, before: Group, { ppid }: ProcStat): boolean {
  const seen = new Set<number>();
  for (let pid = ppid; !seen.has(pid); ) {
    const parent = before.get(pid);
    if (!parent) return false;
    if (isIn(after, pid, parent)) return true;
    seen.add(pid);
    pid = parent.ppid;
  }
  return false;
}
