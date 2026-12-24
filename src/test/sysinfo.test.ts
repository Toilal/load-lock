/** Machine inspection on planted cgroup files and `os` figures. */
import { tempDir } from "./testutil.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type os from "node:os";
import { dirname, join } from "node:path";
import { inspectMachine, type MachineSources } from "../core/sysinfo.js";

const GIB = 1024 ** 3;

/** Inspects a machine of 8 cores and 32 GiB, 24 of them available, whose cgroup file system holds `files`. */
function inspect(t: TestContext, files: Record<string, string>, { load = 0, free = 24 * GIB } = {}) {
  const root = tempDir("ll-cgroup-", t);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content + "\n");
  }
  const cpu = { model: " Test CPU " } as os.CpuInfo;
  const system: MachineSources["os"] = { cpus: () => Array(8).fill(cpu), loadavg: () => [load, 0, 0], totalmem: () => 32 * GIB, freemem: () => free };
  return inspectMachine(undefined, { root, os: system });
}

const v2 = (cpuMax: string, memoryMax = "max", memoryCurrent = "0") => ({
  "cgroup.controllers": "cpu memory",
  "cpu.max": cpuMax,
  "memory.max": memoryMax,
  "memory.current": memoryCurrent,
});
const v1 = (quota: string, memoryLimit: string, memoryUsage = "0") => ({
  "cpu/cpu.cfs_quota_us": quota,
  "cpu/cpu.cfs_period_us": "100000",
  "memory/memory.limit_in_bytes": memoryLimit,
  "memory/memory.usage_in_bytes": memoryUsage,
});

const machines: [string, Record<string, string>, { version: string; quota: number | null; cores: number; limit: number | null; memory: number }][] = [
  ["no cgroup", {}, { version: "none", quota: null, cores: 8, limit: null, memory: 32 * GIB }],
  ["cgroup v2 without a limit", v2("max 100000"), { version: "v2", quota: null, cores: 8, limit: null, memory: 32 * GIB }],
  ["cgroup v2 with limits", v2("250000 100000", String(4 * GIB)), { version: "v2", quota: 250_000, cores: 2, limit: 4 * GIB, memory: 4 * GIB }],
  ["cgroup v2 with less than one CPU", v2("50000 100000"), { version: "v2", quota: 50_000, cores: 1, limit: null, memory: 32 * GIB }],
  ["cgroup v2 with a quota without its period", v2("300000"), { version: "v2", quota: 300_000, cores: 3, limit: null, memory: 32 * GIB }],
  ["cgroup v2 with limits above the machine", v2("1600000 100000", String(64 * GIB)), { version: "v2", quota: 1_600_000, cores: 8, limit: 64 * GIB, memory: 32 * GIB }],
  ["cgroup v2 whose root has no limit files", { "cgroup.controllers": "cpu memory" }, { version: "v2", quota: null, cores: 8, limit: null, memory: 32 * GIB }],
  ["cgroup v1 without a limit", v1("-1", "9223372036854771712"), { version: "v1", quota: null, cores: 8, limit: null, memory: 32 * GIB }],
  ["cgroup v1 with limits", v1("300000", String(2 * GIB)), { version: "v1", quota: 300_000, cores: 3, limit: 2 * GIB, memory: 2 * GIB }],
];
for (const [what, files, expected] of machines) {
  test(`inspect: ${what}`, (t) => {
    const { cpu, memory } = inspect(t, files);
    assert.deepEqual(
      { version: cpu.cgroupVersion, quota: cpu.cgroupCpuQuota, cores: cpu.effectiveCores, limit: memory.cgroupMemoryLimitBytes, memory: memory.effectiveLimitBytes },
      expected,
    );
    assert.deepEqual([cpu.logicalCores, cpu.model, memory.totalBytes, memory.availableBytes], [8, "Test CPU", 32 * GIB, 24 * GIB]);
  });
}

test("inspect: the load counts per effective core", (t) => {
  const pressure = (load: number, files: Record<string, string>) => inspect(t, files, { load }).pressure.loadPressure;
  assert.deepEqual([4.8, 4.9, 10, 10.1].map((load) => pressure(load, {})), ["low", "moderate", "moderate", "high"]);
  assert.equal(pressure(4.8, v2("200000 100000")), "high", "of the two cores of the quota");
});

test("inspect: the memory counts against the limit of the cgroup, else against the machine's", (t) => {
  const machine = (used: number) => inspect(t, {}, { free: 32 * GIB * (1 - used) }).pressure.memPressure;
  assert.deepEqual([0.5, 0.7, 0.9].map(machine), ["low", "moderate", "high"]);
  for (const cgroup of [(usage: number) => v2("max 100000", "1000", String(usage)), (usage: number) => v1("-1", "1000", String(usage))]) {
    assert.deepEqual([600, 610, 850, 860].map((usage) => inspect(t, cgroup(usage)).pressure.memPressure), ["low", "moderate", "moderate", "high"]);
  }
  const wide = v2("max 100000", String(64 * GIB), String(2 * GIB));
  assert.equal(inspect(t, wide, { free: 2 * GIB }).pressure.memPressure, "high", "a limit above the machine's memory leaves the machine's figures");
  const { "memory.current": _, ...noUsage } = v2("max 100000", "1000");
  assert.equal(inspect(t, noUsage, { free: 2 * GIB }).pressure.memPressure, "high", "no usage to read");
  assert.match(inspect(t, v2("max 100000", "1000", "860")).pressure.note, /memory used ≈ 86% of effective limit \(high\)/);
});
