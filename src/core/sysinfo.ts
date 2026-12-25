/**
 * Machine resource inspection: CPUs, memory, cgroup v1/v2 limits, load.
 *
 * Design note (spec): "Report CPU + memory incl. cgroup/container limits;
 * don't assume 2 cores = 2 jobs." `effectiveCores` and `effectiveLimitBytes`
 * are the honest numbers agents should reason with; the `suggestion` string
 * is advisory only — nothing here configures the lock automatically.
 */
import { readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { CpuInfo, InspectResult, MemInfo, MachineConfig, PoolConfig } from "../shared/protocol.js";

/** Where the figures are read, for tests to plant a machine. */
export interface MachineSources {
  /** The cgroup file system. */
  root?: string;
  os?: Pick<typeof os, "cpus" | "loadavg" | "totalmem" | "freemem">;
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

function cgroupCpuLimit(root: string): { quota: number | null; period: number | null } {
  if (cgroupVersion(root) === "v2") {
    // "max 100000" or "200000 100000"
    const s = readIfExists(join(root, "cpu.max"));
    if (!s) return { quota: null, period: null };
    const [q, p] = s.split(/\s+/);
    const period = parseUint(p);
    if (q === "max") return { quota: null, period };
    const quota = parseUint(q);
    return { quota, period: period ?? 100_000 };
  }
  if (cgroupVersion(root) === "v1") {
    const quota = parseUint(readIfExists(join(root, "cpu/cpu.cfs_quota_us")));
    const period = parseUint(readIfExists(join(root, "cpu/cpu.cfs_period_us")));
    return { quota: quota && quota > 0 ? quota : null, period };
  }
  return { quota: null, period: null };
}

function cgroupMemoryLimit(root: string): { limit: number | null; usage: number | null } {
  const v = cgroupVersion(root);
  if (v === "v2") {
    const s = readIfExists(join(root, "memory.max"));
    const u = readIfExists(join(root, "memory.current"));
    return {
      limit: s && s !== "max" ? parseUint(s) : null,
      usage: parseUint(u),
    };
  }
  if (v === "v1") {
    const l = parseUint(readIfExists(join(root, "memory/memory.limit_in_bytes")));
    const u = parseUint(readIfExists(join(root, "memory/memory.usage_in_bytes")));
    // v1 reports a huge sentinel when unlimited
    return { limit: l !== null && l < 1e15 ? l : null, usage: u };
  }
  return { limit: null, usage: null };
}

export function inspectMachine(config?: MachineConfig, { root = "/sys/fs/cgroup", os: system = os }: MachineSources = {}): InspectResult {
  const cpus = system.cpus();
  const { quota, period } = cgroupCpuLimit(root);
  const logical = cpus.length || 1;
  let effectiveCores = logical;
  if (quota !== null && period && period > 0) {
    effectiveCores = Math.min(logical, Math.max(1, Math.floor(quota / period)));
  }
  const loadavg = system.loadavg();
  const memTotal = system.totalmem();
  const memAvailable = system.freemem();
  const { limit: cgMemLimit, usage: cgMemUsage } = cgroupMemoryLimit(root);
  const effectiveLimitBytes = cgMemLimit !== null ? Math.min(memTotal, cgMemLimit) : memTotal;

  const loadPerCore = loadavg[0] / effectiveCores;
  const memUsedFrac = cgMemUsage !== null && cgMemLimit && cgMemLimit < memTotal ? cgMemUsage / cgMemLimit : 1 - memAvailable / memTotal;
  const loadPressure = loadPerCore > 1.25 ? "high" : loadPerCore > 0.6 ? "moderate" : "low";
  const memPressure = memUsedFrac > 0.85 ? "high" : memUsedFrac > 0.6 ? "moderate" : "low";

  const pools: Record<string, PoolConfig> = config?.pools ?? { heavy: { capacity: 1 } };
  const capacities = Object.entries(pools).map(([name, { capacity }]) => `${name} ${capacity}`);
  const suggestion =
    `Machines vary: this one exposes ~${effectiveCores} effective core(s) and ~` +
    `${(effectiveLimitBytes / 1024 ** 3).toFixed(1)} GiB effective memory (including container limits). ` +
    `Lock capacity per pool, each a budget of its own: ${capacities.join(", ")}. Judge heavy vs light by expected ` +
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
    freeBytes: system.freemem(),
    cgroupMemoryLimitBytes: cgMemLimit,
    cgroupMemoryUsageBytes: cgMemUsage,
    effectiveLimitBytes,
  };
  return {
    cpu,
    memory,
    pressure: {
      note:
        `1-min load per effective core: ${cpu.loadPerEffectiveCore} (${loadPressure}); ` +
        `memory used ≈ ${(memUsedFrac * 100).toFixed(0)}% of effective limit (${memPressure}).`,
      loadPressure,
      memPressure,
    },
    loadLock: { pools, suggestion },
  };
}
