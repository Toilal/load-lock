/** The CPU and memory footprint of tracked jobs, a prototype that is off by default (#43). */
import { runCli, startDaemon, tempDir, trackChild, until, type CleanupScope, type DaemonHandle } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatStats } from "../cli/stats.js";
import { FootprintSampler, footprintSupported } from "../core/footprint.js";
import { processIds, procStat } from "../shared/proc-stat.js";
import { loadState } from "../core/persist.js";
import { Machine, defaultConfig } from "../core/state.js";
import { EndedPermits, type EndedPermit } from "../core/stats.js";
import type { Footprint, StatsResult } from "../shared/protocol.js";

const MIB = 1024 ** 2;
const notSampled = footprintSupported() ? false : "sampled on Linux only";

// ------------------------------------------------------------------- sampler

interface Planted {
  pgid: number;
  ppid?: number;
  startTime?: number;
  /** utime, stime, cutime and cstime. */
  ticks: [number, number, number, number];
  rssMib?: number;
}

function plantedProc(t: CleanupScope) {
  const procRoot = tempDir("ll-proc-", t);
  let ms = 0;
  const sampler = new FootprintSampler({ procRoot, now: () => ms });
  return {
    sampler,
    procRoot,
    put(pid: number, { pgid, ppid = 1, startTime = pid, ticks, rssMib }: Planted) {
      const dir = join(procRoot, String(pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "stat"), `${pid} (a) b) R ${ppid} ${pgid} ${pgid} 0 -1 4194304 1 2 3 4 ${ticks.join(" ")} 20 0 1 0 ${startTime} 1000 10`);
      writeFileSync(join(dir, "status"), `Name:\ta\n${rssMib === undefined ? "" : `VmRSS:\t ${rssMib * 1024} kB\n`}Threads:\t1\n`);
    },
    end: (pid: number) => rmSync(join(procRoot, String(pid)), { recursive: true }),
    /** The footprints after `seconds` more. */
    after(seconds: number, jobs = [{ requestId: "r", pgid: 10 }]) {
      ms += seconds * 1000;
      return Object.fromEntries(sampler.sample(jobs));
    },
  };
}

test("sampler: the CPU time of the group since the first sample, and its highest memory", (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: [500, 100, 300, 100], rssMib: 10 });
  p.put(77, { pgid: 77, ticks: [0, 0, 0, 0], rssMib: 900 });
  assert.deepEqual(p.after(0), {}, "one sample tells nothing");
  p.put(11, { pgid: 10, ticks: [150, 50, 0, 0], rssMib: 30 });
  p.put(77, { pgid: 77, ticks: [9000, 0, 0, 0], rssMib: 900 });
  assert.deepEqual(p.after(0.5), {}, "nor do two of them close together");
  p.put(11, { pgid: 10, ticks: [300, 100, 0, 0], rssMib: 5 });
  assert.deepEqual(p.after(1.5), { r: { cores: 2, memoryBytes: 40 * MIB } });
});

/** The CPU seconds counted in each of `steps`, 10 s apart: the processes there, as their pid, parent, own seconds and those of their reaped children. */
function counted(t: CleanupScope, steps: [pid: number, ppid: number, own: number, reaped: number, startTime?: number, pgid?: number][][]): number[] {
  const p = plantedProc(t);
  let there: number[] = [];
  return steps.map((processes, i) => {
    there.filter((pid) => !processes.some(([other]) => other === pid)).forEach(p.end);
    there = processes.map(([pid]) => pid);
    for (const [pid, ppid, own, reaped, startTime, pgid = 10] of processes) p.put(pid, { pgid, ppid, startTime, ticks: [own * 100, 0, reaped * 100, 0] });
    const { r } = p.after(10);
    return r ? Math.round(r.cores * i * 10) : 0;
  });
}

const endings: [string, Parameters<typeof counted>[1], number[]][] = [
  ["reaped by its parent", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 5, 0]], [[10, 1, 0, 7]]], [0, 5, 7]],
  ["never seen, reaped by its parent", [[[10, 1, 0, 0]], [[10, 1, 0, 4]]], [0, 4]],
  ["reaped after its parent was read", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 6, 0]], [[10, 1, 0, 0]], [[10, 1, 0, 6]], [[10, 1, 0, 6]]], [0, 6, 6, 6, 6]],
  ["reaped with its parent by their own", [[[10, 1, 0, 0], [11, 10, 0, 0], [12, 11, 0, 0]], [[10, 1, 0, 0], [11, 10, 1, 0], [12, 11, 5, 0]], [[10, 1, 0, 8]]], [0, 6, 8]],
  ["reaped outside of the group, another running", [[[11, 1, 0, 50], [12, 1, 0, 0]], [[11, 1, 3, 50], [12, 1, 2, 0]], [[12, 1, 9, 0]], [[12, 1, 12, 0]]], [0, 5, 12, 15]],
  ["reaped outside of the group with its parent", [[[11, 1, 0, 0], [12, 11, 0, 0], [13, 1, 0, 0]], [[11, 1, 1, 0], [12, 11, 2, 0], [13, 1, 0, 0]], [[13, 1, 4, 0]]], [0, 3, 7]],
  ["its pid given to another process", [[[10, 1, 0, 0], [11, 1, 0, 0, 5]], [[10, 1, 0, 0], [11, 1, 8, 0, 5]], [[10, 1, 0, 0], [11, 1, 1, 0, 6]]], [0, 8, 9]],
  ["its parent's pid given to another process", [[[11, 1, 0, 0, 5], [12, 11, 0, 0]], [[11, 1, 0, 0, 5], [12, 11, 4, 0]], [[11, 1, 1, 0, 6]]], [0, 4, 5]],
  ["not reaped by its parent, which goes on", [[[10, 1, 0, 50], [11, 10, 20, 0]], [[10, 1, 0, 50], [11, 10, 25, 0]], [[10, 1, 0, 50]], [[10, 1, 3, 50]]], [0, 5, 5, 8]],
  ["reaped outside of the group after its parent, reaped inside", [[[9, 1, 0, 0], [10, 9, 0, 0], [11, 10, 0, 0]], [[9, 1, 0, 0], [10, 9, 1, 0], [11, 10, 6, 0]], [[9, 1, 0, 1]], [[9, 1, 2, 1]]], [0, 7, 7, 9]],
  ["reaped by a parent that ended after its last read", [[[9, 1, 0, 0], [10, 9, 0, 0], [11, 10, 0, 0]], [[9, 1, 0, 0], [10, 9, 0, 0], [11, 10, 6, 0]], [[9, 1, 0, 0], [10, 9, 0, 0]], [[9, 1, 0, 0]], [[9, 1, 0, 7]]], [0, 6, 6, 6, 7]],
  ["reaped by nobody, others never seen after it", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 20, 0]], [[10, 1, 0, 0]], [[10, 1, 0, 0]], [[10, 1, 0, 5]]], [0, 20, 20, 20, 25]],
  ["reaped after others never seen", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 30], [11, 10, 5, 0]], [[10, 1, 0, 35]]], [0, 35, 35]],
  ["reaped by its parent long after it left the group", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 6, 0]], [[10, 1, 0, 0], [11, 10, 7, 0, 11, 11]], [[10, 1, 0, 0], [11, 10, 7, 0, 11, 11]], [[10, 1, 0, 8]]], [0, 6, 7, 7, 8]],
  ["reaped by its parent, never seen in the group", [[[10, 1, 0, 0], [11, 10, 5, 0, 11, 11]], [[10, 1, 0, 0], [11, 10, 9, 0, 11, 11]], [[10, 1, 0, 9]]], [0, 0, 9]],
  ["back in the group that it had left", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 6, 0, 11, 11]], [[10, 1, 0, 0], [11, 10, 8, 0]], [[10, 1, 0, 9]]], [0, 6, 8, 9]],
  ["there before the first sample", [[[10, 1, 0, 0], [11, 10, 30, 0]], [[10, 1, 0, 33]], [[10, 1, 0, 33], [12, 10, 1, 0]]], [0, 3, 4]],
  ["one of many", [[[10, 1, 0, 0], [11, 10, 0, 0], [12, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 4, 0], [12, 10, 4, 0]], [[10, 1, 0, 9], [12, 10, 8, 0]], [[10, 1, 0, 19]]], [0, 8, 17, 19]],
];
for (const [how, steps, seconds] of endings) {
  test(`sampler: the CPU time of a process that ended, ${how}`, (t) => assert.deepEqual(counted(t, steps), seconds));
}

test("sampler: a process that its parent reaps while the group is read is counted once", (t) => {
  const p = plantedProc(t);
  for (const pid of [5, 6]) p.put(pid, { pgid: 10, ticks: [0, 0, 0, 0] });
  const [first, second] = processIds(p.procRoot)!.map(Number);
  const parent = (reaped: number) => p.put(second, { pgid: 10, startTime: 1, ticks: [0, 0, reaped, 0] });
  const child = (own: number) => p.put(first, { pgid: 10, ppid: second, startTime: 2, ticks: [own, 0, 0, 0] });
  parent(0);
  child(0);
  const jobs = [{ requestId: "r", pgid: 10 }];
  let ms = 0;
  let reaps = false;
  const sampler = new FootprintSampler({
    procRoot: p.procRoot,
    now: () => ms,
    readStat: (pid) => {
      const stat = procStat(pid, p.procRoot);
      if (reaps && pid === first) {
        reaps = false;
        p.end(first);
        parent(600);
      }
      return stat;
    },
  });
  sampler.sample(jobs);
  child(600);
  ms = 6_000;
  reaps = true;
  assert.equal(sampler.sample(jobs).get("r")!.cores, 1);
});

test("sampler: a job no longer asked for is forgotten, and no job means no read", (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: [0, 0, 0, 0], rssMib: 8 });
  p.after(0);
  p.after(5, []);
  p.put(10, { pgid: 10, ticks: [900, 0, 0, 0], rssMib: 1 });
  assert.deepEqual(p.after(5), {});
  assert.deepEqual(p.after(2), { r: { cores: 0, memoryBytes: MIB } });

  const unread = new FootprintSampler({ procRoot: p.procRoot });
  Object.defineProperty(unread, "readGroups", { value: () => assert.fail("/proc was read") });
  assert.equal(unread.sample([]).size, 0);
  assert.throws(() => unread.sample([{ requestId: "r", pgid: 10 }]), /was read/);
});

test("sampler: a group that is gone keeps its last figures; without a /proc there is none", (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: [0, 0, 0, 0], rssMib: 8 });
  p.after(0);
  p.end(10);
  assert.deepEqual(p.after(5), {});
  rmSync(p.procRoot, { recursive: true });
  assert.deepEqual(p.after(5), {});
});

// --------------------------------------------------------------------- stats

const NOW = 10_000_000;
const ON = { on: true, supported: true };
const report = (footprints: StatsResult["footprints"], ...permits: Partial<EndedPermit>[]): StatsResult => {
  const ended = new EndedPermits();
  for (const p of permits) ended.add({ operation: "op", agentId: "a", waitMs: 0, heldMs: 0, reclaimed: false, ...p });
  return { since: NOW - 60_000, ...ended.report(), footprints };
};
const used = (cores: number, mib: number): { footprint: Footprint } => ({ footprint: { cores, memoryBytes: mib * MIB } });

test("stats: the median cores and the highest memory of the completed permits that were sampled", () => {
  const { operations, agents } = report(ON, used(1, 100), used(4, 300), used(2, 200), {}, { ...used(99, 9999), reclaimed: true });
  assert.deepEqual(operations[0].footprint, { count: 3, medianCores: 2, highestMemoryBytes: 300 * MIB });
  assert.equal(operations[0].completed.count, 4);
  assert.ok(!("footprint" in agents[0]));
  assert.equal(report(ON, used(1, 1), used(2, 1)).operations[0].footprint!.medianCores, 1.5);
  assert.ok(!("footprint" in report(ON, {}).operations[0]));
});

test("stats text: the footprint table comes with the sampling, and says what it is", () => {
  const permits = [{ operation: "build", ...used(3.14, 512) }, { operation: "claimed" }];
  const on = formatStats(report(ON, ...permits), NOW, 120);
  assert.match(on, /\n +cores +memory\nfootprint +median +highest\nbuild +3\.1 +512Mi\n\n/);
  assert.match(on, /samples of the process group of tracked jobs; what left the group, as a container, is missed/);
  assert.match(formatStats(report(ON, {}), NOW, 120), /\ncores, memory: sampled, no job measured yet\n/);
  for (const width of [120, 80, 40, 30]) {
    const [measured, plain] = [report(ON, ...permits), report(undefined, ...permits.map(({ operation }) => ({ operation })))].map((r) => formatStats(r, NOW, width).split("\n\n"));
    assert.deepEqual([measured[1], measured[3]], [plain[1], plain[2]], "the other tables stay as they are");
    assert.match(measured[2], /3\.1 +512Mi$/);
    assert.ok(measured[2].split("\n").every((l) => l.length <= width), measured[2]);
  }
  assert.match(formatStats(report({ on: false, supported: true }, ...permits), NOW, 120), /3\.1 +512Mi/, "figures taken before it was turned off");

  for (const footprints of [undefined, { on: false, supported: true }, { on: false, supported: false }]) {
    assert.doesNotMatch(formatStats(report(footprints, {}), NOW, 120), /cores|memory/);
  }
  const elsewhere = { on: true, supported: false };
  for (const text of [formatStats(report(elsewhere, {}), NOW, 120), formatStats(report(elsewhere), NOW, 120)]) {
    assert.match(text, /\ncores, memory: not sampled on this platform, Linux only(\n|$)/);
    assert.doesNotMatch(text, /samples of/);
  }
});

test("the sampling is for Linux alone", () => {
  assert.deepEqual((["linux", "darwin", "win32", "freebsd"] as const).map(footprintSupported), [true, false, false, false]);
});

// -------------------------------------------------------------------- daemon

const BUSY = "const kept = Buffer.alloc(64 * 1024 * 1024, 1); const end = Date.now() + 2500; while (Date.now() < end); process.exit(kept[0] - 1)";
const setSampling = (d: DaemonHandle, value: "on" | "off") => runCli(d, ["configure", "--sample-footprint", value, "--reason", "try it"]);
const statsOf = async (d: DaemonHandle): Promise<StatsResult> => JSON.parse((await runCli(d, ["stats", "--json"])).stdout);
const runBusy = (d: DaemonHandle) => runCli(d, ["run", "--op-key", "busy", "--", process.execPath, "-e", BUSY]);

test("with sampling on, the stats give the CPU and the memory of a tracked job, and none for the others", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  assert.equal((await setSampling(d, "on")).code, 0);
  const c = d.client();

  const untracked = await c.request("acquire", { agentId: "a", opKey: "untracked", reason: "r" });
  await c.request("mark_started", { permitToken: untracked.entry.permitToken });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  await c.request("release", { permitToken: untracked.entry.permitToken });

  const child = trackChild(spawn("sleep", ["1.5"], { stdio: "ignore" }), t);
  const alone = await c.request("acquire", { agentId: "a", opKey: "pid alone", reason: "r" });
  await c.request("start_job", { permitToken: alone.entry.permitToken, pid: child.pid! });
  await until("its permit ends", async () => (await c.request("status")).pools[0].used === 0);

  assert.equal((await runBusy(d)).code, 0);
  const { operations, footprints } = await statsOf(d);
  assert.deepEqual(footprints, { on: true, supported: true });
  assert.deepEqual(operations.map((o) => [o.operation, o.footprint?.count]), [["busy", 1], ["pid alone", undefined], ["untracked", undefined]]);
  const { medianCores, highestMemoryBytes } = operations[0].footprint!;
  assert.ok(medianCores > 0.1 && medianCores < 2, String(medianCores));
  assert.ok(highestMemoryBytes > 64 * MIB && highestMemoryBytes < 1024 * MIB, String(highestMemoryBytes));
  assert.match((await runCli(d, ["stats"])).stdout, /\nbusy .* \d\.\d +\d+(\.\d)?Mi\n/);
});

test("nothing is sampled until the setting is on; it outlives a restart and is turned off again", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  assert.equal((await runBusy(d)).code, 0);
  const before = await statsOf(d);
  assert.deepEqual([before.operations[0].footprint, before.footprints!.on], [undefined, false]);

  await setSampling(d, "on");
  await d.stop();
  await d.respawn();
  assert.equal((await runBusy(d)).code, 0);
  assert.equal((await statsOf(d)).operations[0].footprint?.count, 1);

  await setSampling(d, "off");
  assert.equal((await runBusy(d)).code, 0);
  const after = await statsOf(d);
  assert.deepEqual([after.operations[0].completed.count, after.operations[0].footprint?.count, after.footprints!.on], [2, 1, false]);
});

test("a job has no figure once the sampling is turned off before its end, turned on again or not", () => {
  const m = new Machine(Date.now, defaultConfig());
  const set = (sampleFootprint: boolean) => m.configure({ expectedVersion: m.config.version, changes: { sampleFootprint }, reason: "r", author: "t" });
  let jobs = 0;
  const countOf = (...then: (() => void)[]) => {
    const { entry } = m.acquire({ agentId: "a", opKey: `op${jobs++}`, reason: "r" });
    m.recordFootprint(entry!.requestId, { cores: 1, memoryBytes: 1 });
    then.forEach((step) => step());
    m.release(entry!.permitToken!);
    return m.stats().operations[0].footprint?.count;
  };
  set(true);
  assert.equal(countOf(), 1);
  assert.equal(countOf(() => m.configure({ expectedVersion: m.config.version, changes: { maxWaitMs: 1 }, reason: "r", author: "t" })), 1, "another setting");
  assert.equal(countOf(() => set(true)), 1, "already on");
  assert.equal(countOf(() => set(false)), undefined);
  set(true);
  assert.equal(countOf(() => set(false), () => set(true)), undefined);
});

test("grants, queueing and offers are the same with the sampling on", async (t) => {
  const events = async (sampling: "on" | "off") => {
    const d = await startDaemon(t);
    await setSampling(d, sampling);
    const c = d.client();
    const ask = (agentId: string) => c.request("acquire", { agentId, opKey: "op", reason: "r" });
    const start = async (permitToken: string) => {
      const child = trackChild(spawn(process.execPath, ["-e", "const end = Date.now() + 1500; while (Date.now() < end);"], { stdio: "ignore", detached: true }), t);
      await c.request("start_job", { permitToken, pid: child.pid!, pgid: child.pid! });
    };
    const offerOf = async (agentId: string) => {
      await until(`${agentId} gets an offer`, async () => (await c.request("pending", { agentId })).offers.length > 0);
      return (await c.request("pending", { agentId })).offers[0].offerToken!;
    };
    const first = await ask("first");
    for (const agentId of ["second", "third"]) await ask(agentId);
    await start(first.entry.permitToken);
    const second = await c.request("claim", { offerToken: await offerOf("second") });
    await start(second.entry.permitToken!);
    await c.request("decline", { offerToken: await offerOf("third") });
    return (await c.request("events")).events.map((e: { type: string; targetAgent: string }) => `${e.type} ${e.targetAgent}`);
  };
  const [on, off] = await Promise.all([events("on"), events("off")]);
  assert.deepEqual(on, off);
  assert.ok(on.includes("auto_released second") && on.includes("declined third"), on.join(", "));
});

test("a config file without the setting leaves it off, and a bad value gives way to off", (t) => {
  const dir = tempDir("ll-footprint-", t);
  const load = (config: object) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ config: { version: 3, pools: { heavy: { capacity: 1 } }, ...config }, history: [] }));
    return loadState(dir);
  };
  const old = load({});
  assert.deepEqual([old.config.sampleFootprint, old.problems], [false, []]);
  assert.equal(load({ sampleFootprint: true }).config.sampleFootprint, true);
  const bad = load({ sampleFootprint: "on" });
  assert.equal(bad.config.sampleFootprint, false);
  assert.match(bad.problems[0], /sampleFootprint must be a boolean; using the default, false$/);
});
