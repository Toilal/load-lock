/** The CPU and memory footprint of tracked jobs, from samples of their processes (#43, #192). */
import { runCli, startDaemon, tempDir, trackChild, until, type CleanupScope, type DaemonHandle } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { formatStats } from "../cli/stats.js";
import { FootprintSampler, type FollowedJob } from "../core/footprint.js";
import { Pace } from "../core/footprint-worker.js";
import { Footprints } from "../core/footprints.js";
import { type JobProcess, ProcReader, footprintSupported } from "../core/process-readers.js";
import { ProportionalMemory } from "../core/proportional-memory.js";
import { jobMark, JOB_MARK_ENV } from "../shared/job-mark.js";
import { processIds, procStat } from "../shared/proc-stat.js";
import { loadState } from "../core/persist.js";
import { Machine, defaultConfig } from "../core/state.js";
import { EndedPermits, type EndedPermit } from "../core/stats.js";
import type { Footprint, JobMeasure, StatsResult } from "../shared/protocol.js";

const MIB = 1024 ** 2;
const UNUSED = { onLowered: () => assert.fail("lowered"), onRefused: () => assert.fail("refused") };
const notSampled = process.platform === "linux" ? false : "checked on Linux";

// ------------------------------------------------------------------- sampler

interface Planted {
  pgid: number;
  ppid?: number;
  startTime?: number;
  /** utime, stime, cutime and cstime. */
  ticks: [number, number, number, number];
  /** Proportional memory. */
  mib?: number;
  /** Memory backed by no file: the same unless told. */
  ownMib?: number;
  /** Its proportional part of that: all of it unless told. */
  ownPartMib?: number;
  mark?: string;
  /** Still running the program of its parent. */
  forked?: boolean;
  /** Still running in the memory of this other process itself. */
  twinOf?: number;
  /** What tells the run of its program; 0 for a process of another user. */
  program?: number;
}

const JOB: FollowedJob = { requestId: "r", pid: 10, pgid: 10 };
const figures = (cores: number, sampledMs: number, mib: number): Footprint => ({ cores, sampledMs, memoryBytes: mib * MIB, memory: "pss" });

function plantedProc(t: CleanupScope) {
  const procRoot = tempDir("ll-proc-", t);
  let ms = 0;
  const now = () => ms;
  mkdirSync(join(procRoot, "self"));
  writeFileSync(join(procRoot, "self", "smaps_rollup"), "");
  const sampler = new FootprintSampler(new ProcReader({ procRoot, now }), now);
  return {
    sampler,
    procRoot,
    put(pid: number, { pgid, ppid = 1, startTime = pid, ticks, mib, ownMib = mib, ownPartMib = ownMib, mark, forked, twinOf = pid, program = forked ? ppid : pid }: Planted) {
      const dir = join(procRoot, String(pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "stat"), `${pid} (a) b) R ${ppid} ${pgid} ${pgid} 0 -1 ${0x400000 + (forked ? 0x40 : 0)} 1 2 3 4 ${ticks.join(" ")} 20 0 1 0 ${startTime} 1000 10 0 1 1 ${program} 0`);
      writeFileSync(join(dir, "environ"), `A=b\0${mark ? `${JOB_MARK_ENV}=${mark}\0` : ""}`);
      if (mib === undefined || ownMib === undefined || ownPartMib === undefined) return;
      writeFileSync(join(dir, "smaps_rollup"), `Rss: ${twinOf} kB\nPss: ${mib * 1024} kB\nPss_Anon: ${ownPartMib * 1024} kB\nAnonymous: ${ownMib * 1024} kB\n`);
      writeFileSync(join(dir, "statm"), `9999 ${ownMib * 256 + 100} 100 1 0 1 0`);
    },
    end: (pid: number) => rmSync(join(procRoot, String(pid)), { recursive: true }),
    /** The footprints after `seconds` more. */
    async after(seconds: number, jobs: FollowedJob[] = [JOB]) {
      ms += seconds * 1000;
      return Object.fromEntries(await sampler.sample(jobs));
    },
  };
}

test("sampler: the CPU time of the job since the first sample, and its highest memory", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: [500, 100, 300, 100], mib: 10 });
  p.put(77, { pgid: 77, ticks: [0, 0, 0, 0], mib: 900 });
  assert.deepEqual(await p.after(0), {}, "one sample tells nothing");
  p.put(11, { pgid: 10, ticks: [150, 50, 0, 0], mib: 30 });
  p.put(77, { pgid: 77, ticks: [9000, 0, 0, 0], mib: 900 });
  assert.deepEqual(await p.after(0.5), {}, "nor do two of them close together");
  p.put(11, { pgid: 10, ticks: [300, 100, 0, 0], mib: 5 });
  assert.deepEqual(await p.after(1.5), { r: figures(2, 2000, 40) });
});

test("sampler: what a job used before its first sample counts when it has just started", async (t) => {
  const p = plantedProc(t);
  const job = { ...JOB, startedAt: 0 };
  p.put(10, { pgid: 10, ticks: [100, 0, 100, 0], mib: 1 });
  await p.after(0, [job]);
  p.put(10, { pgid: 10, ticks: [200, 0, 100, 0], mib: 1 });
  assert.deepEqual(await p.after(2, [job]), { r: figures(1.5, 2000, 1) });
});

const MARK = "f00d";
const MARKED: FollowedJob = { requestId: "r", pid: 10, mark: MARK };
const IDLE: [number, number, number, number] = [0, 0, 0, 0];

test("sampler: the average of a job runs from its start, however late its first sample is", async (t) => {
  const p = plantedProc(t);
  const job = { ...JOB, startedAt: 0 };
  p.put(10, { pgid: 10, ticks: [300, 0, 0, 0], mib: 1 });
  assert.deepEqual(await p.after(3, [job]), { r: figures(1, 3000, 1) }, "a single sample is enough then");
  p.put(10, { pgid: 10, ticks: [400, 0, 0, 0], mib: 1 });
  assert.deepEqual(await p.after(1, [job]), { r: figures(1, 4000, 1) });
});

test("a job keeps its start in all that the thread is told of it, and another process has none", async (t) => {
  const file = join(tempDir("ll-told-", t), "told");
  const code = `import { parentPort } from "node:worker_threads"; import { appendFileSync } from "node:fs"; parentPort.on("message", (jobs) => appendFileSync(${JSON.stringify(file)}, JSON.stringify(jobs) + "\\n"));`;
  const footprints = new Footprints({ ...UNUSED, onFootprint: () => {}, onFailure: (failure) => assert.fail(failure), worker: new URL(`data:text/javascript,${encodeURIComponent(code)}`) });
  t.after(() => footprints.stop());
  const [a, b, attached] = ["a", "b", "attached"].map((requestId) => ({ ...JOB, requestId }));
  const before = Date.now();
  footprints.follow({ jobs: [a], lower: false }, "a");
  footprints.follow({ jobs: [a, b], lower: false }, "b");
  footprints.follow({ jobs: [a, b, attached], lower: false });
  footprints.follow({ jobs: [attached], lower: false });
  footprints.follow({ jobs: [attached, a], lower: false });
  const told = () => readFileSync(file, "utf8").trim().split("\n").map((line): FollowedJob[] => JSON.parse(line).jobs);
  await until("all is told", () => existsSync(file) && told().length === 5);
  const [first, second, third, , last] = told();
  assert.ok(Math.abs(first[0].startedAt! - before) < 5_000);
  assert.deepEqual([second[0], third[0]], [first[0], first[0]]);
  assert.deepEqual([third[1], third[2].startedAt], [second[1], undefined]);
  assert.equal(last[1].startedAt, undefined, "not followed meanwhile");
});

test("sampler: descendants in other groups, orphans once seen and marked processes are of the job, no other", async (t) => {
  const p = plantedProc(t);
  p.put(5, { pgid: 5, ppid: 1, ticks: IDLE, mib: 1000 });
  p.put(10, { pgid: 10, ticks: IDLE, mib: 1 });
  p.put(11, { pgid: 11, ppid: 10, ticks: IDLE, mib: 2 });
  p.put(12, { pgid: 12, ppid: 11, ticks: IDLE, mib: 4 });
  p.put(13, { pgid: 10, ppid: 1, ticks: IDLE, mib: 2000 });
  await p.after(0, [MARKED]);
  p.end(11);
  p.put(12, { pgid: 12, ppid: 1, ticks: [100, 0, 0, 0], mib: 4 });
  p.put(20, { pgid: 20, ppid: 1, ticks: [100, 0, 0, 0], mib: 8, mark: MARK });
  p.put(21, { pgid: 21, ppid: 20, ticks: IDLE, mib: 16 });
  p.put(22, { pgid: 22, ppid: 1, ticks: [9000, 0, 0, 0], mib: 4000, mark: "beef" });
  p.put(23, { pgid: 23, ppid: 5, ticks: [9000, 0, 0, 0], mib: 4000 });
  assert.deepEqual(await p.after(2, [MARKED]), { r: figures(1, 2000, 1 + 4 + 8 + 16) });
});

test("sampler: a process whose environment is empty, as it replaces its program, is looked at again", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 1 });
  p.put(20, { pgid: 20, ppid: 1, ticks: IDLE, mib: 8 });
  writeFileSync(join(p.procRoot, "20", "environ"), "");
  await p.after(0, [MARKED]);
  p.put(20, { pgid: 20, ppid: 1, ticks: [300, 0, 0, 0], mib: 8, mark: MARK });
  assert.deepEqual(await p.after(3, [MARKED]), { r: figures(1, 3000, 9) });
});

test("sampler: a process given the pid of another is not of the job", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, startTime: 100, ticks: IDLE, mib: 1 });
  p.put(11, { pgid: 11, ppid: 10, startTime: 50, ticks: IDLE, mib: 500 });
  p.put(12, { pgid: 12, ppid: 10, startTime: 101, ticks: IDLE, mib: 2 });
  await p.after(0, [MARKED]);
  p.put(10, { pgid: 9, startTime: 200, ticks: [900, 0, 0, 0], mib: 500 });
  assert.deepEqual(await p.after(2, [MARKED]), { r: figures(0, 2000, 3) }, "neither an older child nor the pid of the command given again");
});

test("sampler: a job in another is in both", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 1 });
  await p.after(0, [MARKED]);
  p.put(20, { pgid: 20, ppid: 10, ticks: IDLE, mib: 2 });
  p.put(21, { pgid: 21, ppid: 1, ticks: IDLE, mib: 4, mark: "beef" });
  const jobs = [MARKED, { requestId: "inner", pid: 20, mark: "beef" }];
  await p.after(1, jobs);
  const { r, inner } = await p.after(2, jobs);
  assert.deepEqual([r.memoryBytes, inner.memoryBytes], [3 * MIB, 6 * MIB]);
});

test("sampler: between two readings of the shared memory, a process counts for what it gained", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 50, ownMib: 20 });
  await p.after(0);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 9999, ownMib: 30 });
  assert.equal((await p.after(1)).r.memoryBytes, 60 * MIB, "not read again so soon");
});

/** The CPU seconds counted in each of `steps`, 10 s apart: the processes there, as their pid, parent, own seconds and those of their reaped children. */
async function counted(t: CleanupScope, steps: [pid: number, ppid: number, own: number, reaped: number, startTime?: number, pgid?: number][][]): Promise<number[]> {
  const p = plantedProc(t);
  let there: number[] = [];
  const seconds: number[] = [];
  for (const [i, processes] of steps.entries()) {
    there.filter((pid) => !processes.some(([other]) => other === pid)).forEach(p.end);
    there = processes.map(([pid]) => pid);
    for (const [pid, ppid, own, reaped, startTime, pgid = 10] of processes) p.put(pid, { pgid, ppid, startTime, ticks: [own * 100, 0, reaped * 100, 0] });
    const { r } = await p.after(10);
    seconds.push(r ? Math.round(r.cores * i * 10) : 0);
  }
  return seconds;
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
  ["reaped by its parent, always in another group", [[[10, 1, 0, 0], [11, 10, 5, 0, 11, 11]], [[10, 1, 0, 0], [11, 10, 9, 0, 11, 11]], [[10, 1, 0, 9]]], [0, 4, 4]],
  ["back in the group that it had left", [[[10, 1, 0, 0], [11, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 6, 0, 11, 11]], [[10, 1, 0, 0], [11, 10, 8, 0]], [[10, 1, 0, 9]]], [0, 6, 8, 9]],
  ["there before the first sample", [[[10, 1, 0, 0], [11, 10, 30, 0]], [[10, 1, 0, 33]], [[10, 1, 0, 33], [12, 10, 1, 0]]], [0, 3, 4]],
  ["one of many", [[[10, 1, 0, 0], [11, 10, 0, 0], [12, 10, 0, 0]], [[10, 1, 0, 0], [11, 10, 4, 0], [12, 10, 4, 0]], [[10, 1, 0, 9], [12, 10, 8, 0]], [[10, 1, 0, 19]]], [0, 8, 17, 19]],
];
for (const [how, steps, seconds] of endings) {
  test(`sampler: the CPU time of a process that ended, ${how}`, async (t) => assert.deepEqual(await counted(t, steps), seconds));
}

test("sampler: a process that its parent reaps while the job is read is counted once", async (t) => {
  const p = plantedProc(t);
  for (const pid of [5, 6]) p.put(pid, { pgid: 10, ticks: [0, 0, 0, 0] });
  const [first, second] = processIds(p.procRoot)!.map(Number);
  const parent = (reaped: number) => p.put(second, { pgid: 10, startTime: 1, ticks: [0, 0, reaped, 0] });
  const child = (own: number) => p.put(first, { pgid: 10, ppid: second, startTime: 2, ticks: [own, 0, 0, 0] });
  parent(0);
  child(0);
  const jobs = [JOB];
  let ms = 0;
  let reaps = false;
  const now = () => ms;
  const reader = new ProcReader({
    procRoot: p.procRoot,
    now,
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
  const sampler = new FootprintSampler(reader, now);
  await sampler.sample(jobs);
  child(600);
  ms = 6_000;
  reaps = true;
  assert.equal((await sampler.sample(jobs)).get("r")!.cores, 1);
});

test("sampler: a job no longer asked for is forgotten, and no job means no read", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 8 });
  await p.after(0);
  await p.after(5, []);
  p.put(10, { pgid: 10, ticks: [900, 0, 0, 0], mib: 1 });
  assert.deepEqual(await p.after(5), {});
  assert.deepEqual(await p.after(2), { r: figures(0, 2000, 1) });

  const unread = new FootprintSampler({ memory: "rss", share: 1, read: () => assert.fail("the processes were read") });
  assert.equal((await unread.sample([])).size, 0);
  await assert.rejects(unread.sample([JOB]), /were read/);
});

test("sampler: a job that is gone gives nothing more, and a /proc that cannot be read fails", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 8 });
  await p.after(0);
  p.end(10);
  assert.deepEqual(await p.after(5), {});
  rmSync(p.procRoot, { recursive: true });
  await assert.rejects(p.after(5), /cannot be read/);
});

test("sampler: what forked processes share counts once, and what each allocated since counts whole", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 100 });
  await p.after(0);
  const forked = { pgid: 10, ppid: 10, ticks: IDLE, forked: true };
  const share = (own: number, since: number) => ({ mib: own / 4 + since, ownMib: own + since, ownPartMib: own / 4 + since });
  p.put(10, { pgid: 10, ticks: IDLE, ...share(100, 0) });
  for (const pid of [11, 12, 13]) p.put(pid, { ...forked, ...share(100, 0) });
  assert.equal((await p.after(1)).r.memoryBytes, 100 * MIB, "nothing allocated since");

  p.put(10, { pgid: 10, ticks: IDLE, ...share(100, 300) });
  for (const pid of [11, 12, 13]) p.put(pid, { ...forked, ...share(100, 150) });
  assert.equal((await p.after(0.5)).r.memoryBytes, (100 + 300 + 3 * 150) * MIB, "before they are read again");
  assert.equal((await p.after(10)).r.memoryBytes, (100 + 300 + 3 * 150) * MIB, "once they are");
});

const FORKED = { pgid: 10, ppid: 10, ticks: IDLE, forked: true };
/** What `statm` tells of the pages of files of a planted process. */
const FILE_MIB = 100 / 256;

test("sampler: a process that still runs in the memory of its parent itself counts once", async (t) => {
  for (const workers of [0, 1]) {
    const p = plantedProc(t);
    const memory = { mib: 110 - 50 * workers, ownMib: 100, ownPartMib: 100 - 50 * workers };
    p.put(10, { pgid: 10, ticks: IDLE, ...memory });
    if (workers) p.put(11, { ...FORKED, mib: 50, ownMib: 100, ownPartMib: 50 });
    let highest = 0;
    for (const pid of [20, 21, 22, 23]) {
      p.put(pid, { ...FORKED, ...memory, twinOf: 10 });
      highest = (await p.after(5)).r?.memoryBytes ?? 0;
      p.end(pid);
    }
    assert.equal(highest, 110 * MIB, `${workers} workers`);
  }
});

test("sampler: a forked process that ended and was not waited for does not keep the others from being read", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 250, ownMib: 300, ownPartMib: 250 });
  p.put(11, { ...FORKED, mib: 150, ownMib: 200, ownPartMib: 150 });
  p.put(12, FORKED);
  writeFileSync(join(p.procRoot, "12", "statm"), "0 0 0 0 0 0 0");
  writeFileSync(join(p.procRoot, "12", "smaps_rollup"), "");
  await p.after(0);
  assert.equal((await p.after(1)).r.memoryBytes, 400 * MIB);
});

test("sampler: forked processes count together, wherever their parent went and whatever it still holds", async (t) => {
  for (const [name, parent] of [
    ["its parent ended", { mib: 40, ownMib: 100, ownPartMib: 40 }],
    ["it freed what they have", { mib: 1, ownMib: 1 }],
    ["it runs another program", { mib: 1, ownMib: 1, program: 99 }],
  ] as const) {
    const p = plantedProc(t);
    p.put(10, { pgid: 10, ticks: IDLE, ...parent });
    for (const pid of [11, 12]) p.put(pid, { ...FORKED, ppid: name === "its parent ended" ? 1 : 10, mib: 40, ownMib: 100, ownPartMib: 40, program: 10 });
    await p.after(0);
    const inAll = name === "its parent ended" ? 120 : 81;
    assert.equal((await p.after(1)).r.memoryBytes, Math.max(100 + (name === "it runs another program" ? 1 : 0), inAll) * MIB, name);
  }
});

test("sampler: what is not read yet is never made up, and never lost", async (t) => {
  const p = plantedProc(t);
  const put = (pid: number, ownMib: number) => {
    p.put(pid, { ...FORKED, ppid: 1, program: 10, mib: ownMib, ownMib });
    rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
  };
  put(10, 300);
  await p.after(0);
  put(10, 1);
  for (let pid = 11; pid < 16; pid++) {
    put(pid, 300);
    await p.after(1);
  }
  assert.equal((await p.after(1)).r.memoryBytes, (300 + FILE_MIB) * MIB, "all have the same 300 MiB");
  for (let pid = 11; pid < 16; pid++) put(pid, 400);
  assert.equal((await p.after(1)).r.memoryBytes, (1 + 5 * 100 + FILE_MIB) * MIB, "what each gained is its own");
  for (let pid = 11; pid < 16; pid++) p.end(pid);
  for (let pid = 21; pid < 26; pid++) put(pid, 520);
  assert.equal((await p.after(1)).r.memoryBytes, (1 + 5 * 120 + FILE_MIB) * MIB, "and what each has beyond all that came before");
});

test("sampler: workers that live through one sample only count whole, long after the start of the job too", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 300 });
  for (let i = 0; i < 20; i++) await p.after(2);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 60, ownMib: 300, ownPartMib: 60 });
  for (const pid of [11, 12, 13, 14]) p.put(pid, { ...FORKED, mib: 210, ownMib: 450, ownPartMib: 210 });
  assert.equal((await p.after(2)).r.memoryBytes, (300 + 4 * 150) * MIB);
});

test("sampler: workers first seen with their parent count for what they have beyond it, read or not", async (t) => {
  for (const program of [10, 0]) {
    const p = plantedProc(t);
    p.put(10, { pgid: 10, ticks: IDLE, mib: 310, program });
    for (const pid of [11, 12, 13, 14]) p.put(pid, { ...FORKED, mib: 330, program });
    p.put(15, { ...FORKED, ppid: 14, mib: 370, program });
    for (const pid of [10, 11, 12, 13, 14, 15]) rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
    await p.after(0);
    assert.equal((await p.after(1)).r.memoryBytes, (310 + 4 * 20 + 40 + FILE_MIB) * MIB, program ? "not read" : "of another user");
  }
});

test("sampler: workers that replace others while no reading is allowed add to all that their parent holds", async (t) => {
  const p = plantedProc(t);
  const workers = (pids: number[], own: number, part: number) => pids.forEach((pid) => p.put(pid, { ...FORKED, mib: part, ownMib: own, ownPartMib: part }));
  p.put(10, { pgid: 10, ticks: IDLE, mib: 100, ownMib: 500, ownPartMib: 100 });
  workers([11, 12, 13, 14], 505, 105);
  await p.after(0);
  [11, 12, 13, 14].forEach(p.end);
  workers([21, 22, 23, 24], 560, 160);
  for (const pid of [10, 21, 22, 23, 24]) rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
  assert.equal((await p.after(1)).r.memoryBytes, (500 + 4 * 60 + FILE_MIB) * MIB);
});

test("sampler: a process that the kernel protects keeps its estimate among others that are read", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 2, ownMib: 10, ownPartMib: 2 });
  for (const pid of [11, 12, 13, 14]) {
    p.put(pid, { ...FORKED, mib: 210 });
    rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
  }
  await p.after(0);
  assert.equal((await p.after(1)).r.memoryBytes, (10 + 4 * 200) * MIB);
});

test("sampler: a process that the kernel protects does not count again what is read of those forked from it", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 100, ownMib: 500, ownPartMib: 100 });
  rmSync(join(p.procRoot, "10", "smaps_rollup"));
  for (const pid of [11, 12, 13, 14]) p.put(pid, { ...FORKED, mib: 100, ownMib: 500, ownPartMib: 100 });
  await p.after(0);
  assert.equal((await p.after(1)).r.memoryBytes, 500 * MIB);
});

test("sampler: runs of a program that have the same address, as the system does not draw it, count each for its own", async (t) => {
  const p = plantedProc(t);
  for (const pid of [10, 11, 12]) p.put(pid, { pgid: 10, ticks: IDLE, mib: 100, program: 7 });
  p.put(13, { ...FORKED, ppid: 12, mib: 100, program: 7 });
  for (const pid of [10, 11, 12, 13]) rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
  await p.after(0);
  assert.equal((await p.after(1)).r.memoryBytes, (300 + FILE_MIB) * MIB);
});

test("sampler: a process alone is read again when its files change, else rarely", async (t) => {
  const p = plantedProc(t);
  const put = (mib: number, filePages: number) => {
    p.put(10, { pgid: 10, ticks: IDLE, mib, ownMib: 10 });
    writeFileSync(join(p.procRoot, "10", "statm"), `9999 ${10 * 256 + filePages} ${filePages} 1 0 1 0`);
  };
  put(15, 5 * 256);
  await p.after(0);
  put(16, 5 * 256);
  assert.equal((await p.after(3)).r.memoryBytes, 15 * MIB);
  put(16, 6 * 256);
  assert.equal((await p.after(0.1)).r.memoryBytes, 16 * MIB, "its files changed");
  put(17, 6 * 256);
  assert.equal((await p.after(21)).r.memoryBytes, 17 * MIB);
});

test("sampler: a process alone is read again once others came, as they may share its files", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 50, ownMib: 10 });
  await p.after(0);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 40, ownMib: 10 });
  p.put(11, { pgid: 10, ppid: 10, ticks: IDLE, mib: 30, ownMib: 10 });
  await p.after(1);
  assert.equal((await p.after(2)).r.memoryBytes, (10 + 30 + 10 + 20) * MIB);
});

test("the memory of processes that come is read, however long the others were read again", () => {
  const PROCESS: JobProcess = { pid: 10, ppid: 1, start: 1, ownMs: 0, reapedMs: 0, program: "a" };
  const pair = [PROCESS, { ...PROCESS, pid: 11, forked: true }];
  const others = [20, 21, 22].map((pid) => ({ ...PROCESS, pid, program: "b", forked: pid > 20 }));
  for (let samples = 20; samples < 30; samples++) {
    let [now, spent] = [0, 0];
    const file = (pid: number, name: string) => {
      if (name === "statm") return "9999 25700 100";
      spent += 7;
      return `Rss: ${pid} kB\nPss: 51200 kB\nAnonymous: 102400 kB\nPss_Anon: 51200 kB\n`;
    };
    const memoryOf = new ProportionalMemory({ file, now: () => now, threadMs: () => spent, pageBytes: 4096 }).ofJob();
    for (; now < samples * 2_000; now += 2_000) memoryOf(pair);
    assert.equal(memoryOf([...pair, ...others]), 250 * MIB, `after ${samples} samples`);
  }
});

test("sampler: what the kernel does not tell of the processes of another user is counted once", async (t) => {
  const p = plantedProc(t);
  const others = { mib: 100, program: 0 };
  p.put(10, { pgid: 10, ticks: IDLE, ...others });
  for (const pid of [11, 12]) p.put(pid, { ...FORKED, ...others });
  for (const pid of [13, 14]) p.put(pid, { ...FORKED, ppid: 1, ...others, mib: 50 });
  p.put(15, { ...FORKED, forked: false, ...others, mib: 7 });
  for (const pid of [10, 11, 12, 13, 14, 15]) rmSync(join(p.procRoot, String(pid), "smaps_rollup"));
  await p.after(0);
  assert.equal((await p.after(1)).r.memoryBytes, (100 + 50 + 7 + FILE_MIB) * MIB);
});

test("sampler: the daemon is of no job, even when the command of a job started it", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 1 });
  const daemon = (ppid: number, ticks = IDLE) => p.put(process.pid, { pgid: 10, ppid, startTime: 20, mark: MARK, ticks, mib: 500 });
  daemon(10);
  p.put(process.pid + 1, { pgid: 77, ppid: process.pid, startTime: 21, ticks: IDLE, mib: 500 });
  p.put(process.pid + 2, { pgid: 78, ppid: 10, startTime: 21, ticks: IDLE, mib: 2 });
  p.put(process.pid + 3, { pgid: 10, ppid: process.pid, startTime: 21, ticks: IDLE, mib: 4 });
  await p.after(0, [{ ...MARKED, pgid: 10 }]);
  daemon(1, [900, 0, 0, 0]);
  assert.deepEqual(await p.after(1, [{ ...MARKED, pgid: 10 }]), { r: figures(0, 1000, 7) }, "an orphan of the job that the daemon adopted is of the job");
});

test("sampler: the pages shared with processes that came since are not counted twice", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 50, ownMib: 20 });
  await p.after(0);
  for (const pid of [11, 12]) p.put(pid, { pgid: 10, ppid: 10, ticks: IDLE, mib: 15, ownMib: 5 });
  assert.equal((await p.after(1)).r.memoryBytes, (20 + 5 + 5 + 30) * MIB);
});

test("sampler: what a process gains while it is read is counted once", async (t) => {
  const p = plantedProc(t);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 50, ownMib: 45 });
  writeFileSync(join(p.procRoot, "10", "statm"), `9999 ${5 * 256 + 100} 100 1 0 1 0`);
  await p.after(0);
  p.put(10, { pgid: 10, ticks: IDLE, mib: 50, ownMib: 45 });
  assert.equal((await p.after(1)).r.memoryBytes, 50 * MIB);
});

test("the samples follow the age of the job, and are spaced out to stay within their share", () => {
  const pace = new Pace(0.01);
  assert.deepEqual([1_000, 4_000, 3_600_000].map((age) => pace.delayMs(0, 0, age)), [250, 500, 2_000]);
  let now = 0;
  let spent = 0;
  while (now < 600_000) {
    spent += 40;
    now += 40 + pace.delayMs(now, 40, 600_000);
  }
  assert.ok(spent / now < 0.011, `${spent} ms in ${now}`);
  assert.ok(pace.delayMs(now, 40, 0) > 1_000);
  pace.jobStarted();
  assert.equal(pace.delayMs(now, 40, 0), 250, "a new job is followed from its start");
  assert.equal(new Pace(0.001).delayMs(0, 100, 0), 250, "however small the share");
});

// --------------------------------------------------------------------- stats

const NOW = 10_000_000;
const ON = { on: true, supported: true };
const report = (footprints: StatsResult["footprints"], ...permits: Partial<EndedPermit>[]): StatsResult => {
  const ended = new EndedPermits();
  for (const p of permits) ended.add({ operation: "op", agentId: "a", waitMs: 0, heldMs: 0, reclaimed: false, ...p });
  return { since: NOW - 60_000, ...ended.report(), footprints };
};
const used = (cores: number, mib: number, how: Partial<JobMeasure> = {}): { footprint: JobMeasure } => ({
  footprint: { cores, memoryBytes: mib * MIB, memory: "pss", sampledMs: 1000, cpuMs: cores * 1000, durationMs: 1000, alone: true, ...how },
});

test("stats: the median cores and the highest memory of the completed permits that were sampled", () => {
  const { operations, agents } = report(ON, used(1, 100), used(4, 300), used(2, 200), {}, { ...used(99, 9999), reclaimed: true });
  assert.deepEqual(operations[0].footprint, { count: 3, medianCores: 2, highestMemoryBytes: 300 * MIB, latest: used(2, 200).footprint });
  assert.equal(operations[0].completed.count, 4);
  assert.ok(!("footprint" in agents[0]));
  assert.equal(report(ON, used(1, 1), used(2, 1)).operations[0].footprint!.medianCores, 1.5);
  assert.ok(!("footprint" in report(ON, {}).operations[0]));
});

test("stats text: the footprint table comes with the sampling, and says what it is", () => {
  const permits = [{ operation: "build", ...used(3.14, 512) }, { operation: "claimed" }];
  const on = formatStats(report(ON, ...permits), NOW, 120);
  assert.match(on, /\n +cores +memory\nfootprint +median +highest\nbuild +3\.1 +512Mi\n\n/);
  assert.match(on, /samples of the processes of each job; what another program runs for it, as a container, is missed/);
  assert.match(on, /shared pages divided among the processes/);
  assert.match(formatStats(report(ON, used(1, 1, { memory: "rss" })), NOW, 120), /shared pages counted for each process/);
  assert.match(formatStats(report(ON, used(1, 1, { memory: "private" })), NOW, 120), /shared pages left out/);
  assert.match(formatStats(report({ ...ON, failure: "ps gave no process" }, used(1, 1)), NOW, 120), /most in one sample.*\ncores, memory: the last sample failed: ps gave no process\n/);
  assert.match(formatStats(report({ ...ON, failure: "ps gave no process" }, {}), NOW, 120), /\ncores, memory: the last sample failed: ps gave no process\n/);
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
    assert.match(text, /\ncores, memory: not sampled on this platform(\n|$)/);
    assert.doesNotMatch(text, /samples of/);
  }
});

test("the systems whose processes can be sampled", () => {
  assert.deepEqual((["linux", "darwin", "win32", "freebsd"] as const).map(footprintSupported), [true, true, true, false]);
});

// -------------------------------------------------------------------- daemon

const BUSY = "const kept = Buffer.alloc(64 * 1024 * 1024, 1); const end = Date.now() + 2500; while (Date.now() < end); process.exit(kept[0] - 1)";
const setSampling = (d: DaemonHandle, value: "on" | "off") => runCli(d, ["configure", "--sample-footprint", value, "--reason", "try it"]);
const statsOf = async (d: DaemonHandle): Promise<StatsResult> => JSON.parse((await runCli(d, ["stats", "--json"])).stdout);
const runBusy = (d: DaemonHandle) => runCli(d, ["run", "--op-key", "busy", "--", process.execPath, "-e", BUSY]);

test("the stats give the CPU and the memory of a tracked job, and none for the others", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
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
  assert.deepEqual(operations.map((o) => [o.operation, o.footprint?.count]), [["busy", 1], ["pid alone", 1], ["untracked", undefined]]);
  const { medianCores, highestMemoryBytes } = operations[0].footprint!;
  assert.ok(medianCores > 0.1 && medianCores < 2, String(medianCores));
  assert.ok(highestMemoryBytes > 64 * MIB && highestMemoryBytes < 1024 * MIB, String(highestMemoryBytes));
  assert.match((await runCli(d, ["stats"])).stdout, /\nbusy .* \d\.\d +\d+(\.\d)?Mi\n/);
});

test("the sampling is on by default; turned off, it stays so after a restart, and is turned on again", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  assert.equal((await runBusy(d)).code, 0);
  const before = await statsOf(d);
  assert.deepEqual([before.operations[0].footprint?.count, before.footprints!.on], [1, true]);

  await setSampling(d, "off");
  await d.stop();
  await d.respawn();
  assert.equal((await runBusy(d)).code, 0);
  const off = await statsOf(d);
  assert.deepEqual([off.operations[0].footprint, off.footprints!.on], [undefined, false]);

  await setSampling(d, "on");
  assert.equal((await runBusy(d)).code, 0);
  const after = await statsOf(d);
  assert.deepEqual([after.operations[0].completed.count, after.operations[0].footprint?.count, after.footprints!.on], [2, 1, true]);
});

/** Eight processes at work together, each holding memory of its own, that tell their own CPU time and add up their proportional memory. */
const SEVERAL = `
const { spawn } = require("node:child_process");
const { readFileSync, writeFileSync } = require("node:fs");
const child = "const kept = Buffer.alloc(+process.argv[1] << 20, 1); const end = Date.now() + 5000; while (Date.now() < end); const { user, system } = process.cpuUsage(); process.stdout.write(String((user + system) / 1000)); process.exitCode = kept[0] - 1";
const pss = (pid) => Number(/^Pss:\\s*(\\d+)/m.exec(readFileSync("/proc/" + pid + "/smaps_rollup", "utf8"))[1]) * 1024;
const children = [10, 20, 30, 40].map((mib) => spawn(process.execPath, ["-e", child, String(mib)], { stdio: ["ignore", "pipe", "inherit"], detached: mib > 20 }));
let memoryBytes = 0;
setTimeout(() => (memoryBytes = [process, ...children].map(({ pid }) => pss(pid)).reduce((a, b) => a + b)), 3000);
let cpuMs = 0;
let left = children.length;
for (const c of children) {
  c.stdout.on("data", (ms) => (cpuMs += Number(ms)));
  c.on("close", () => --left || writeFileSync(process.argv[1], JSON.stringify({ cpuMs: cpuMs + process.cpuUsage().user / 1000, memoryBytes })));
}`.replaceAll("\\\\", "\\");

test("the CPU and the memory of a job of several processes are those that they tell themselves", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  const told = join(tempDir("ll-told-", t), "told.json");
  assert.equal((await runCli(d, ["run", "--op-key", "several", "--", process.execPath, "-e", SEVERAL, told])).code, 0);
  const { latest } = (await statsOf(d)).operations[0].footprint!;
  const expected = JSON.parse(readFileSync(told, "utf8"));
  const figures = `${JSON.stringify(latest)} for ${JSON.stringify(expected)}`;
  assert.ok(Math.abs(latest.cpuMs / expected.cpuMs - 1) < 0.1, figures);
  assert.ok(Math.abs(latest.memoryBytes / expected.memoryBytes - 1) < 0.15, figures);
  assert.equal(latest.memory, "pss");
});

test("a process that leaves the group and the family of its job is still counted", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  const pidFile = join(tempDir("ll-detached-", t), "pid");
  const busy = `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); ${BUSY.replace("2500", "2000")}`;
  const script = `const { spawn } = require("node:child_process");
    const middle = "require('node:child_process').spawn(process.execPath, ['-e', process.argv[1]], { detached: true, stdio: 'ignore' }).unref()";
    spawn(process.execPath, ["-e", middle, ${JSON.stringify(busy)}], { stdio: "ignore" }).on("exit", () => setTimeout(() => {}, 3000));`;
  assert.equal((await runCli(d, ["run", "--op-key", "detached", "--", process.execPath, "-e", script])).code, 0);
  assert.ok(Number(readFileSync(pidFile, "utf8")) > 0);
  const { latest } = (await statsOf(d)).operations[0].footprint!;
  assert.ok(latest.cpuMs > 1_500 && latest.memoryBytes > 64 * MIB, JSON.stringify(latest));
});

test("a measure keeps the duration, the exit code, and whether another job ran at the same time", async () => {
  let now = 0;
  const m = new Machine(() => now, { ...defaultConfig(), pools: { heavy: { capacity: 2 } } });
  const start = (opKey: string) => {
    const { entry } = m.acquire({ agentId: "a", opKey, reason: "r" });
    m.startJob(entry!.permitToken!, 1);
    return entry!;
  };
  const end = ({ requestId, permitToken }: { requestId: string; permitToken?: string }, exitCode?: number) => {
    m.recordFootprint(requestId, { cores: 2, sampledMs: 3_000, memoryBytes: 1, memory: "pss" });
    m.release(permitToken!, { exitCode });
    const { durationMs, cpuMs, exitCode: kept, alone } = m.stats().operations[0].footprint!.latest;
    return { durationMs, cpuMs, exitCode: kept, alone };
  };
  const first = start("first");
  now = 4_000;
  assert.deepEqual(end(first, 3), { durationMs: 4_000, cpuMs: 8_000, exitCode: 3, alone: true });
  const [second, third] = [start("second"), start("third")];
  now = 9_000;
  assert.deepEqual(end(third), { durationMs: 5_000, cpuMs: 6_000, exitCode: undefined, alone: false });
  const restored = new Machine(() => now, m.config);
  restored.restore(m.journalEntries(), () => true);
  restored.recordFootprint(second.requestId, { cores: 1, sampledMs: 1_000, memoryBytes: 1, memory: "pss" });
  restored.release(second.permitToken!);
  assert.equal(restored.stats().operations[0].footprint!.latest.alone, false, "known after a restart");
});

test("jobs that ran side by side under a daemon that did not note it are not alone after a restart", () => {
  const aloneAfter = (started: number, claimed: number, dead: number[] = []) => {
    const m = new Machine(Date.now, { ...defaultConfig(), pools: { heavy: { capacity: 9 } } });
    const permits = Array.from({ length: started + claimed }, (_, i) => m.acquire({ agentId: "a", opKey: `op${i}`, reason: "r" }).entry!);
    for (const [i, { permitToken }] of permits.slice(0, started).entries()) m.startJob(permitToken!, i + 1);
    const restored = new Machine(Date.now, m.config);
    restored.restore(m.journalEntries().map(({ overlapped: _, ...older }) => older), ({ pid }) => !dead.includes(pid!));
    restored.recordFootprint(permits[0].requestId, { cores: 1, sampledMs: 1_000, memoryBytes: 1, memory: "pss" });
    restored.release(permits[0].permitToken!);
    return restored.stats().operations[0].footprint!.latest.alone;
  };
  assert.equal(aloneAfter(1, 0), true);
  assert.equal(aloneAfter(1, 1), true, "a permit whose job has not started");
  assert.equal(aloneAfter(2, 0), false);
  assert.equal(aloneAfter(2, 0, [2]), false, "the other ended while the daemon was down");
});

test("a job keeps its permit and its exit code when its processes cannot be read", { skip: notSampled }, async (t) => {
  const dir = tempDir("ll-broken-", t);
  const broken = join(dir, "broken.mjs");
  writeFileSync(broken, `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { isMainThread } from "node:worker_threads";
    if (!isMainThread) { const { readdirSync } = fs; fs.readdirSync = (path, ...rest) => { if (path === "/proc") throw new Error("no"); return readdirSync(path, ...rest); }; syncBuiltinESMExports(); }`);
  const d = await startDaemon(t, undefined, undefined, { NODE_OPTIONS: `--import=${broken}` });
  const run = await runCli(d, ["run", "--op-key", "op", "--", process.execPath, "-e", "setTimeout(() => process.exit(7), 1500)"]);
  assert.equal(run.code, 7);
  const { operations, footprints } = await statsOf(d);
  assert.deepEqual([operations[0].completed.count, operations[0].footprint, footprints!.failure], [1, undefined, "/proc cannot be read"]);
});

test("a thread that dies, or cannot start, is reported once, and another one starts with the next job", async () => {
  const failures: string[] = [];
  const thread = (code: string) => new URL(`data:text/javascript,${encodeURIComponent(code)}`);
  const footprints = new Footprints({ ...UNUSED, onFootprint: () => assert.fail("a figure"), onFailure: (failure) => failures.push(failure), worker: thread('throw new Error("broken")') });
  footprints.follow({ jobs: [JOB], lower: false });
  await until("the failure is told", () => failures.length === 1);
  assert.equal(footprints.failure, "broken");
  footprints.follow({ jobs: [JOB, { ...JOB, requestId: "s" }], lower: false });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(failures, ["broken"]);
  footprints.stop();
});

test("a daemon that the command of a job starts does not carry the mark of the job", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  await d.stop();
  const run = await runCli({ ...d, env: { ...d.env, [JOB_MARK_ENV]: MARK } }, ["status", "--json"]);
  assert.equal(run.code, 0, run.stderr);
  const { pid } = JSON.parse(readFileSync(join(d.dir, "daemon.json"), "utf8"));
  assert.notEqual(pid, d.child.pid);
  const environment = readFileSync(`/proc/${pid}/environ`, "utf8");
  assert.match(environment, /LOAD_LOCK_DAEMON_SPAWNED=1/);
  assert.ok(!environment.includes(JOB_MARK_ENV));
});

test("the mark of a job does not give its permit token", () => {
  assert.match(jobMark("permit_123"), /^[0-9a-f]{32}$/);
  assert.notEqual(jobMark("permit_123"), jobMark("permit_124"));
});

test("a job has no figure once the sampling is turned off before its end, turned on again or not", () => {
  const m = new Machine(Date.now, defaultConfig());
  const set = (sampleFootprint: boolean) => m.configure({ expectedVersion: m.config.version, changes: { sampleFootprint }, reason: "r", author: "t" });
  let jobs = 0;
  const countOf = (...then: (() => void)[]) => {
    const { entry } = m.acquire({ agentId: "a", opKey: `op${jobs++}`, reason: "r" });
    m.recordFootprint(entry!.requestId, { cores: 1, sampledMs: 1, memoryBytes: 1, memory: "pss" });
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

test("a config file without the setting leaves it on, and a bad value gives way to on", (t) => {
  const dir = tempDir("ll-footprint-", t);
  const load = (config: object) => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ config: { version: 3, pools: { heavy: { capacity: 1 } }, ...config }, history: [] }));
    return loadState(dir);
  };
  const old = load({});
  assert.deepEqual([old.config.sampleFootprint, old.problems], [true, []]);
  assert.equal(load({ sampleFootprint: false }).config.sampleFootprint, false);
  const bad = load({ sampleFootprint: "on" });
  assert.equal(bad.config.sampleFootprint, true);
  assert.match(bad.problems[0], /sampleFootprint must be a boolean; using the default, true$/);
});

test("a thread that imports footprint-worker.js listens to nothing by it", async (t) => {
  const imported = new URL("../core/footprint-worker.js", import.meta.url).href;
  const code = `import(${JSON.stringify(imported)}).then(() => { const { parentPort } = require("node:worker_threads"); parentPort.postMessage(parentPort.listenerCount("message")); });`;
  const worker = new Worker(code, { eval: true });
  t.after(() => worker.terminate());
  const [listeners] = await once(worker, "message");
  assert.equal(listeners, 0);
});
