/**
 * Machine resource inspection: CPUs, memory, cgroup v1/v2 limits, load.
 *
 * Design note (spec): "Report CPU + memory incl. cgroup/container limits;
 * don't assume 2 cores = 2 jobs." `effectiveCores` and `effectiveLimitBytes`
 * are the honest numbers agents should reason with; the `suggestion` string
 * is advisory only — nothing here configures the lock automatically.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { CpuInfo, InspectResult, MemInfo, MachineConfig, PoolConfig } from "../shared/protocol.js";

/** Where the figures are read, for tests to plant a machine. */
export interface MachineSources {
  /** The cgroup file system. */
  root?: string;
  /** The file that gives the cgroup of the process. */
  procCgroup?: string;
  /** The NUMA nodes, where the kernel tells the memory of the host, in a container too. */
  memoryNodes?: string;
  os?: Pick<typeof os, "cpus" | "availableParallelism" | "loadavg" | "totalmem" | "freemem">;
  platform?: NodeJS.Platform;
  /** The output of `vm_stat`, asked on macOS only. */
  vmStat?: () => string | undefined;
  cpuUse?: Pick<CpuUse, "lastMinute" | "container">;
}

function readIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

function parseUint(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function cgroupVersion(root: string): "v2" | "v1" | "none" {
  if (readIfExists(join(root, "cgroup.controllers")) !== undefined) return "v2";
  if (readIfExists(join(root, "cpu/cpu.cfs_quota_us")) !== undefined) return "v1";
  return "none";
}

/** The path of the process in the hierarchy of a v1 controller, or in that of v2 (`""`), as `/proc/self/cgroup` gives it. */
function ownCgroup(procCgroup: string | undefined, controller: "" | "cpu" | "memory"): string | undefined {
  for (const line of procCgroup?.split("\n") ?? []) {
    const [, controllers, path] = /^\d+:([^:]*):(\/.*)$/.exec(line) ?? [];
    if (controllers?.split(",").includes(controller)) return path;
  }
  return undefined;
}

/**
 * The directories whose limits apply to the process, from the root of the hierarchy down to its own cgroup.
 * The root alone when the path is not one of this mount: in a container it may name a cgroup of the host,
 * or start with `/..` when the cgroup is outside the namespace.
 */
function cgroupLevels(hierarchy: string, path: string | undefined): string[] {
  const names = path?.split("/").filter(Boolean) ?? [];
  if (names.includes("..") || !existsSync(join(hierarchy, ...names))) return [hierarchy];
  return [hierarchy, ...names.map((_, i) => join(hierarchy, ...names.slice(0, i + 1)))];
}

/** The level with the lowest limit; the outermost of equals, whose usage includes that of the others. */
function tightest<T>(levels: T[], limit: (level: T) => number | null): T {
  return levels.reduce((best, level) => ((limit(level) ?? Infinity) < (limit(best) ?? Infinity) ? level : best));
}

interface CpuLimit {
  quota: number | null;
  period: number | null;
}

function cpuLimitV2(dir: string): CpuLimit {
  // "max 100000" or "200000 100000"
  const s = readIfExists(join(dir, "cpu.max"));
  if (!s) return { quota: null, period: null };
  const [q, p] = s.split(/\s+/);
  const period = parseUint(p);
  return q === "max" ? { quota: null, period } : { quota: parseUint(q), period: period ?? 100_000 };
}

function cpuLimitV1(dir: string): CpuLimit {
  return {
    quota: parseUint(readIfExists(join(dir, "cpu.cfs_quota_us"))) || null,
    period: parseUint(readIfExists(join(dir, "cpu.cfs_period_us"))),
  };
}

/** The share of the last minute, in %, in which work of a cgroup v2 waited for a CPU, for its quota included. */
function cpuWaiting(dir: string): number | null {
  return parseUint(/^some .*\bavg60=([\d.]+)/m.exec(readIfExists(join(dir, "cpu.pressure")) ?? "")?.[1]);
}

/** The tightest quota, and how much the work under it waits. */
function cgroupCpuLimit(root: string, procCgroup: string | undefined): CpuLimit & { waiting: number | null } {
  const cpus = ({ quota, period }: CpuLimit) => (quota !== null && period ? quota / period : null);
  const v = cgroupVersion(root);
  if (v === "none") return { quota: null, period: null, waiting: null };
  if (v === "v1") {
    return { ...tightest(cgroupLevels(join(root, "cpu"), ownCgroup(procCgroup, "cpu")).map(cpuLimitV1), cpus), waiting: null };
  }
  const levels = cgroupLevels(root, ownCgroup(procCgroup, "")).map((dir) => ({ dir, ...cpuLimitV2(dir) }));
  const { dir, quota, period } = tightest(levels, cpus);
  return { quota, period, waiting: cpuWaiting(dir) };
}

/** The numbers of a list such as `0-3,8`. */
function parseCpuList(list: string): number[] {
  if (!list) return [];
  return list.split(",").flatMap((range) => {
    const [first, last = first] = range.split("-").map(Number);
    return Array.from({ length: last - first + 1 }, (_, i) => first + i);
  });
}

/** The time each CPU was busy, and its whole time, in ticks since the boot, from `/proc/stat`. */
function cpuTimes(stat: string): Map<number, { busy: number; total: number }> {
  const times = new Map<number, { busy: number; total: number }>();
  for (const [, cpu, fields] of stat.matchAll(/^cpu(\d+) +(.*)$/gm)) {
    // The guest times that follow the first eight are part of the user ones.
    const ticks = fields.split(" ").map(Number).slice(0, 8);
    const total = ticks.reduce((sum, n) => sum + n, 0);
    const [, , , idle, iowait] = ticks;
    times.set(Number(cpu), { busy: total - idle - iowait, total });
  }
  return times;
}

const MINUTE_MS = 60_000;
/** The kernel counts in ticks of 10 ms: a shorter time says little. */
const MIN_SPAN_MS = 1_000;

/** Where `CpuUse` reads, for tests to plant a machine. */
export interface CpuUseSources {
  procStatus?: string;
  procStat?: string;
  mountInfo?: string;
  /** The CPUs of the machine: a container sees those of its host there. */
  present?: string;
  offline?: string;
  usable?: () => number;
  now?: () => number;
}

/**
 * How busy the CPUs that the process may run on are, when its affinity, a cpuset or a container
 * leaves it some of the CPUs of the machine only. Linux only, from samples taken regularly.
 */
export class CpuUse {
  private samples: { at: number; view: string; times: ReturnType<typeof cpuTimes> }[] = [];
  private readonly sources: Required<CpuUseSources>;
  /** lxcfs, or a file system like it, stands in for `/proc/stat`. */
  private readonly statReplaced: boolean;

  constructor(sources: CpuUseSources = {}) {
    this.sources = {
      procStatus: "/proc/self/status",
      procStat: "/proc/stat",
      mountInfo: "/proc/self/mountinfo",
      present: "/sys/devices/system/cpu/present",
      offline: "/sys/devices/system/cpu/offline",
      usable: () => os.availableParallelism(),
      now: () => performance.now(),
      ...sources,
    };
    this.statReplaced = /^(\S+ ){4}\/proc\/stat .* - fuse(\.\S+)? /m.test(readIfExists(this.sources.mountInfo) ?? "");
  }

  /** The CPUs of the machine that are online, those of the host in a container. */
  private online(): number[] | undefined {
    const [present, offline] = [this.sources.present, this.sources.offline].map((path) => parseCpuList(readIfExists(path) ?? ""));
    return present.length ? present.filter((cpu) => !offline.includes(cpu)) : undefined;
  }

  private read() {
    const list = /^Cpus_allowed_list:\s*(\S+)$/m.exec(readIfExists(this.sources.procStatus) ?? "")?.[1];
    if (!list) return undefined;
    const times = cpuTimes(readIfExists(this.sources.procStat) ?? "");
    const inList = parseCpuList(list);
    // The list may name CPUs that are offline, which `/proc/stat` leaves out.
    const allowed = inList.filter((cpu) => times.has(cpu));
    const at = this.sources.now();
    const renumbered = times.size > 0 && allowed.length < this.sources.usable();
    const online = this.statReplaced ? this.online() : undefined;
    if (renumbered || (this.statReplaced && times.size < (online?.length ?? Infinity))) {
      const own = online ? inList.filter((cpu) => online.includes(cpu)) : inList;
      const listed = [...times.keys()];
      // Another list may put other CPUs under the same numbers.
      const view = `${list} ${listed}`;
      const container = { cut: listed.length < own.length };
      if (own.length >= listed.length) return { at, view, allowed: listed, times, container };
      // Left some CPUs of its container only, the process finds them by their numbers: lxcfs may give its own from 0.
      const hostNumbers = listed.some((cpu, i) => cpu !== i) && own.every((cpu) => times.has(cpu));
      return { at, view, allowed: hostNumbers ? own : [], times, container };
    }
    return allowed.length < times.size ? { at, view: "machine", allowed, times, container: null } : undefined;
  }

  /**
   * Set when `/proc/stat` lists the CPUs of a container instead of those of the machine. It is `cut` when it lists
   * fewer than the process may run on: lxcfs shows as many as the quota, and with cgroup v2 whichever come first.
   */
  container(): { cut: boolean } | null {
    return this.read()?.container ?? null;
  }

  sample(): void {
    const current = this.read();
    const last = this.samples.at(-1);
    // Frozen since the last sample, the daemon knows nothing of the last minute.
    if (!current || (last && (current.at - last.at > 2 * MINUTE_MS || current.view !== last.view))) this.samples = [];
    if (!current) return;
    this.samples.push({ at: current.at, view: current.view, times: current.times });
    while (this.samples.length > 1 && current.at - this.samples[1].at >= MINUTE_MS) this.samples.shift();
  }

  /** How many of the `allowed` CPUs were busy on average; `null` when they are all those of the machine, or before enough samples. */
  lastMinute(): { busy: number; allowed: number; seconds: number } | null {
    const current = this.read();
    const since = this.samples[0];
    if (!current || !since || current.view !== since.view || current.at - since.at < MIN_SPAN_MS) return null;
    const shares = current.allowed.flatMap((cpu) => {
      const [from, to] = [since.times.get(cpu), current.times.get(cpu)];
      return from && to && to.total > from.total ? [Math.min(1, Math.max(0, (to.busy - from.busy) / (to.total - from.total)))] : [];
    });
    return shares.length ? { busy: shares.reduce((sum, share) => sum + share, 0), allowed: shares.length, seconds: Math.round((current.at - since.at) / 1000) } : null;
  }
}

/** The usage of a cgroup without the file cache that the kernel takes back first. */
function memoryUsage(dir: string, usageFile: string, inactiveFile: string): number | null {
  const usage = parseUint(readIfExists(join(dir, usageFile)));
  if (usage === null) return null;
  const stat = readIfExists(join(dir, "memory.stat"))?.split("\n") ?? [];
  const cache = stat.find((line) => line.startsWith(`${inactiveFile} `))?.split(" ")[1];
  return Math.max(0, usage - (parseUint(cache) ?? 0));
}

interface CgroupMemory {
  /** Of the level with the lowest limit. */
  limit: number | null;
  usage: number | null;
  /** What the level with the least room still gives, which may be another one. Undefined when a limited one does not tell. */
  left: number | undefined;
}

function memoryOfLevels(levels: { dir: string; limit: number | null }[], usageFile: string, inactiveFile: string): CgroupMemory {
  const { dir, limit } = tightest(levels, (level) => level.limit);
  const lefts = levels.flatMap((level) => {
    const usage = level.limit === null ? null : memoryUsage(level.dir, usageFile, inactiveFile);
    return level.limit === null ? [] : usage === null ? undefined : Math.max(0, level.limit - usage);
  });
  const told = lefts.filter((left) => left !== undefined);
  return { limit, usage: memoryUsage(dir, usageFile, inactiveFile), left: told.length < lefts.length ? undefined : Math.min(Infinity, ...told) };
}

function cgroupMemory(root: string, procCgroup: string | undefined): CgroupMemory {
  const v = cgroupVersion(root);
  if (v === "none") return { limit: null, usage: null, left: Infinity };
  if (v === "v2") {
    const levels = cgroupLevels(root, ownCgroup(procCgroup, "")).map((dir) => {
      const s = readIfExists(join(dir, "memory.max"));
      return { dir, limit: s && s !== "max" ? parseUint(s) : null };
    });
    return memoryOfLevels(levels, "memory.current", "inactive_file");
  }
  const levels = cgroupLevels(join(root, "memory"), ownCgroup(procCgroup, "memory")).map((dir) => {
    const l = parseUint(readIfExists(join(dir, "memory.limit_in_bytes")));
    // v1 reports a huge sentinel when unlimited
    return { dir, limit: l !== null && l < 1e15 ? l : null };
  });
  return memoryOfLevels(levels, "memory.usage_in_bytes", "total_inactive_file");
}

/** The memory of the host, whatever `/proc/meminfo` shows; 0 or `NaN` when the kernel does not tell. */
function hostMemory(nodes: string): number {
  let names: string[];
  try {
    names = readdirSync(nodes);
  } catch {
    return 0;
  }
  return names.filter((name) => /^node\d+$/.test(name)).reduce((sum, name) => sum + Number(/MemTotal: +(\d+) kB/.exec(readIfExists(join(nodes, name, "meminfo")) ?? "")?.[1]) * 1024, 0);
}

function runVmStat(): string | undefined {
  const r = spawnSync("/usr/bin/vm_stat", [], { encoding: "utf8", timeout: 2000 });
  return r.status === 0 ? r.stdout : undefined;
}

/**
 * The memory macOS can give: its free, inactive and purgeable pages. `vm_stat` prints the speculative ones
 * apart from the free ones. `os.freemem()` counts the free pages only, and so does `process.availableMemory()`
 * in the Node versions supported below 26.
 */
function macAvailableMemory(vmStat: string | undefined): number | undefined {
  const pageSize = /page size of (\d+) bytes/.exec(vmStat ?? "")?.[1];
  const pages = ["free", "speculative", "inactive", "purgeable"].map((kind) => new RegExp(`^Pages ${kind}:\\s+(\\d+)`, "m").exec(vmStat ?? "")?.[1]);
  const bytes = pages.reduce((sum, count) => sum + Number(count), 0) * Number(pageSize);
  return Number.isNaN(bytes) ? undefined : bytes;
}

const CORES_PER_UNIT = 8;
const BYTES_PER_UNIT = 8 * 1024 ** 3;
/** The firmware, the kernel and an integrated GPU keep some of the memory installed: the system reports up to this share less. */
const MEMORY_KEPT = 0.07;

/** A rule of thumb from the size of the machine: a unit of capacity takes these cores and this memory. A limit is exact. */
function suggestCapacity(effectiveCores: number, memReported: number, memLimit: number): number {
  const reported = memReported / BYTES_PER_UNIT;
  const next = Math.ceil(reported);
  const installed = reported >= next * (1 - MEMORY_KEPT) ? next : reported;
  return Math.max(1, Math.floor(Math.min(effectiveCores / CORES_PER_UNIT, installed, memLimit / BYTES_PER_UNIT)));
}

/** The cores and the memory that the process may use, and how much of the memory is left. */
export function machineSize({ root = "/sys/fs/cgroup", procCgroup = "/proc/self/cgroup", os: system = os, platform = process.platform, vmStat = runVmStat }: MachineSources = {}) {
  const cpus = system.cpus();
  const ownCgroups = readIfExists(procCgroup);
  const { quota, period, waiting } = cgroupCpuLimit(root, ownCgroups);
  const logical = cpus.length || 1;
  const quotaCpus = quota !== null && period ? quota / period : Infinity;
  const usable = system.availableParallelism();
  const effectiveCores = Math.max(1, Math.floor(Math.min(logical, quotaCpus, usable)));
  const memTotal = system.totalmem();
  const memFree = system.freemem();
  const told = platform === "darwin" ? macAvailableMemory(vmStat()) : memFree;
  const memAvailable = Math.min(memTotal, told ?? memFree);
  const { limit: cgMemLimit, usage: cgMemUsage, left: leftInCgroup } = cgroupMemory(root, ownCgroups);
  const effectiveLimitBytes = cgMemLimit !== null ? Math.min(memTotal, cgMemLimit) : memTotal;
  /** Undefined when the system does not tell. */
  const leftBytes = told === undefined || leftInCgroup === undefined ? undefined : Math.min(memAvailable, leftInCgroup);
  return { cpus, quota, period, waiting, logical, quotaCpus, usable, effectiveCores, memTotal, memFree, memAvailable, cgMemLimit, cgMemUsage, effectiveLimitBytes, leftBytes };
}

export function inspectMachine(config?: MachineConfig, sources: MachineSources = {}): InspectResult {
  const { root = "/sys/fs/cgroup", memoryNodes = "/sys/devices/system/node", os: system = os, cpuUse } = sources;
  const { cpus, quota, period, waiting, logical, quotaCpus, usable, effectiveCores, memTotal, memFree, memAvailable, cgMemLimit, cgMemUsage, effectiveLimitBytes } = machineSize(sources);
  const loadavg = system.loadavg();

  const loadPerCore = loadavg[0] / effectiveCores;
  const cgroupUsedFrac = cgMemUsage !== null && cgMemLimit && cgMemLimit < memTotal ? cgMemUsage / cgMemLimit : 0;
  const machineUsedFrac = 1 - memAvailable / memTotal;
  const memUsedFrac = Math.max(cgroupUsedFrac, machineUsedFrac);
  const memUsedOf = effectiveLimitBytes < memTotal && machineUsedFrac > cgroupUsedFrac ? "the machine's memory" : "effective limit";
  // The load is that of the whole machine: it does not tell whether a quota is used up.
  const container = cpuUse?.container() ?? null;
  const cpuWait = container?.cut || quotaCpus < logical ? waiting : null;
  // Nor whether the CPUs that the process may run on are the busy ones.
  const measured = cpuUse?.lastMinute() ?? null;
  const use = measured && (container ? !container.cut || cgroupVersion(root) === "v1" : measured.allowed >= usable) ? measured : null;
  const cpuBusy = use && Math.min(1, use.busy / (cpuWait === null ? Math.min(use.allowed, quotaCpus) : use.allowed));
  // The load average may be that of the host, and nothing in the container tells.
  const unmeasured = container !== null && use === null;
  const load = container || cpuBusy !== null ? 0 : cpuWait === null ? loadPerCore : loadavg[0] / logical;
  const above = (perCore: number, wait: number, busy: number) => load > perCore || (cpuWait ?? 0) > wait || (cpuBusy ?? 0) > busy;
  const loadPressure = above(1.25, 10, 0.9) ? "high" : above(0.6, 2, 0.6) || unmeasured ? "moderate" : "low";
  const memPressure = memUsedFrac > 0.85 ? "high" : memUsedFrac > 0.6 ? "moderate" : "low";

  const pools: Record<string, PoolConfig> = config?.pools ?? { heavy: { capacity: 1 } };
  const capacities = Object.entries(pools).map(([name, { capacity }]) => `${name} ${capacity}`);
  // lxcfs shows a container its limit as the total memory.
  const memLimit = Math.min(cgMemLimit ?? Infinity, memTotal < hostMemory(memoryNodes) ? memTotal : Infinity);
  const suggestedCapacity = suggestCapacity(effectiveCores, memTotal, memLimit);
  // Capacity 0 pauses the pool on purpose.
  const ruleOfThumb = pools.heavy?.capacity
    ? `As a rule of thumb, a capacity of ${suggestedCapacity} suits the heavy pool for these cores and this memory: one unit for each ` +
      `${CORES_PER_UNIT} cores and ${BYTES_PER_UNIT / 1024 ** 3} GiB of memory, the memory installed or a cgroup limit below it, at least 1. `
    : "";
  const suggestion =
    `Machines vary: this one exposes ~${effectiveCores} effective core(s) and ~` +
    `${(effectiveLimitBytes / 1024 ** 3).toFixed(1)} GiB effective memory (including cgroup/container limits). ` +
    `Lock capacity per pool, each a budget of its own: ${capacities.join(", ")}. ${ruleOfThumb}Judge heavy vs light by expected ` +
    `CPU/memory/IO impact; adjust capacity via load-lock configure when warranted — this is a ` +
    `cooperative budget, not an enforced one.`;

  const cpu: CpuInfo = {
    logicalCores: logical,
    model: cpus[0]?.model?.trim(),
    loadavg: [loadavg[0], loadavg[1], loadavg[2]],
    cgroupVersion: cgroupVersion(root),
    cgroupCpuQuota: quota,
    cgroupCpuPeriod: period,
    effectiveCores,
    loadPerEffectiveCore: Number((loadPerCore).toFixed(2)),
  };
  const memory: MemInfo = {
    totalBytes: memTotal,
    availableBytes: memAvailable,
    freeBytes: memFree,
    cgroupMemoryLimitBytes: cgMemLimit,
    cgroupMemoryUsageBytes: cgMemUsage,
    effectiveLimitBytes,
  };
  return {
    cpu,
    memory,
    pressure: {
      note:
        `1-min load per effective core: ${cpu.loadPerEffectiveCore}${cpuWait === null ? "" : `, work waiting for a CPU ${cpuWait.toFixed(0)}% of the last minute`}${use === null ? "" : `, usable CPUs ${((use.busy / use.allowed) * 100).toFixed(0)}% busy over the last ${use.seconds} s`}${unmeasured ? ", how busy the CPUs of this container are cannot be measured" : ""} (${loadPressure}); ` +
        `memory used ≈ ${(memUsedFrac * 100).toFixed(0)}% of ${memUsedOf} (${memPressure}).`,
      loadPressure,
      memPressure,
    },
    loadLock: { pools, suggestion, suggestedCapacity },
  };
}
