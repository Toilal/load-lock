/**
 * Prototype, off by default: the CPU and the memory that the process group of each tracked job uses,
 * from samples of `/proc`. Linux only, for the stats only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Footprint } from "../shared/protocol.js";
import { processIds, procStat } from "../shared/proc-stat.js";

/** `/proc` counts the CPU time in ticks of 10 ms, whatever the kernel's own: a shorter time says little. */
const TICKS_PER_SECOND = 100;
const MIN_SPAN_MS = 1_000;

export interface SampledJob {
  requestId: string;
  pgid: number;
}

interface Track {
  since: number;
  /** What the processes there at the last sample had used, their reaped children included. */
  ticks: number;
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
        track ??= { since: at, ticks: group.ticks, usedTicks: 0, memoryBytes: 0 };
        // Lower when a process ended that nobody in the group reaped.
        track.usedTicks += Math.max(0, group.ticks - track.ticks);
        track.ticks = group.ticks;
        track.memoryBytes = Math.max(track.memoryBytes, group.memoryBytes);
        const span = at - track.since;
        if (span >= MIN_SPAN_MS) {
          footprints.set(requestId, { cores: track.usedTicks / TICKS_PER_SECOND / (span / 1000), memoryBytes: track.memoryBytes });
        }
      }
      if (track) tracks.set(requestId, track);
    }
    this.tracks = tracks;
    return footprints;
  }

  private readGroups(pgids: Set<number>): Map<number, { ticks: number; memoryBytes: number }> {
    const groups = new Map<number, { ticks: number; memoryBytes: number }>();
    for (const pid of processIds(this.procRoot) ?? []) {
      const stat = procStat(pid, this.procRoot);
      if (!stat || !pgids.has(stat.pgid)) continue;
      const group = groups.get(stat.pgid) ?? { ticks: 0, memoryBytes: 0 };
      group.ticks += stat.cpuTicks;
      group.memoryBytes += this.residentBytes(pid);
      groups.set(stat.pgid, group);
    }
    return groups;
  }

  /** None for a process that has exited. */
  private residentBytes(pid: string): number {
    try {
      return Number(/^VmRSS:\s*(\d+) kB$/m.exec(readFileSync(join(this.procRoot, pid, "status"), "utf8"))?.[1] ?? 0) * 1024;
    } catch {
      return 0;
    }
  }
}
