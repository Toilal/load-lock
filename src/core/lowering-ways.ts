/** The ways to make a job give way to the rest of the machine: a systemd scope with a low CPU weight, and the priority of its processes. */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { JOB_MARK_ENV } from "../shared/job-mark.js";
import type { LoweredHow } from "../shared/protocol.js";
import { procStat } from "../shared/proc-stat.js";
import type { JobProcess } from "./process-readers.js";

export interface Way {
  readonly how: LoweredHow;
  /**
   * False when the job cannot be lowered this way; `low` when it already gives way as much; `unsure` when it may still
   * get lowered, as isLowered() then tells, so that no other way is to be added.
   */
  lower(requestId: string, processes: JobProcess[]): Promise<boolean | "low" | "unsure">;
  /** Lowers the processes that came since: how many were, and those that this way does not reach. */
  keep(requestId: string, processes: JobProcess[]): { changed: number; beyond: JobProcess[] };
  /** Absent where the system refuses the way back. False when it did not work this time. */
  giveBack?(requestId: string, processes: JobProcess[]): Promise<boolean>;
  /** Whether the job is still lowered from before this thread started. */
  isLowered?(requestId: string): boolean;
  forget(requestId: string): void;
}

/** The processes already seen to, by pid and start time. */
class Seen {
  private byJob = new Map<string, Map<number, number>>();

  /** Those of `processes` not seen before; the ones that ended are forgotten. */
  fresh(requestId: string, processes: JobProcess[]): JobProcess[] {
    const before = this.byJob.get(requestId);
    this.byJob.set(requestId, new Map(processes.map(({ pid, start }) => [pid, start])));
    return processes.filter(({ pid, start }) => before?.get(pid) !== start);
  }

  forget(requestId: string): void {
    this.byJob.delete(requestId);
  }
}

// ----------------------------------------------------------------- own scope

export const LOW_WEIGHT = 10;
const FULL_WEIGHT = 100;
/** How systemd writes "infinity". */
const NO_LIMIT = String(2n ** 64n - 1n);
/** What a call to systemd may take before it is given up. */
const CALL_TIMEOUT_MS = 5_000;
/** How long systemd may take to move the first process once it accepted to. */
const MOVE_TIMEOUT_MS = 2_000;

export interface ScopeSources {
  procRoot?: string;
  cgroupRoot?: string;
  uid?: number;
  /** Runs `busctl` with these arguments and gives its output. */
  busctl?: (args: string[]) => Promise<string>;
}

const MANAGER = ["org.freedesktop.systemd1", "/org/freedesktop/systemd1", "org.freedesktop.systemd1.Manager"];

function runBusctl(args: string[]): Promise<string> {
  // A harness may start the daemon without the variable that tells where the bus is, and a job with its mark.
  const env = { XDG_RUNTIME_DIR: `/run/user/${process.getuid?.()}`, ...process.env, LC_ALL: "C", [JOB_MARK_ENV]: undefined };
  return new Promise((resolve, reject) => {
    execFile("busctl", ["--user", "--timeout=4", ...args], { env, timeout: CALL_TIMEOUT_MS, killSignal: "SIGKILL" }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** Set on a group, each of these keeps or shares something that a process moved elsewhere would escape. */
const LIMITS: [file: string, unset: RegExp][] = [
  ["memory.max", /^max$/],
  ["memory.high", /^max$/],
  ["memory.swap.max", /^max$/],
  ["memory.swap.high", /^max$/],
  ["memory.zswap.max", /^max$/],
  ["memory.min", /^0$/],
  ["memory.low", /^0$/],
  ["cpu.max", /^max\b/],
  ["cpu.uclamp.max", /^max$/],
  ["cpuset.cpus", /^$/],
  ["cpuset.mems", /^$/],
  ["io.max", /^$/],
];

/**
 * A scope for the job, made by the systemd of the user. The CPU is shared evenly between the groups of terminals
 * whatever the nice values: only a weight makes one give way to another.
 */
export class OwnScope implements Way {
  readonly how = "cpu_weight";
  private readonly procRoot: string;
  private readonly cgroupRoot: string;
  private readonly busctl: (args: string[]) => Promise<string>;
  /** The group of the systemd of the user, below which it moves processes. */
  private readonly manager: string;
  /** Where each job was before its scope. */
  private homes = new Map<string, string>();
  private seen = new Seen();

  constructor({ procRoot = "/proc", cgroupRoot = "/sys/fs/cgroup", uid = process.getuid?.() ?? 0, busctl = runBusctl }: ScopeSources = {}) {
    this.procRoot = procRoot;
    this.cgroupRoot = cgroupRoot;
    this.busctl = busctl;
    this.manager = `/user.slice/user-${uid}.slice/user@${uid}.service`;
  }

  async lower(requestId: string, processes: JobProcess[]): Promise<boolean | "low" | "unsure"> {
    if (!/^[\w-]+$/.test(requestId)) return false;
    const [first] = processes.filter((process) => this.runs(process)).sort((a, b) => a.start - b.start);
    const home = first && this.groupOf(first.pid);
    const scope = this.scopeOf(requestId);
    if (!home || !this.read(this.manager, "cgroup.controllers")?.split(" ").includes("cpu")) return false;
    try {
      if (home === scope) await this.setWeight(requestId, LOW_WEIGHT);
      else {
        if (!this.isPlainUnit(home)) return false;
        const weight = Number(this.read(home, "cpu.weight"));
        if (weight <= LOW_WEIGHT) return "low";
        if (!(await this.mayLeave(home, processes))) return false;
        const properties = [
          ["PIDs", "au", "1", String(first.pid)],
          ["CPUWeight", "t", String(LOW_WEIGHT)],
          ["TasksMax", "t", this.tasksOf(home)],
          // Lets the daemon move the rest of the job itself, and leaves its other processes alone when one runs out of memory.
          ["Delegate", "b", "true"],
          ["CollectMode", "s", "inactive-or-failed"],
          ["Description", "s", "load-lock: a job that gives way while the machine is short of CPU"],
        ];
        this.homes.set(requestId, home);
        await this.busctl(["call", ...MANAGER, "StartTransientUnit", "ssa(sv)a(sa(sv))", unitOf(requestId), "fail", String(properties.length), ...properties.flat(), "0"]);
        if (!(await this.arrives(first.pid, requestId))) return "unsure";
      }
    } catch (err) {
      // systemd may do later what it did not answer in time, or have done it when it says that the unit exists.
      const late = /timed out|already loaded|already exists/i.test(String(err)) || (err as { killed?: boolean }).killed === true;
      return late || home === scope || !this.runs(first) ? "unsure" : false;
    }
    return true;
  }

  keep(requestId: string, processes: JobProcess[]) {
    const scope = this.scopeOf(requestId);
    const home = this.homes.get(requestId);
    const beyond: JobProcess[] = [];
    let changed = 0;
    // Parents first: what they fork from then on is born in the scope.
    for (const process of this.seen.fresh(requestId, processes).sort((a, b) => a.start - b.start)) {
      const group = this.groupOf(process.pid);
      if (!group || group === scope || group.startsWith(`${scope}/`) || isOurs(group)) continue;
      if (group === home && this.move(process, scope)) changed++;
      else if (group !== home) beyond.push(process);
    }
    return { changed, beyond };
  }

  async giveBack(requestId: string): Promise<boolean> {
    // Gone with its last process.
    if (!existsSync(this.path(this.scopeOf(requestId)))) return true;
    return this.setWeight(requestId, FULL_WEIGHT).then(() => true, () => !this.isLowered(requestId));
  }

  isLowered(requestId: string): boolean {
    const weight = this.read(this.scopeOf(requestId), "cpu.weight");
    return weight !== undefined && Number(weight) <= LOW_WEIGHT;
  }

  forget(requestId: string): void {
    this.homes.delete(requestId);
    this.seen.forget(requestId);
  }

  private scopeOf(requestId: string): string {
    return `${this.manager}/app.slice/${unitOf(requestId)}`;
  }

  private async setWeight(requestId: string, weight: number): Promise<void> {
    await this.busctl(["call", ...MANAGER, "SetUnitProperties", "sba(sv)", unitOf(requestId), "true", "1", "CPUWeight", "t", String(weight)]);
  }

  /** Whether a group is that of a unit of the user, and not one that a container or a program made inside. */
  private isPlainUnit(group: string): boolean {
    if (!group.startsWith(`${this.manager}/`)) return false;
    const names = group.slice(this.manager.length + 1).split("/");
    return /\.(scope|service)$/.test(names.pop()!) && names.every((name) => name.endsWith(".slice"));
  }

  /** Whether moving the job out of `home` takes nothing from what was set there, nor from the unit itself, which ends once empty. */
  private async mayLeave(home: string, processes: JobProcess[]): Promise<boolean> {
    const own = new Set(processes.map(({ pid }) => String(pid)));
    const members = this.read(home, "cgroup.procs")?.split("\n").filter(Boolean) ?? [];
    if (members.every((pid) => own.has(pid))) return false;
    const mostTasks = Number(/^t (\d+)$/m.exec(await this.busctl(["get-property", ...MANAGER, "DefaultTasksMax"]))?.[1]);
    const names = home.slice(this.manager.length + 1).split("/");
    const levels = names.map((_, i) => `${this.manager}/${names.slice(0, i + 1).join("/")}`).filter((level) => level !== `${this.manager}/app.slice`);
    return levels.every((level) => {
      const tasks = this.read(level, "pids.max") ?? "max";
      const weight = this.read(level, "cpu.weight") ?? String(FULL_WEIGHT);
      const limited = LIMITS.some(([file, unset]) => {
        const value = this.read(level, file);
        return value !== undefined && !unset.test(value);
      });
      return !limited && Number(weight) === FULL_WEIGHT && (tasks === "max" || Number(tasks) >= mostTasks);
    });
  }

  /** The most tasks a group may have, as systemd writes it. */
  private tasksOf(group: string): string {
    const most = this.read(group, "pids.max") ?? "max";
    return most === "max" ? NO_LIMIT : most;
  }

  private async arrives(pid: number, requestId: string): Promise<boolean> {
    const scope = this.scopeOf(requestId);
    for (const until = performance.now() + MOVE_TIMEOUT_MS; performance.now() < until; await new Promise((resolve) => setTimeout(resolve, 20))) {
      if (this.groupOf(pid) === scope) return true;
      if (!existsSync(join(this.procRoot, String(pid)))) return false;
    }
    return false;
  }

  private move(process: JobProcess, scope: string): boolean {
    if (!this.runs(process)) return false;
    try {
      appendFileSync(join(this.path(scope), "cgroup.procs"), `${process.pid}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Whether the pid still is that of this process. */
  private runs({ pid, start }: JobProcess): boolean {
    return Number(procStat(pid, this.procRoot)?.startTime) === start;
  }

  private groupOf(pid: number): string | undefined {
    try {
      return /^0::(\/.*)$/m.exec(readFileSync(join(this.procRoot, String(pid), "cgroup"), "utf8"))?.[1];
    } catch {
      return undefined;
    }
  }

  private path(group: string): string {
    return join(this.cgroupRoot, group);
  }

  private read(group: string, file: string): string | undefined {
    try {
      return readFileSync(join(this.path(group), file), "utf8").trim();
    } catch {
      return undefined;
    }
  }
}

const unitOf = (requestId: string) => `load-lock-${requestId}.scope`;
const isOurs = (group: string) => /\/load-lock-req_\w+\.scope(\/|$)/.test(group);

// ------------------------------------------------------------------ priority

/** Below normal for `os.setPriority()`, on every system. */
export const LOW_PRIORITY = os.constants.priority.PRIORITY_BELOW_NORMAL;
/** A process that keeps making threads is left to the next look. */
const MOST_PASSES = 5;

export interface PrioritySources {
  platform?: NodeJS.Platform;
  procRoot?: string;
  priorities?: Pick<typeof os, "getPriority" | "setPriority">;
}

export class LowPriority implements Way {
  readonly how: LoweredHow;
  readonly giveBack?: Way["giveBack"];
  private readonly platform: NodeJS.Platform;
  private readonly procRoot: string;
  private readonly priorities: Pick<typeof os, "getPriority" | "setPriority">;
  private seen = new Seen();
  /** By job, what each process had when the job was lowered; those that came since had none of their own. */
  private before = new Map<string, Map<number, { start: number; priority: number }>>();

  constructor({ platform = process.platform, procRoot = "/proc", priorities = os }: PrioritySources = {}) {
    this.platform = platform;
    this.procRoot = procRoot;
    this.priorities = priorities;
    this.how = platform === "win32" ? "priority_class" : "nice";
    if (platform === "win32") {
      this.giveBack = async (requestId, processes) => {
        for (const { pid, start } of processes) {
          const had = this.before.get(requestId)?.get(pid);
          this.raise(pid, had?.start === start ? had.priority : os.constants.priority.PRIORITY_NORMAL);
        }
        return true;
      };
    }
  }

  async lower(requestId: string, processes: JobProcess[]): Promise<boolean | "low"> {
    this.before.set(requestId, new Map(processes.map(({ pid, start }) => [pid, { start, priority: this.priorityOf(pid) }])));
    const states = processes.map((process) => this.lowerProcess(process));
    this.seen.fresh(requestId, processes);
    if (states.includes("changed")) return true;
    return states.includes("low") ? "low" : false;
  }

  keep(requestId: string, processes: JobProcess[]) {
    const changed = this.seen.fresh(requestId, processes).filter((process) => this.lowerProcess(process) === "changed").length;
    return { changed, beyond: [] };
  }

  forget(requestId: string): void {
    this.seen.forget(requestId);
    this.before.delete(requestId);
  }

  private lowerProcess(process: JobProcess): "changed" | "low" | "refused" {
    if (this.platform !== "linux") return this.lowerOne(process.pid);
    let state: "changed" | "low" | "refused" = "refused";
    // On Linux each thread has its own priority, which the threads and processes it starts take.
    for (let pass = 0; pass < MOST_PASSES; pass++) {
      if (Number(procStat(process.pid, this.procRoot)?.startTime) !== process.start) return state;
      const states = this.threadsOf(process.pid).map((thread) => this.lowerOne(thread));
      if (!states.includes("changed")) return state === "changed" ? state : states.includes("low") ? "low" : "refused";
      state = "changed";
    }
    return state;
  }

  private threadsOf(pid: number): number[] {
    try {
      return readdirSync(join(this.procRoot, String(pid), "task")).map(Number);
    } catch {
      return [];
    }
  }

  private lowerOne(id: number): "changed" | "low" | "refused" {
    try {
      if (this.priorities.getPriority(id) >= LOW_PRIORITY) return "low";
      this.priorities.setPriority(id, LOW_PRIORITY);
      return "changed";
    } catch {
      return "refused";
    }
  }

  private priorityOf(pid: number): number {
    try {
      return this.priorities.getPriority(pid);
    } catch {
      return os.constants.priority.PRIORITY_NORMAL;
    }
  }

  private raise(pid: number, priority: number): void {
    try {
      if (this.priorities.getPriority(pid) === LOW_PRIORITY) this.priorities.setPriority(pid, priority);
    } catch {
      /* gone, or not ours */
    }
  }
}

/** The best way first. */
export const waysOf = (platform: NodeJS.Platform = process.platform): Way[] => [...(platform === "linux" ? [new OwnScope()] : []), new LowPriority({ platform })];
