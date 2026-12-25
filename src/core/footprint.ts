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

/** The processes of a job in one sample, by pid: those of its group, and those that an earlier sample saw there. */
type Group = Map<number, ProcStat>;

interface Track {
  since: number;
  group: Group;
  cpu: GroupCpu;
  memoryBytes: number;
}

/** Where the samples are read, for tests to plant processes. */
export interface FootprintSources {
  procRoot?: string;
  now?: () => number;
  readStat?: (pid: number) => ProcStat | null;
}

export const footprintSupported = (platform: NodeJS.Platform = process.platform): boolean => platform === "linux";

export class FootprintSampler {
  private tracks = new Map<string, Track>();
  private readonly procRoot: string;
  private readonly now: () => number;
  private readonly readStat: (pid: number) => ProcStat | null;

  constructor({ procRoot = "/proc", now = () => performance.now(), readStat = (pid) => procStat(pid, procRoot) }: FootprintSources = {}) {
    this.procRoot = procRoot;
    this.now = now;
    this.readStat = readStat;
  }

  /** Reads the groups of `jobs`, forgets the others, and gives the footprint of the jobs followed long enough. */
  sample(jobs: SampledJob[]): Map<string, Footprint> {
    const tracks = new Map<string, Track>();
    const footprints = new Map<string, Footprint>();
    const groups = jobs.length ? this.readGroups(jobs) : undefined;
    const at = this.now();
    for (const { requestId } of jobs) {
      const group = groups?.get(requestId);
      let track = this.tracks.get(requestId);
      if (group) {
        track ??= { since: at, group, cpu: new GroupCpu(group), memoryBytes: 0 };
        track.cpu.update(group);
        track.group = group;
        track.memoryBytes = Math.max(track.memoryBytes, this.residentBytes(group));
        const span = at - track.since;
        if (span >= MIN_SPAN_MS) {
          const cores = track.cpu.usedTicks / TICKS_PER_SECOND / (span / 1000);
          footprints.set(requestId, { cores, memoryBytes: track.memoryBytes });
        }
      }
      if (track) tracks.set(requestId, track);
    }
    this.tracks = tracks;
    return footprints;
  }

  private readGroups(jobs: SampledJob[]): Map<string, Group> {
    const jobsOf = (pid: number, stat: ProcStat) =>
      jobs.filter(({ requestId, pgid }) => {
        const seen = this.tracks.get(requestId)?.group;
        return stat.pgid === pgid || (seen !== undefined && isIn(seen, pid, stat));
      });
    const found: [number, ProcStat][] = [];
    for (const pid of (processIds(this.procRoot) ?? []).map(Number)) {
      const stat = this.readStat(pid);
      if (stat && jobsOf(pid, stat).length) found.push([pid, stat]);
    }
    // Read again, each parent before its children: one reaped meanwhile is then missing, never counted twice.
    found.sort(([, a], [, b]) => Number(a.startTime) - Number(b.startTime));
    const groups = new Map<string, Group>();
    for (const [pid, { startTime }] of found) {
      const stat = this.readStat(pid);
      if (stat?.startTime !== startTime) continue;
      for (const { requestId } of jobsOf(pid, stat)) {
        const group = groups.get(requestId) ?? new Map();
        groups.set(requestId, group.set(pid, stat));
      }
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
  stat: ProcStat;
  /** Counted while descendants ran that ended since the sample before: due to come again in its reaped time, by the next sample at the latest. */
  dueTicks: number;
}

/**
 * The CPU time that a group used since its first sample: the rise of the own time of each process, and that of its
 * reaped time beyond what was counted of its descendants while they ran. A descendant whose time does not come by the
 * sample that follows was reaped by nobody of the group.
 */
class GroupCpu {
  usedTicks = 0;
  private processes: Map<number, ProcessCpu>;

  constructor(group: Group) {
    this.processes = new Map([...group].map(([pid, stat]) => [pid, { stat, dueTicks: 0 }]));
  }

  update(group: Group): void {
    const due = new Map<number, number>();
    for (const [pid, { stat, dueTicks }] of this.processes) {
      if (isIn(group, pid, stat)) continue;
      const heir = this.livingAncestor(group, stat);
      if (heir !== undefined) due.set(heir, (due.get(heir) ?? 0) + stat.ownTicks + stat.reapedTicks + dueTicks);
    }
    const processes = new Map<number, ProcessCpu>();
    for (const [pid, stat] of group) {
      const known = this.processes.get(pid);
      const before = known && isIn(group, pid, known.stat) ? known : undefined;
      const added = due.get(pid) ?? 0;
      const reaped = stat.reapedTicks - (before?.stat.reapedTicks ?? 0);
      const beyondDue = reaped - (before?.dueTicks ?? 0) - added;
      this.usedTicks += stat.ownTicks - (before?.stat.ownTicks ?? 0) + Math.max(0, beyondDue);
      processes.set(pid, { stat, dueTicks: Math.min(added, Math.max(0, -beyondDue)) });
    }
    this.processes = processes;
  }

  private livingAncestor(group: Group, { ppid }: ProcStat): number | undefined {
    const seen = new Set<number>();
    for (let pid = ppid; !seen.has(pid); ) {
      const parent = this.processes.get(pid)?.stat;
      if (!parent) return undefined;
      if (isIn(group, pid, parent)) return pid;
      seen.add(pid);
      pid = parent.ppid;
    }
    return undefined;
  }
}

const isIn = (group: Group, pid: number, { startTime }: ProcStat) => group.get(pid)?.startTime === startTime;
