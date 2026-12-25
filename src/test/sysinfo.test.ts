/** Machine inspection on planted cgroup files and `os` figures. */
import { tempDir } from "./testutil.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type os from "node:os";
import { dirname, join } from "node:path";
import { CpuUse, inspectMachine, type MachineSources } from "../core/sysinfo.js";
import type { MachineConfig } from "../shared/protocol.js";

const GIB = 1024 ** 3;
const USED = 1.875 * GIB;

interface Planted {
  cores?: number;
  /** The CPUs that the process may run on, all of them by default. */
  usable?: number;
  cpuUse?: MachineSources["cpuUse"];
  load?: number;
  total?: number;
  free?: number;
  config?: MachineConfig;
  /** The content of `/proc/self/cgroup`; no such file without it. */
  own?: string;
  platform?: NodeJS.Platform;
  vmStat?: string;
  /** The GiB of each NUMA node of the host, `undefined` for one that does not tell; no node without it. */
  nodes?: (number | undefined)[];
}

/** Inspects a machine, of 32 GiB with 24 of them available by default, whose cgroup file system holds `files`. */
function inspect(t: TestContext, files: Record<string, string>, { cores = 8, usable = cores, cpuUse, load = 0, total = 32 * GIB, free = 24 * GIB, config, own, platform = "linux", vmStat, nodes = [] }: Planted = {}) {
  const root = tempDir("ll-cgroup-", t);
  const procCgroup = join(tempDir("ll-proc-", t), "cgroup");
  const memoryNodes = tempDir("ll-nodes-", t);
  nodes.forEach((gib, i) => {
    mkdirSync(join(memoryNodes, `node${i}`));
    if (gib !== undefined) writeFileSync(join(memoryNodes, `node${i}`, "meminfo"), `Node ${i} MemTotal:       ${gib * 1024 ** 2} kB\nNode ${i} MemFree:        1024 kB\n`);
  });
  if (own !== undefined) writeFileSync(procCgroup, own + "\n");
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content + "\n");
  }
  const cpu = { model: " Test CPU " } as os.CpuInfo;
  const system: MachineSources["os"] = { cpus: () => Array(cores).fill(cpu), availableParallelism: () => usable, loadavg: () => [load, 0, 0], totalmem: () => total, freemem: () => free };
  return inspectMachine(config, { root, procCgroup, memoryNodes, os: system, platform, vmStat: () => vmStat, cpuUse });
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

test("inspect: under a quota, the CPU pressure is that of the machine or of the work under the quota", (t) => {
  const waits = (avg60: number) => `some avg10=90.00 avg60=${avg60.toFixed(2)} avg300=0.00 total=1\nfull avg10=0.00 avg60=99.00 avg300=0.00 total=1`;
  const pressure = (load: number, avg60: number, cpuMax = "200000 100000") =>
    inspect(t, { ...v2(cpuMax), "cpu.pressure": waits(avg60) }, { load }).pressure;
  assert.equal(pressure(3, 0).loadPressure, "low", "a load from elsewhere, on idle cores");
  assert.deepEqual([2, 2.1, 10, 10.1].map((avg60) => pressure(1, avg60).loadPressure), ["low", "moderate", "moderate", "high"]);
  assert.deepEqual([4.8, 4.9, 10.1].map((load) => pressure(load, 0).loadPressure), ["low", "moderate", "high"], "the machine itself is taken");
  assert.equal(pressure(3, 50, "max 100000").loadPressure, "low", "without a quota, the load tells");
  assert.match(pressure(3, 18).note, /1-min load per effective core: 1\.5, work waiting for a CPU 18% of the last minute \(high\)/);
  assert.doesNotMatch(pressure(3, 18, "max 100000").note, /waiting/);

  const single = inspect(t, { ...v2("50000 100000"), "cpu.pressure": waits(50) }, { cores: 1, load: 0.5 });
  assert.deepEqual([single.pressure.loadPressure, single.cpu.effectiveCores], ["high", 1], "a quota below the only core");

  const nested = (slice: number, unit: number, sliceMax: string, unitMax: string) => ({
    "cgroup.controllers": "cpu memory",
    ...at("app.slice", { ...v2(sliceMax), "cpu.pressure": waits(slice) }),
    ...at("app.slice/job.service", { ...v2(unitMax), "cpu.pressure": waits(unit) }),
  });
  const own = "0::/app.slice/job.service";
  assert.equal(inspect(t, nested(50, 0, "200000 100000", "max 100000"), { own }).pressure.loadPressure, "high", "siblings use up the quota of the slice");
  assert.equal(inspect(t, nested(50, 0, "700000 100000", "200000 100000"), { own }).pressure.loadPressure, "low", "the tighter quota is that of the unit");
});

test("inspect: the effective cores are no more than the CPUs that the process may run on", (t) => {
  const cores = (usable: number, files = {}) => inspect(t, files, { cores: 16, usable }).cpu;
  assert.deepEqual([cores(2).effectiveCores, cores(2).logicalCores], [2, 16]);
  assert.equal(cores(2, v2("400000 100000")).effectiveCores, 2, "a wider quota");
  assert.equal(cores(4, v2("200000 100000")).effectiveCores, 2, "a tighter quota");
});

test("inspect: the suggested capacity is a unit for each 8 cores and 8 GiB, the scarcer deciding", (t) => {
  const suggested = (cores: number, gib: number, planted: Planted = {}) => inspect(t, {}, { cores, total: gib * GIB, free: gib * GIB, ...planted }).loadLock;
  const sizes: [cores: number, gib: number, capacity: number][] = [
    [16, 27, 2], [16, 128, 2], [64, 27, 3], [15, 64, 1], [32, 32, 4], [1, 64, 1], [64, 1, 1], [1, 0.5, 1],
  ];
  for (const [cores, gib, capacity] of sizes) assert.equal(suggested(cores, gib).suggestedCapacity, capacity, `${cores} cores, ${gib} GiB`);
  assert.equal(suggested(16, 27, { load: 100, free: GIB }).suggestedCapacity, 2, "whatever the load of the moment");
  assert.match(suggested(16, 27).suggestion, /As a rule of thumb, a capacity of 2 suits the heavy pool .* 8 cores and 8 GiB of memory, the memory installed or a cgroup limit below it, at least 1\./);
});

test("inspect: the suggested capacity counts the memory installed, of which the system reports a little less (#190)", (t) => {
  const suggested = (cores: number, gib: number, files = {}) => inspect(t, files, { cores, total: Math.ceil(gib * GIB), free: GIB }).loadLock.suggestedCapacity;
  assert.deepEqual([suggested(16, 15.3), suggested(32, 31), suggested(16, 7.5)], [2, 4, 1]);
  assert.deepEqual([suggested(16, 14.88), suggested(16, 14.87), suggested(16, 12)], [2, 1, 1], "up to 7% short");
  assert.equal(suggested(15, 15.3), 1, "the cores have no tolerance");
  for (const limited of [(gib: number) => v2("max 100000", String(gib * GIB)), (gib: number) => v1("-1", String(gib * GIB))]) {
    assert.deepEqual([suggested(16, 64, limited(15)), suggested(16, 64, limited(16))], [1, 2], "a limit is exact");
    assert.deepEqual([suggested(16, 15.3, limited(15)), suggested(16, 15.3, limited(15.5)), suggested(16, 15.3, limited(16))], [1, 1, 2], "a limit close to the memory reported");
  }
});

test("inspect: the sentence advises no capacity for a heavy pool that is paused or gone", (t) => {
  const config = (pools: Record<string, { capacity: number }>) => ({ pools }) as unknown as MachineConfig;
  const advised = (pools: Record<string, { capacity: number }>) => /rule of thumb/.test(inspect(t, {}, { config: config(pools) }).loadLock.suggestion);
  assert.deepEqual([advised({ heavy: { capacity: 3 } }), advised({ heavy: { capacity: 0 } }), advised({ gpu: { capacity: 1 } })], [true, false, false]);
});

test("inspect: in a container, the suggested capacity follows its limits, not the host", (t) => {
  const suggested = (files: Record<string, string>, usable = 64) => inspect(t, files, { cores: 64, usable, total: 256 * GIB }).loadLock.suggestedCapacity;
  assert.equal(suggested({}), 8);
  for (const limits of [(cpus: number, gib: number) => v2(`${cpus * 100_000} 100000`, String(gib * GIB)), (cpus: number, gib: number) => v1(String(cpus * 100_000), String(gib * GIB))]) {
    assert.deepEqual([suggested(limits(24, 64)), suggested(limits(48, 16)), suggested(limits(2, 4))], [3, 2, 1]);
  }
  assert.equal(suggested({}, 16), 2, "the CPUs left by a cpuset");
});

test("inspect: the suggested capacity rounds a large memory up to the next multiple of 8 GiB at most", (t) => {
  const suggested = (gib: number) => inspect(t, {}, { cores: 384, total: gib * GIB, free: GIB }).loadLock.suggestedCapacity;
  assert.deepEqual([120, 125, 128, 251.6, 256, 1007, 1024].map(suggested), [15, 16, 16, 32, 32, 48, 48]);
  assert.deepEqual([64, 62, 94, 96].map(suggested), [8, 8, 12, 12]);
});

test("inspect: a total memory below that of the host is the limit of a container, which is exact", (t) => {
  const suggested = (gib: number, nodes?: (number | undefined)[], files = v2("max 100000")) => inspect(t, files, { cores: 16, total: gib * GIB, free: GIB, nodes }).loadLock.suggestedCapacity;
  assert.deepEqual([15, 15.5, 16].map((gib) => suggested(gib, [64])), [1, 1, 2]);
  assert.equal(suggested(15, [8, 8, 0]), 1, "a host of several nodes");
  assert.equal(suggested(16, [64], v2("max 100000", String(15 * GIB))), 1, "a limit that is seen too");
  assert.deepEqual([suggested(15.5, [15.5]), suggested(15.5, [8, 7.5])], [2, 2], "the whole memory of the host, in a container without a limit or on the host");
  assert.deepEqual([suggested(15.5), suggested(15.5, [64, undefined])], [2, 2], "a host whose memory is not known");
});

test("inspect: another suggestion leaves the configured capacity as it is", (t) => {
  const config = { pools: { heavy: { capacity: 5 } } } as unknown as MachineConfig;
  const seen = [16, 64].map((cores) => inspect(t, {}, { cores, config }).loadLock);
  assert.deepEqual(seen.map((l) => [l.suggestedCapacity, l.pools]), [[2, { heavy: { capacity: 5 } }], [4, { heavy: { capacity: 5 } }]]);
  assert.deepEqual(config, { pools: { heavy: { capacity: 5 } } });
});

/** `/proc/stat` of a machine whose CPUs were busy, then idle or waiting for a disk, for these ticks. */
const procStat = (cpus: [busy: number, idle: number][], numbers = cpus.map((_, i) => i)) =>
  ["cpu  1 1 1 1 1 1 1 1 1 1", ...cpus.map(([busy, idle], i) => `cpu${numbers[i]} ${busy - 4} 1 1 ${idle / 2} ${idle / 2} 1 1 0 ${busy - 4} 0`), "intr 1 2"].join("\n");

/** The CPUs that a process may run on, sampled on a planted `/proc`. */
function plantedUse(t: TestContext, allowed: string, { usable = 1, present = "0-15", offline = "", mounts = "", numbers }: { usable?: number; present?: string; offline?: string; mounts?: string; numbers?: number[] } = {}) {
  const dir = tempDir("ll-proc-", t);
  const [status, stat, mountInfo, presentCpus, offlineCpus] = ["status", "stat", "mountinfo", "present", "offline"].map((name) => join(dir, name));
  writeFileSync(mountInfo, `26 1 0:24 / /proc rw,nosuid shared:5 - proc proc rw\n${mounts}`);
  writeFileSync(presentCpus, `${present}\n`);
  writeFileSync(offlineCpus, `${offline}\n`);
  let now = 0;
  const set = (list: string) => writeFileSync(status, `Name:\tnode\nCpus_allowed:\tff\nCpus_allowed_list:\t${list}\nMems_allowed_list:\t0\n`);
  set(allowed);
  const at = (ms: number, cpus: [number, number][], listed = numbers) => {
    now = ms;
    writeFileSync(stat, procStat(cpus, listed));
  };
  return { use: new CpuUse({ procStatus: status, procStat: stat, mountInfo, present: presentCpus, offline: offlineCpus, usable: () => usable, now: () => now }), at, set };
}

test("inspect: with some of the CPUs only, the CPU pressure is that of these CPUs", (t) => {
  const pressure = (load: number, busy: [number, number, number, number], files = {}) => {
    const { use, at } = plantedUse(t, "0,2");
    at(0, busy.map(() => [100, 100]));
    use.sample();
    at(10_000, busy.map((share) => [100 + share * 10, 100 + (100 - share) * 10]));
    return inspect(t, files, { cores: 4, usable: 2, load, cpuUse: use }).pressure;
  };
  assert.equal(pressure(0.5, [100, 0, 100, 0]).loadPressure, "high", "work from elsewhere saturates them");
  assert.equal(pressure(40, [0, 100, 0, 100]).loadPressure, "low", "the rest of the machine is busy");
  assert.deepEqual([60, 62, 90, 92].map((busy) => pressure(0, [busy, 0, busy, 0]).loadPressure), ["low", "moderate", "moderate", "high"]);
  assert.match(pressure(3, [100, 0, 50, 0]).note, /1-min load per effective core: 1\.5, usable CPUs 75% busy over the last 10 s \(moderate\)/);

  const waits = { ...v2("100000 100000"), "cpu.pressure": "some avg10=0.00 avg60=50.00 avg300=0.00 total=1" };
  assert.equal(pressure(0, [50, 0, 50, 0], waits).loadPressure, "high", "work waits for the quota");
  assert.equal(pressure(0, [50, 0, 50, 0], v1("100000", "-1")).loadPressure, "high", "the use of a quota that tells no waiting");
  assert.match(pressure(0, [50, 0, 50, 0], v1("100000", "-1")).note, /usable CPUs 50% busy/);
  assert.equal(pressure(0, [50, 0, 50, 0], v1("300000", "-1")).loadPressure, "low", "a quota wider than these CPUs");
});

test("inspect: with some of the CPUs only and no measure of them, the load counts per effective core", (t) => {
  const { use } = plantedUse(t, "0-1");
  assert.equal(inspect(t, {}, { cores: 16, usable: 2, load: 3, cpuUse: use }).pressure.loadPressure, "high");
  const waits = { ...v2("max 100000"), "cpu.pressure": "some avg10=0.00 avg60=50.00 avg300=0.00 total=1" };
  assert.doesNotMatch(inspect(t, waits, { cores: 16, usable: 2, cpuUse: use }).pressure.note, /waiting/, "the root of the cgroups is the whole machine");
});

test("cpu use: the CPUs that are offline are neither usable nor of the machine", (t) => {
  const measured = (allowed: string, usable = 1) => {
    const { use, at } = plantedUse(t, allowed, { usable });
    at(0, [[100, 100], [100, 100]]);
    use.sample();
    at(10_000, [[1100, 100], [100, 1100]]);
    return use;
  };
  assert.deepEqual(measured("0,2").lastMinute(), { busy: 1, allowed: 1, seconds: 10 }, "as many CPUs as those online");
  assert.deepEqual(measured("0,2-7").lastMinute(), { busy: 1, allowed: 1, seconds: 10 });
  assert.equal(measured("0-7").lastMinute(), null, "all those online");
  assert.deepEqual([measured("0-7").container(), measured("0,2").container()], [null, null]);
  assert.equal(inspect(t, {}, { cores: 2, load: 3, cpuUse: measured("0-7", 2) }).pressure.loadPressure, "high", "the load average of the machine");
});

const LXCFS = "/proc/stat /proc/stat rw,nosuid,nodev,relatime - fuse.lxcfs lxcfs rw,user_id=0,group_id=0,allow_other\n";
/** A container of a host of 16 CPUs, with what lxcfs shows of `/proc/stat`; its CPUs were busy for these shares. */
function container(t: TestContext, allowed: string, busy: number[], planted: Parameters<typeof plantedUse>[2] = {}, files = {}) {
  const { use, at } = plantedUse(t, allowed, { usable: busy.length, mounts: `931 900 0:59 ${LXCFS}`, ...planted });
  at(0, busy.map(() => [100, 100]));
  use.sample();
  at(10_000, busy.map((share) => [100 + share * 10, 100 + (100 - share) * 10]));
  return inspect(t, files, { cores: busy.length, load: 8, cpuUse: use }).pressure;
}

const lxcfsViews: [string, string, Parameters<typeof plantedUse>[2]][] = [
  ["with the numbers of the host", "4-5", { numbers: [4, 5] }],
  ["with the first numbers, which are also those of the host", "0-1", {}],
  ["numbered from 0", "4-5", {}],
  ["numbered from 0, some numbers in common", "1-2", {}],
  ["numbered from 0, without the CPUs of the host", "0-1", { present: "" }],
  ["numbered from 0, by something else than lxcfs", "4-5", { mounts: "" }],
];
for (const [what, allowed, planted] of lxcfsViews) {
  test(`inspect: the CPU pressure of a container is that of the CPUs that its /proc/stat lists, ${what}`, (t) => {
    const idle = container(t, allowed, [0, 0], planted);
    assert.equal(idle.loadPressure, "low", "the rest of the host is busy");
    assert.match(idle.note, /1-min load per effective core: 4, usable CPUs 0% busy over the last 10 s \(low\)/);
    assert.equal(container(t, allowed, [100, 100], planted).loadPressure, "high");
    assert.equal(container(t, allowed, [100, 40], planted).loadPressure, "moderate");
  });
}

test("inspect: a container whose /proc/stat lists as many CPUs as its quota", (t) => {
  const waits = (avg60: number) => ({ ...v2("200000 100000"), "cpu.pressure": `some avg10=0.00 avg60=${avg60}.00 avg300=0.00 total=1` });
  const pressure = (busy: number, files: Record<string, string>) => container(t, "0-15", [busy, busy], {}, files);
  assert.equal(pressure(10, waits(50)).loadPressure, "high", "cgroup v2: its work is on CPUs that are not listed");
  for (const busy of [0, 100]) {
    const { note } = pressure(busy, waits(0));
    assert.match(note, /cannot be measured \(moderate\)/, "cgroup v2: the work of others on the CPUs of the container is not seen");
    assert.doesNotMatch(note, /busy over/);
  }
  assert.match(pressure(0, v2("200000 100000")).note, /cannot be measured \(moderate\)/, "no cpu.pressure to read");
  assert.equal(pressure(100, v1("200000", "-1")).loadPressure, "high", "cgroup v1: the use is that of the container");
  assert.equal(pressure(0, v1("200000", "-1")).loadPressure, "low");
});

test("inspect: a container not measured yet does not take the load average of its host for its own", (t) => {
  const { use, at } = plantedUse(t, "0-1", { usable: 2, mounts: `931 900 0:59 ${LXCFS}` });
  at(0, [[100, 100], [100, 100]]);
  for (const load of [0, 8]) {
    assert.match(inspect(t, {}, { cores: 2, load, cpuUse: use }).pressure.note, /how busy the CPUs of this container are cannot be measured \(moderate\)/);
  }
});

test("inspect: a container left all the CPUs of its host has the pressure of the load average", (t) => {
  const pressure = container(t, "0-1", [0, 0], { present: "0-1" });
  assert.equal(pressure.loadPressure, "high");
  assert.doesNotMatch(pressure.note, /busy|measured/);
});

test("cpu use: a container given other CPUs is measured again from then on", (t) => {
  const changes: [string, [number, number][], number[]][] = [
    ["8-9", [[90_000, 100], [90_000, 100]], [0, 1]],
    ["2-3,8-9", [[1100, 100], [1100, 100], [100, 100], [100, 100]], [2, 3, 8, 9]],
    ["2-3", [[1100, 100]], [0]],
  ];
  for (const [allowed, cpus, numbers] of changes) {
    const { use, at, set } = plantedUse(t, "2-3", { usable: 2, mounts: `931 900 0:59 ${LXCFS}` });
    at(0, [[100, 100], [100, 100]], numbers.length > 2 ? [2, 3] : [0, 1]);
    use.sample();
    set(allowed);
    at(10_000, cpus, numbers);
    assert.equal(use.lastMinute(), null, `before a sample of ${allowed}`);
    use.sample();
    at(20_000, cpus.map(([busy, idle]) => [busy, idle + 1000]), numbers);
    assert.deepEqual(use.lastMinute(), { busy: 0, allowed: cpus.length, seconds: 10 });
  }
});

test("inspect: a daemon left some of the CPUs of its container has the pressure of these, or none", (t) => {
  const pinned = (allowed: string, busy: number[], numbers?: number[]) => container(t, allowed, busy, { usable: 1, numbers });
  assert.equal(pinned("4", [100, 0, 0, 0], [4, 5, 6, 7]).loadPressure, "high");
  assert.equal(pinned("4", [0, 100, 100, 100], [4, 5, 6, 7]).loadPressure, "low");
  for (const allowed of ["2", "9"]) {
    assert.match(pinned(allowed, [0, 0, 100, 0]).note, /cannot be measured \(moderate\)/, "numbers from 0 may be those of lxcfs");
  }
  assert.match(pinned("9", [0, 0, 100, 0], [4, 5, 6, 7]).note, /cannot be measured \(moderate\)/, "a CPU that is not listed");
});

test("inspect: the offline CPUs of the host count neither as missing from its container nor as its own", (t) => {
  const offline = "2-15";
  const whole = container(t, "0-15", [0, 0], { offline });
  assert.equal(whole.loadPressure, "high", "all the CPUs online of the host: the load average");
  assert.doesNotMatch(whole.note, /busy|measured/);
  assert.match(container(t, "0,4-15", [0], { offline }).note, /usable CPUs 0% busy over the last 10 s \(low\)/, "the list names CPUs that are offline");
});

test("cpu use: it is that of the last minute, on the CPUs allowed now", (t) => {
  const { use, at, set } = plantedUse(t, "0-1");
  assert.equal(use.lastMinute(), null, "nothing to read");
  use.sample();
  at(0, [[100, 100], [100, 100], [100, 100]]);
  assert.equal(use.lastMinute(), null, "no sample");
  use.sample();
  at(999, [[200, 100], [200, 100], [200, 100]]);
  assert.equal(use.lastMinute(), null, "too short");
  at(30_000, [[3100, 100], [100, 3100], [100, 3100]]);
  assert.deepEqual(use.lastMinute(), { busy: 1, allowed: 2, seconds: 30 });
  use.sample();
  at(90_000, [[3100, 6100], [100, 9100], [6100, 3100]]);
  use.sample();
  assert.deepEqual(use.lastMinute(), { busy: 0, allowed: 2, seconds: 60 }, "what is older than a minute is left out");
  at(7_200_000, [[3100, 700_000], [100, 700_000], [6100, 700_000]]);
  use.sample();
  at(7_210_000, [[4100, 700_000], [1100, 700_000], [6100, 701_000]]);
  assert.deepEqual(use.lastMinute(), { busy: 2, allowed: 2, seconds: 10 }, "nor what a frozen daemon has not seen");
  set("1-2");
  assert.deepEqual(use.lastMinute(), { busy: 1, allowed: 2, seconds: 10 });
  set("0-2");
  assert.equal(use.lastMinute(), null, "all the CPUs");
  use.sample();
  set("0-1");
  assert.equal(use.lastMinute(), null, "samples start again");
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
