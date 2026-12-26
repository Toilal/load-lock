/**
 * The CPU and the memory that each tracked job uses, from samples of its processes: those that descend from its
 * command, those of its process group, and those that carry its mark. For the stats and the forecasts.
 */
import type { Footprint, JobUse, Lowered } from "../shared/protocol.js";
import type { JobProcess, ProcessReader } from "./process-readers.js";

/** The CPU times are counted by 10 ms at best: a shorter time says little. */
const MIN_SPAN_MS = 1_000;

/** The same in every thread, and never set back. */
export const monotonicEpochMs = (): number => performance.timeOrigin + performance.now();

export interface FollowedJob {
  requestId: string;
  pid: number;
  pgid?: number;
  /** See shared/job-mark.ts. */
  mark?: string;
  /** When load-lock started its command, epoch ms: what it used before its first sample counts. Absent for a process that ran before. */
  startedAt?: number;
  /** The agents known: a job that holds one of them is never lowered. */
  agentPids?: number[];
  /** See JournalEntry. */
  mayLower?: boolean;
  /** As the daemon was last told. */
  lowered?: Lowered;
}

/** The processes of a job in one sample, by pid. */
type Group = Map<number, JobProcess>;

interface Track {
  since: number;
  /** When its command started, from the first sample that saw it. */
  rootStart?: number;
  group: Group;
  cpu: GroupCpu;
  memoryBytes: number;
  sampled?: { at: number; usedMs: number };
  memoryOf: (processes: JobProcess[]) => number;
}

const addedUp = (processes: JobProcess[]) => processes.reduce((total, { memory = 0 }) => total + memory, 0);

export class FootprintSampler {
  /** What each job used at its last sample. */
  readonly uses = new Map<string, JobUse>();
  /** The CPU time of the processes of no job since the first sample; undefined when the reader does not list them all. */
  outsideMs: number | undefined;
  private tracks = new Map<string, Track>();
  private listed = new Map<number, JobProcess>();

  constructor(
    private readonly reader: ProcessReader,
    private readonly now: () => number = monotonicEpochMs,
  ) {}

  /** Reads the processes of `jobs`, forgets the others, and gives the footprint of the jobs followed long enough. */
  async sample(jobs: FollowedJob[]): Promise<Map<string, Footprint>> {
    const footprints = new Map<string, Footprint>();
    for (const requestId of this.tracks.keys()) {
      if (jobs.some((job) => job.requestId === requestId)) continue;
      this.tracks.delete(requestId);
      this.uses.delete(requestId);
    }
    if (jobs.length === 0) {
      this.reader.close?.();
      this.listed.clear();
      return footprints;
    }
    const groups = await this.readGroups(jobs);
    const at = this.now();
    for (const { requestId, pid, startedAt } of jobs) {
      const group = groups.get(requestId)!;
      let track = this.tracks.get(requestId);
      if (group.size === 0 && !track) continue;
      if (!track) {
        track = { since: startedAt ?? at, group, cpu: new GroupCpu(startedAt === undefined ? group : new Map()), memoryBytes: 0, memoryOf: this.reader.memoryOfJob?.() ?? addedUp };
        this.tracks.set(requestId, track);
      }
      if (group.size === 0) continue;
      track.rootStart ??= group.get(pid)?.start;
      track.cpu.update(group);
      track.group = group;
      const memoryBytes = track.memoryOf([...group.values()]);
      track.memoryBytes = Math.max(track.memoryBytes, memoryBytes);
      const { at: before, usedMs } = track.sampled ?? { at: track.since, usedMs: 0 };
      if (at > before) this.uses.set(requestId, { cores: Math.max(0, track.cpu.usedMs - usedMs) / (at - before), memoryBytes });
      track.sampled = { at, usedMs: track.cpu.usedMs };
      const sampledMs = at - track.since;
      if (sampledMs < MIN_SPAN_MS) continue;
      footprints.set(requestId, { cores: track.cpu.usedMs / sampledMs, sampledMs: Math.round(sampledMs), memoryBytes: track.memoryBytes, memory: this.reader.memory });
    }
    return footprints;
  }

  /** Of a job, at the last sample. */
  processesOf(requestId: string): JobProcess[] {
    return [...(this.tracks.get(requestId)?.group.values() ?? [])];
  }

  /** The CPU time of a job since it is followed. */
  usedMs(requestId: string): number {
    return this.tracks.get(requestId)?.cpu.usedMs ?? 0;
  }

  private countOutside(read: JobProcess[], groups: Map<string, Group>): void {
    if (!this.reader.listsAll) return;
    const inJobs = new Set([...groups.values()].flatMap((group) => [...group.keys()]));
    this.outsideMs ??= 0;
    for (const process of read) if (!inJobs.has(process.pid) && isIn(this.listed, process)) this.outsideMs += process.ownMs - this.listed.get(process.pid)!.ownMs;
    this.listed = new Map(read.map((process) => [process.pid, process]));
  }

  private async readGroups(jobs: FollowedJob[]): Promise<Map<string, Group>> {
    const inJob = (pid: number) => [...this.tracks.values()].some(({ group }) => group.has(pid));
    const afresh = jobs.some(({ requestId }) => !this.tracks.has(requestId));
    // A command of a job may have started this daemon, which is of no job.
    const read = (await this.reader.read(inJob, afresh)).filter(({ pid }) => pid !== process.pid);
    const marks = this.marksOf(afresh ? read : read.filter(({ pid }) => !inJob(pid)), jobs);
    const children = new Map<number, JobProcess[]>();
    for (const process of read) {
      const siblings = children.get(process.ppid);
      if (siblings) siblings.push(process);
      else children.set(process.ppid, [process]);
    }

    const groups = new Map<string, Group>();
    for (const job of jobs) {
      const group: Group = new Map();
      const add = (process: JobProcess) => {
        if (group.has(process.pid)) return;
        group.set(process.pid, process);
        // An older "child" had another parent, whose pid was given again.
        for (const child of children.get(process.pid) ?? []) if (child.start >= process.start) add(child);
      };
      read.filter((process) => this.isOf(job, process, marks)).forEach(add);
      groups.set(job.requestId, this.reader.again ? this.readAgain(group) : group);
    }
    this.countOutside(read, groups);
    return groups;
  }

  /** Whether a process is of the job by itself, whatever its parent. */
  private isOf({ requestId, pid, pgid, mark }: FollowedJob, process: JobProcess, marks: Map<number, string>): boolean {
    const track = this.tracks.get(requestId);
    return (
      (process.pid === pid && (track?.rootStart ?? process.start) === process.start) ||
      (pgid !== undefined && process.pgid === pgid) ||
      (track !== undefined && isIn(track.group, process)) ||
      (mark !== undefined && marks.get(process.pid) === mark)
    );
  }

  /** The marks of the processes that are not older than all the marked jobs. */
  private marksOf(read: JobProcess[], jobs: FollowedJob[]): Map<number, string> {
    const marks = new Map<number, string>();
    if (!this.reader.markOf) return marks;
    const starts = jobs.flatMap(({ requestId, pid, mark }) => (mark ? [this.tracks.get(requestId)?.rootStart ?? read.find((p) => p.pid === pid)?.start ?? 0] : []));
    const oldest = Math.min(...starts);
    for (const { pid, start } of read) {
      const mark = start >= oldest ? this.reader.markOf(pid) : undefined;
      if (mark) marks.set(pid, mark);
    }
    return marks;
  }

  /** Each parent before its children: one reaped meanwhile is then missing, never counted twice. */
  private readAgain(group: Group): Group {
    const again: Group = new Map();
    for (const { pid, start } of [...group.values()].sort((a, b) => a.start - b.start)) {
      const process = this.reader.again!(pid);
      if (process?.start === start) again.set(pid, process);
    }
    return again;
  }
}

interface ProcessCpu {
  process: JobProcess;
  /** Counted while descendants ran that ended since the sample before: due to come again in its reaped time, by the next sample at the latest. */
  dueMs: number;
}

/**
 * The CPU time that a job used since it is followed: the rise of the own time of each process, and that of its
 * reaped time beyond what was counted of its descendants while they ran. A descendant whose time does not come by the
 * sample that follows was reaped by nobody of the job.
 */
class GroupCpu {
  usedMs = 0;
  private processes: Map<number, ProcessCpu>;

  /** What the processes of `counted` used until now is left out. */
  constructor(counted: Group) {
    this.processes = new Map([...counted].map(([pid, process]) => [pid, { process, dueMs: 0 }]));
  }

  update(group: Group): void {
    const due = new Map<number, number>();
    for (const [pid, { process, dueMs }] of this.processes) {
      if (isIn(group, process)) continue;
      const heir = this.livingAncestor(group, process);
      if (heir !== undefined) due.set(heir, (due.get(heir) ?? 0) + process.ownMs + process.reapedMs + dueMs);
    }
    const processes = new Map<number, ProcessCpu>();
    for (const [pid, process] of group) {
      const known = this.processes.get(pid);
      const before = known && isIn(group, known.process) ? known : undefined;
      const added = due.get(pid) ?? 0;
      const reaped = process.reapedMs - (before?.process.reapedMs ?? 0);
      const beyondDue = reaped - (before?.dueMs ?? 0) - added;
      this.usedMs += process.ownMs - (before?.process.ownMs ?? 0) + Math.max(0, beyondDue);
      processes.set(pid, { process, dueMs: Math.min(added, Math.max(0, -beyondDue)) });
    }
    this.processes = processes;
  }

  private livingAncestor(group: Group, { ppid }: JobProcess): number | undefined {
    const seen = new Set<number>();
    for (let pid = ppid; !seen.has(pid); ) {
      const parent = this.processes.get(pid)?.process;
      if (!parent) return undefined;
      if (isIn(group, parent)) return pid;
      seen.add(pid);
      pid = parent.ppid;
    }
    return undefined;
  }
}

const isIn = (group: Group, { pid, start }: JobProcess) => group.get(pid)?.start === start;
