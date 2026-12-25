/** Machine inspection on planted cgroup files and `os` figures. */
import { tempDir } from "./testutil.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type os from "node:os";
import { dirname, join } from "node:path";
import { inspectMachine, type MachineSources } from "../core/sysinfo.js";

const GIB = 1024 ** 3;
const USED = 1.875 * GIB;

interface Planted {
  load?: number;
  /** The CPUs the affinity of the process allows. */
  allowed?: number;
  free?: number;
  /** The content of `/proc/self/cgroup`; no such file without it. */
  own?: string;
  platform?: NodeJS.Platform;
  vmStat?: string;
}

/** Inspects a machine of 8 cores and 32 GiB, 24 of them available, whose cgroup file system holds `files`. */
function inspect(t: TestContext, files: Record<string, string>, { load = 0, allowed = 8, free = 24 * GIB, own, platform = "linux", vmStat }: Planted = {}) {
  const root = tempDir("ll-cgroup-", t);
  const procCgroup = join(tempDir("ll-proc-", t), "cgroup");
  if (own !== undefined) writeFileSync(procCgroup, own + "\n");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content + "\n");
  }
  const cpu = { model: " Test CPU " } as os.CpuInfo;
  const system: MachineSources["os"] = { cpus: () => Array(8).fill(cpu), availableParallelism: () => allowed, loadavg: () => [load, 0, 0], totalmem: () => 32 * GIB, freemem: () => free };
  return inspectMachine(undefined, { root, procCgroup, os: system, platform, vmStat: () => vmStat });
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

test("inspect: on fewer cores than the machine has, the CPU pressure is that of the machine or of the work under the limit", (t) => {
  const waits = (avg60: number) => `some avg10=90.00 avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=99.00 avg300=0.00 total=1`;
  const pressure = (load: number, avg60: number, allowed = 8, cpuMax = "200000 100000") =>
    inspect(t, { ...v2(cpuMax), "cpu.pressure": waits(avg60) }, { load, allowed }).pressure;
  assert.equal(pressure(3, 0).loadPressure, "low", "a load from elsewhere, on idle cores");
  assert.deepEqual([2, 2.1, 10, 10.1].map((avg60) => pressure(1, avg60).loadPressure), ["low", "moderate", "moderate", "high"]);
  assert.deepEqual([4.8, 4.9, 10.1].map((load) => pressure(load, 0).loadPressure), ["low", "moderate", "high"], "the machine itself is taken");
  assert.deepEqual([0, 50].map((avg60) => pressure(3, avg60, 2, "max 100000").loadPressure), ["low", "high"], "the affinity as the quota");
  assert.equal(pressure(3, 50, 8, "max 100000").loadPressure, "low", "all the cores: the load tells");
  assert.match(pressure(3, 18).note, /1-min load per effective core: 1\.5, work waiting for a CPU 18% of the last minute \(high\)/);
  assert.doesNotMatch(pressure(3, 18, 8, "max 100000").note, /waiting/);

  const nested = (slice: number, unit: number, cpuMax: string) => ({
    "cgroup.controllers": "cpu memory",
    ...at("app.slice", { ...v2(cpuMax), "cpu.pressure": waits(slice) }),
    ...at("app.slice/job.service", { ...v2("max 100000"), "cpu.pressure": waits(unit) }),
  });
  const own = "0::/app.slice/job.service";
  assert.equal(inspect(t, nested(50, 0, "200000 100000"), { own }).pressure.loadPressure, "high", "of the cgroup that has the quota");
  assert.equal(inspect(t, nested(50, 0, "max 100000"), { own, allowed: 2 }).pressure.loadPressure, "low", "of the own cgroup without a quota");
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

test("inspect: the memory pressure is that of the fuller of the cgroup and the machine", (t) => {
  const memory = (usage: number, free: number) => inspect(t, v2("max 100000", String(16 * GIB), String(usage * GIB)), { free: free * GIB }).pressure;
  assert.match(memory(1, 1).note, /memory used ≈ 97% of the machine's memory \(high\)/);
  assert.match(memory(15, 24).note, /memory used ≈ 94% of effective limit \(high\)/);
  assert.match(memory(15, 1).note, /memory used ≈ 97% of the machine's memory \(high\)/);
  assert.equal(memory(1, 24).memPressure, "low");
});

/** `files` of a cgroup v2 at `path` below the root. */
const at = (path: string, files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([name, content]) => [`${path}/${name}`, content]));
/** `files` of a cgroup v1 at `path` below the root of each controller. */
const atV1 = (path: string, files: Record<string, string>) =>
  Object.fromEntries(Object.entries(files).map(([name, content]) => [name.replace("/", `/${path}/`), content]));

/** Two levels below the root: the slice has the lowest memory limit, the unit the lowest quota. */
const nestedV2 = {
  "cgroup.controllers": "cpu memory",
  ...at("app.slice", v2("600000 100000", String(2 * GIB), String(USED))),
  ...at("app.slice/job.service", v2("100000 50000", String(4 * GIB), String(GIB))),
};
/** The same limits, with a path of its own for each controller. */
const nestedV1 = {
  ...v1("-1", "9223372036854771712", String(20 * GIB)),
  ...atV1("cpu.slice", v1("600000", String(GIB))),
  ...atV1("cpu.slice/job", v1("200000", String(GIB))),
  ...atV1("memory.slice", v1("100000", String(2 * GIB), String(USED))),
  ...atV1("memory.slice/job", v1("100000", String(4 * GIB), String(GIB))),
};
const ownV1 = "12:memory:/memory.slice/job\n4:cpu,cpuacct:/cpu.slice/job\n1:name=systemd:/elsewhere\n0::/elsewhere";

for (const [version, files, own] of [["v2", nestedV2, "0::/app.slice/job.service"], ["v1", nestedV1, ownV1]] as const) {
  test(`inspect: the tightest limit from the cgroup ${version} of the process up to the root applies`, (t) => {
    const { cpu, memory, pressure } = inspect(t, files, { own, load: 2.6 });
    assert.deepEqual([cpu.cgroupVersion, cpu.cgroupCpuQuota! / cpu.cgroupCpuPeriod!, cpu.effectiveCores], [version, 2, 2]);
    assert.deepEqual([memory.cgroupMemoryLimitBytes, memory.effectiveLimitBytes], [2 * GIB, 2 * GIB]);
    assert.equal(memory.cgroupMemoryUsageBytes, USED, "the usage is that of the level whose limit wins");
    assert.deepEqual([pressure.loadPressure, pressure.memPressure], ["high", "high"]);
  });
}

test("inspect: the CPUs that the process may run on bound its effective cores, as the quota does", (t) => {
  const cores = (allowed: number, files: Record<string, string>) => inspect(t, files, { allowed }).cpu;
  assert.deepEqual([cores(2, {}).effectiveCores, cores(2, {}).logicalCores], [2, 8]);
  assert.equal(cores(2, v2("400000 100000")).effectiveCores, 2);
  assert.equal(cores(6, v2("400000 100000")).effectiveCores, 4);
});

test("inspect: a limit at the root of the cgroups applies to those below", (t) => {
  const files = { ...v2("100000 100000", String(GIB)), ...at("job", v2("200000 100000", String(2 * GIB))) };
  const { cpu, memory } = inspect(t, files, { own: "0::/job" });
  assert.deepEqual([cpu.effectiveCores, memory.effectiveLimitBytes], [1, GIB]);
});

test("inspect: of equal memory limits, the usage is that of the outermost", (t) => {
  const files = { ...nestedV2, ...at("app.slice/job.service", v2("max 100000", String(2 * GIB), "0")) };
  assert.equal(inspect(t, files, { own: "0::/app.slice/job.service" }).pressure.memPressure, "high");
});

test("inspect: the root of the cgroups counts alone when the path of the process is not below it", (t) => {
  const files = { ...nestedV2, ...v2("300000 100000", String(8 * GIB)) };
  for (const own of [undefined, "", "0::/", "0::/app.slice/gone.service", "0::/app.slice/job.service (deleted)", "0::/../app.slice"]) {
    const { cpu, memory } = inspect(t, files, { own });
    assert.deepEqual([cpu.effectiveCores, memory.effectiveLimitBytes], [3, 8 * GIB], String(own));
  }
  assert.equal(inspect(t, nestedV1, { own: "4:cpu:/../cpu/cpu.slice/job" }).cpu.effectiveCores, 8, "a path out of the namespace");
});

test("inspect: the inactive file cache of a limited cgroup is not memory in use", (t) => {
  const usage = String(USED);
  const stat = (name: string, bytes: number) => `inactive_file_other 1\n${name} ${bytes}\nactive_file 5`;
  const containers = [
    (cache: number) => ({ ...v2("max 100000", String(2 * GIB), usage), "memory.stat": stat("inactive_file", cache) }),
    (cache: number) => ({ ...v1("-1", String(2 * GIB), usage), "memory/memory.stat": `inactive_file 0\n${stat("total_inactive_file", cache)}` }),
  ];
  for (const container of containers) {
    const { memory, pressure } = inspect(t, container(1.5 * GIB), { free: 32 * GIB });
    assert.equal(memory.cgroupMemoryUsageBytes, USED - 1.5 * GIB);
    assert.equal(pressure.memPressure, "low");
    assert.match(pressure.note, /memory used ≈ 19% of effective limit/);
    assert.equal(inspect(t, container(0)).pressure.memPressure, "high");
    assert.equal(inspect(t, container(3 * GIB)).memory.cgroupMemoryUsageBytes, 0, "never below zero");
  }
});

/** As `vm_stat` of macOS prints it, with pages of 16 KiB. */
const vmStat = (gib: { free: number; speculative: number; inactive: number; purgeable: number }) => {
  const pages = (n: number) => `${(n * GIB) / 16384}.`.padStart(17);
  return `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                     ${pages(gib.free)}
Pages active:                   ${pages(9)}
Pages inactive:                 ${pages(gib.inactive)}
Pages speculative:              ${pages(gib.speculative)}
Pages throttled:                ${pages(0)}
Pages wired down:               ${pages(3)}
Pages purgeable:                ${pages(gib.purgeable)}
"Translation faults":           ${pages(1)}
`;
};

test("inspect: macOS counts the memory it can take back as available", (t) => {
  const idle = vmStat({ free: 0.75, speculative: 0.25, inactive: 18, purgeable: 1 });
  const mac = inspect(t, {}, { platform: "darwin", free: GIB, vmStat: idle });
  assert.deepEqual([mac.memory.availableBytes, mac.memory.freeBytes, mac.pressure.memPressure], [20 * GIB, GIB, "low"]);
  const busy = vmStat({ free: 0.75, speculative: 0.25, inactive: 1, purgeable: 0 });
  assert.equal(inspect(t, {}, { platform: "darwin", free: GIB, vmStat: busy }).pressure.memPressure, "high");
  const over = vmStat({ free: 10, speculative: 0, inactive: 18, purgeable: 10 });
  assert.equal(inspect(t, {}, { platform: "darwin", free: GIB, vmStat: over }).memory.availableBytes, 32 * GIB, "no more than the machine has");
  for (const unreadable of [undefined, "", "Pages free: 5.", idle.replace(/Pages inactive.*\n/, "")]) {
    assert.equal(inspect(t, {}, { platform: "darwin", free: GIB, vmStat: unreadable }).memory.availableBytes, GIB);
  }
  assert.equal(inspect(t, {}, { platform: "linux", free: GIB, vmStat: idle }).memory.availableBytes, GIB, "on macOS only");
});
