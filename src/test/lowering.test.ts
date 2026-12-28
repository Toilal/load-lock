import { delay, isRunning, runCli, spawnSleep, startDaemon, tempDir, trackChild, until, type CleanupScope } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CpuFigure, LinuxCpu, macCpu, windowsCpu } from "../core/cpu-shortage.js";
import type { FollowedJob } from "../core/footprint.js";
import { Lowering } from "../core/lowering.js";
import { LOW_PRIORITY, LowPriority, OwnScope, type Way } from "../core/lowering-ways.js";
import { type JobProcess, processReader } from "../core/process-readers.js";
import { defaultConfig, Machine } from "../core/state.js";
import { LLClient } from "../shared/client.js";
import { holdsCaller } from "../shared/identity.js";
import { sandboxSocketPath } from "../shared/transport.js";
import type { Lowered, LoweredHow, StatusResult } from "../shared/protocol.js";

const linuxOnly = process.platform === "linux" ? false : "Linux only";

// -------------------------------------------------------------------- policy

const processOf = (pid: number): JobProcess => ({ pid, ppid: 1, start: pid, ownMs: 0, reapedMs: 0 });

/** Jobs on a machine of 10 cores, looked at every second of a clock of their own. */
function machine({ refuses = [] as LoweredHow[] } = {}) {
  let ms = 0;
  let jobs: FollowedJob[] = [];
  let state: CpuFigure["state"] | undefined = "enough";
  let others = 0;
  const cores = new Map<string, number>();
  const used = new Map<string, number>();
  const processes = new Map<string, JobProcess[]>();
  const done: string[] = [];
  const told: [string, Lowered][] = [];
  const refused: string[] = [];
  const stuck = new Set<string>();
  let raised: number[] = [];
  const weighed = new Set<string>();
  /** What the first way is asked for and does late: whether it is done. */
  const late = new Map<string, boolean>();
  const way = (how: LoweredHow, back: boolean): Way => ({
    how,
    lower: async (id, list) => (back && late.has(id) ? (done.push(`late ${id}`), "unsure" as const) : !refuses.includes(how) && (done.push(`${how} ${id} ${list.map(({ pid }) => pid)}`), back && weighed.add(id), true)),
    ...(back && { isLowered: (id: string) => late.get(id) ?? weighed.has(id) }),
    keep: () => ({ changed: 0, beyond: [] }),
    ...(back && { giveBack: async (id: string, list: JobProcess[]) => (done.push(`back ${id}`), (raised = list.map(({ pid }) => pid)), !stuck.has(id) && (weighed.delete(id), true)) }),
    forget: () => {},
  });
  const cpu = {
    read: () => state && { state, busyCores: Math.min(10, others + [...cores.values()].reduce((sum, n) => sum + n, 0)), cores: 10 },
    reset: () => {},
  };
  const make = () => new Lowering({ cpu, ways: [way("cpu_weight", true), way("nice", false)], tell: (...lowered) => told.push(lowered), refused: (id) => refused.push(id), now: () => ms });
  let lowering = make();
  return {
    done,
    told,
    refused,
    /** The jobs that the system does not give back what they had. */
    stuck,
    late,
    /** `ofJob`: the cores each job uses. The rest of the machine uses `rest`. */
    set(figure: typeof state, ofJob: Record<string, number>, rest = 0) {
      state = figure;
      others = rest;
      jobs = Object.keys(ofJob).map((requestId, i) => jobs.find((job) => job.requestId === requestId) ?? { requestId, pid: 100 * (i + 1), mayLower: true });
      cores.clear();
      for (const [id, n] of Object.entries(ofJob)) {
        cores.set(id, n);
        if (!processes.has(id)) processes.set(id, [processOf(jobs.find((job) => job.requestId === id)!.pid)]);
      }
    },
    job: (id: string, more: Partial<FollowedJob>) => (jobs = jobs.map((job) => (job.requestId === id ? { ...job, ...more } : job))),
    holds: (id: string, ...pids: number[]) => processes.set(id, pids.map(processOf)),
    restart: () => (lowering = make()),
    raised: () => raised,
    stop: () => lowering.stop({ jobs, processesOf: (id) => processes.get(id) ?? [] }),
    async pass(seconds: number) {
      for (let i = 0; i < seconds; i++) {
        ms += 1000;
        for (const [id, n] of cores) used.set(id, (used.get(id) ?? 0) + n * 1000);
        await lowering.look({ jobs, processesOf: (id) => processes.get(id) ?? [], usedMs: (id) => used.get(id) ?? 0 });
      }
    },
  };
}

test("AC-1: a job that takes all the cores is left alone while nothing else asks for CPU", async () => {
  const m = machine();
  m.set("enough", { a: 10 });
  await m.pass(60);
  m.set("short", { a: 9.9 }, 0.1);
  await m.pass(60);
  assert.deepEqual([m.done, m.told], [[], []], "nor when its own processes wait for one another");
});

test("a job alone is lowered for the applications of the user", async () => {
  const m = machine();
  m.set("short", { a: 9 }, 1);
  await m.pass(20);
  assert.deepEqual(m.done, ["cpu_weight a 100"]);
});

test("AC-2: the last job started is lowered with all its processes, and the first is untouched", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  m.holds("b", 200, 201, 202);
  await m.pass(9);
  assert.deepEqual(m.done, []);
  await m.pass(5);
  assert.deepEqual(m.done, ["cpu_weight b 200,201,202"]);
  assert.deepEqual(m.told.map(([id, { how, until }]) => [id, how, until]), [["b", "cpu_weight", undefined]]);
  m.set("short", { a: 7, b: 3 });
  await m.pass(60);
  assert.equal(m.done.length, 1, "the first one has the CPU it asks for: what waits is the lowered job");
});

test("the next job is lowered only when the shortage goes on without the first lowered one", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 }, 1);
  await m.pass(12);
  m.set("short", { a: 6, b: 1 }, 3);
  await m.pass(20);
  assert.deepEqual(m.done, ["cpu_weight b 200", "cpu_weight a 100"]);
});

test("AC-3: a shortage shorter than the delay changes nothing, however often it comes", async () => {
  const m = machine();
  for (let i = 0; i < 10; i++) {
    m.set("short", { a: 5, b: 5 });
    await m.pass(9);
    m.set("enough", { a: 2, b: 2 });
    await m.pass(1);
  }
  assert.deepEqual(m.done, []);
});

test("a job that starts during a shortage is not lowered at its start", async () => {
  const m = machine();
  m.set("short", { a: 10 });
  await m.pass(30);
  m.set("short", { a: 5, b: 5 });
  await m.pass(9);
  assert.deepEqual(m.done, []);
});

test("AC-9: a job gets back what it had once the shortage has ended for long enough, later each time", async () => {
  const m = machine();
  const shortage = async () => {
    m.set("short", { a: 5, b: 5 });
    await m.pass(12);
  };
  await shortage();
  m.set("enough", { a: 1, b: 1 });
  await m.pass(29);
  assert.deepEqual(m.done, ["cpu_weight b 200"]);
  await m.pass(3);
  assert.deepEqual(m.done.slice(1), ["back b"]);
  assert.ok(m.told[1][1].until! >= m.told[1][1].since);
  await shortage();
  m.set("enough", { a: 1, b: 1 });
  await m.pass(40);
  assert.equal(m.done.length, 3);
  await m.pass(25);
  assert.deepEqual(m.done.slice(3), ["back b"]);
});

test("AC-9: a job that could not be given back what it had is still told as lowered, and tried again", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.stuck.add("b");
  m.set("enough", { a: 1, b: 1 });
  await m.pass(35);
  assert.deepEqual([m.done.slice(1), m.told.length], [["back b"], 1]);
  await m.stop();
  assert.deepEqual([m.done.slice(1), m.told.length], [["back b", "back b"], 1], "turned off too");
  m.stuck.clear();
  await m.pass(35);
  assert.equal(m.done.length, 4);
  assert.ok(m.told[1][1].until);
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.stuck.add("b");
  m.set("short", { a: 5 });
  await m.pass(1);
  m.set("short", { a: 5, c: 1 }, 1);
  await m.pass(12);
  assert.ok(m.done.at(-1)!.startsWith("cpu_weight c"), "one that has ended counts no more");
});

test("a job that may still be lowered gets no second way, is asked for again, and is taken up once it is", async () => {
  const m = machine();
  m.late.set("b", false);
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  assert.deepEqual([m.done, m.told, m.refused], [["late b"], [], []]);
  await m.pass(11);
  assert.deepEqual(m.done, ["late b", "late b"]);
  await m.pass(22);
  assert.deepEqual([m.done.slice(2), m.refused], [["late b", "cpu_weight a 100"], ["b"]], "then the next job has its turn");
  m.set("enough", { a: 1, b: 1 });
  m.late.set("b", true);
  await m.pass(1);
  assert.deepEqual(m.told.map(([id, { how }]) => [id, how]), [["a", "cpu_weight"], ["b", "cpu_weight"]]);
  m.late.delete("b");
  await m.pass(64);
  assert.deepEqual(m.done.slice(4), ["back a", "back b"]);
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  assert.deepEqual(m.done.slice(6), ["cpu_weight b 200"], "and it can be lowered again");

  const off = machine();
  off.late.set("b", false);
  off.set("short", { a: 5, b: 5 });
  await off.pass(12);
  off.late.set("b", true);
  await off.stop();
  assert.deepEqual(off.done, ["late b", "back b"], "turned off in between");
});

test("a lowered job that only waits for itself gets back what it had", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.set("short", { b: 10 });
  await m.pass(32);
  assert.deepEqual(m.done.slice(1), ["back b"]);
});

test("the first job started gets back first what it had, and the last one still gives way to it", async () => {
  const m = machine();
  m.set("short", { a: 3, b: 3 }, 4);
  await m.pass(12);
  m.set("short", { a: 1, b: 1 }, 8);
  await m.pass(12);
  assert.equal(m.done.length, 2);
  m.set("short", { a: 5, b: 5 });
  await m.pass(200);
  assert.deepEqual(m.done.slice(2), ["back a"]);
});

test("a job that ends lowered leaves nothing lowered behind", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.set("short", { a: 10 });
  await m.pass(1);
  assert.deepEqual(m.done.slice(1), ["back b"]);
  assert.equal(m.told.length, 1, "nobody is told of a job that has ended");
});

test("a job that ended with its nice value counts no more", async () => {
  const m = machine({ refuses: ["cpu_weight"] });
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.set("short", { c: 5 }, 2);
  await m.pass(14);
  assert.deepEqual(m.done, ["nice b 200", "nice c 100"], "what else asks for CPU does not have to fill the machine");
});

test("AC-5: a job that holds the agent, or whose pid may be that of someone else, is never lowered", async () => {
  for (const more of [{ agentPids: [7, 201] }, { mayLower: undefined }]) {
    const m = machine();
    m.set("short", { a: 5, b: 5 });
    m.holds("b", 200, 201);
    m.job("b", more);
    await m.pass(12);
    assert.deepEqual(m.done, ["cpu_weight a 100"]);
  }
});

test("AC-1: a job started in another one does not count as something else that asks for CPU", async () => {
  const nested = (ofA: number, ofB: number, rest: number) => {
    const m = machine();
    m.set("short", { a: ofA, b: ofB }, rest);
    m.holds("a", 100, 200, 201);
    m.holds("b", 200, 201);
    return m;
  };
  const waiting = nested(10, 10, 0);
  await waiting.pass(60);
  assert.deepEqual(waiting.done, [], "the outer job only waits for it");
  const both = nested(10, 5, 0);
  await both.pass(12);
  assert.deepEqual(both.done, ["cpu_weight b 200,201"], "the outer job has work of its own");
  both.set("short", { a: 9.9, b: 9.9 }, 0.1);
  await both.pass(33);
  assert.deepEqual(both.done.slice(1), ["back b"]);
  const other = nested(9, 9, 1);
  await other.pass(12);
  assert.deepEqual(other.done, ["cpu_weight b 200,201"], "another program asks for CPU");
  const deeper = machine();
  deeper.set("short", { a: 10, b: 10, c: 10 });
  deeper.holds("a", 100, 200, 300);
  deeper.holds("b", 200, 300);
  deeper.holds("c", 300);
  await deeper.pass(60);
  assert.deepEqual(deeper.done, []);
});

test("the processes of a job started in another one are left to it", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  m.holds("a", 100, 200, 201);
  m.holds("b", 200, 201);
  m.job("b", { mayLower: undefined });
  await m.pass(12);
  assert.deepEqual(m.done, ["cpu_weight a 100"]);
});

test("AC-7 and AC-10: no figure changes nothing, and a way refused leaves the next one", async () => {
  const blind = machine();
  blind.set(undefined, { a: 5, b: 5 });
  await blind.pass(60);
  assert.deepEqual(blind.done, []);

  const noSystemd = machine({ refuses: ["cpu_weight"] });
  noSystemd.set("short", { a: 5, b: 5 });
  await noSystemd.pass(12);
  assert.deepEqual(noSystemd.done, ["nice b 200"]);
  noSystemd.set("enough", { a: 1, b: 1 });
  await noSystemd.pass(100);
  assert.equal(noSystemd.done.length, 1, "the nice value stays until the job ends");

  const nothing = machine({ refuses: ["cpu_weight", "nice"] });
  nothing.set("short", { a: 5 }, 5);
  await nothing.pass(60);
  assert.deepEqual([nothing.done, nothing.told, nothing.refused], [[], [], ["a"]]);
});

test("a job lowered before a restart is still followed, and gets back what it had", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.restart();
  m.job("b", { lowered: m.told[0][1] });
  m.set("enough", { a: 1, b: 1 });
  await m.pass(35);
  assert.deepEqual(m.done, ["cpu_weight b 200", "back b"]);
});

test("turned off, it gives back what it can", async () => {
  const m = machine();
  m.set("short", { a: 5, b: 5 });
  await m.pass(12);
  m.restart();
  m.job("b", { lowered: m.told[0][1] });
  m.holds("a", 100, 200, 201);
  m.holds("b", 200, 201);
  await m.stop();
  assert.deepEqual([m.done.slice(1), m.raised()], [["back b"], [200, 201]], "even after a restart");
});

// ------------------------------------------------------------------- figures

test("Linux: short when work waits while the processors that the daemon may use are busy", (t) => {
  const dir = tempDir("ll-cpu-", t);
  const [pressure, stat, status] = ["pressure", "stat", "status"].map((name) => join(dir, name));
  let seconds = 0;
  const cpu = new LinuxCpu({ pressure, stat, status, now: () => seconds * 1000 });
  let [waited, busy, idle] = [0, 0, 0];
  const read = (waiting: number, use: number) => {
    seconds += 2;
    waited += waiting * 2e6;
    busy += use * 200;
    idle += (1 - use) * 200;
    writeFileSync(pressure, `some avg10=0.00 avg60=0.00 avg300=0.00 total=${waited}\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n`);
    writeFileSync(stat, `cpu  1 1 1 1 1 1 1 1 0 0\ncpu0 ${busy} 0 0 ${idle} 0 0 0 0 0 0\ncpu1 0 0 ${busy} 0 ${idle} 0 0 0 0 0\ncpu2 0 0 0 ${seconds * 100} 0 0 0 0 0 0\n`);
    return cpu.read();
  };
  writeFileSync(status, "Name: node\nCpus_allowed_list:\t0-1\n");
  assert.equal(read(1, 1), undefined, "one reading tells nothing");
  assert.deepEqual(read(0.8, 1), { state: "short", busyCores: 2, cores: 2 });
  assert.equal(read(0.8, 0.5)!.state, "enough", "the threads of one program wait on an idle machine too");
  assert.equal(read(0.01, 1)!.state, "enough");
  assert.equal(read(0.07, 1)!.state, "between");
  rmSync(pressure);
  assert.equal(cpu.read(), undefined);
});

test("macOS and Windows: the load for each core, and the use of the processors", () => {
  const system = { use: 0, load: 0, busy: 0, idle: 0 };
  const fake = {
    cpus: () => {
      system.busy += system.use * 1000;
      system.idle += (1 - system.use) * 1000;
      return [1, 2].map(() => ({ model: "", speed: 0, times: { user: system.busy, nice: 0, sys: 0, idle: system.idle, irq: 0 } }));
    },
    loadavg: () => [system.load, 0, 0],
  };
  const states = (cpu: ReturnType<typeof macCpu>, cases: [use: number, load: number][]) => {
    cpu.read();
    return cases.map(([use, load]) => {
      Object.assign(system, { use, load });
      return cpu.read()!.state;
    });
  };
  assert.deepEqual(states(macCpu(fake), [[1, 4], [1, 2], [1, 2.3], [0.5, 4]]), ["short", "enough", "between", "enough"]);
  assert.deepEqual(states(windowsCpu(fake), [[1, 0], [0.9, 0], [0.5, 0]]), ["short", "between", "enough"]);
});

// ----------------------------------------------------------- scope of systemd

const MANAGER = "/user.slice/user-7.slice/user@7.service";
const TERMINAL = `${MANAGER}/app.slice/app-terminal-1.scope`;
const SCOPE = `${MANAGER}/app.slice/load-lock-req_1.scope`;

/** Planted processes, groups, and a systemd that makes the scope it is asked for. */
function plantedSystemd(t: CleanupScope, { fails = false } = {}) {
  const [procRoot, cgroupRoot] = [tempDir("ll-proc-", t), tempDir("ll-cgroup-", t)];
  const calls: string[][] = [];
  /** By method, how it fails, or what it does instead. */
  const answers = new Map<string, string | Error | (() => void)>();
  const set = (group: string, files: Record<string, string>) => {
    mkdirSync(join(cgroupRoot, group), { recursive: true });
    for (const [name, value] of Object.entries(files)) writeFileSync(join(cgroupRoot, group, name), value);
  };
  const put = (pid: number, group: string, start = pid) => {
    mkdirSync(join(procRoot, String(pid)), { recursive: true });
    writeFileSync(join(procRoot, String(pid), "stat"), `${pid} (a) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0 0 0 0 0 0`);
    writeFileSync(join(procRoot, String(pid), "cgroup"), `0::${group}\n`);
  };
  const busctl = async (args: string[]) => {
    calls.push(args);
    for (const [method, answer] of answers) {
      if (!args.includes(method)) continue;
      if (typeof answer !== "function") throw typeof answer === "string" ? new Error(answer) : answer;
      answer();
      if (existsSync(join(procRoot, "10"))) return "";
      throw new Error("Call failed: No such process");
    }
    if (fails) throw new Error("refused");
    if (args.includes("DefaultTasksMax")) return "t 1000\n";
    if (args.includes("StartTransientUnit")) {
      set(SCOPE, { "cgroup.procs": "", "cpu.weight": "10" });
      put(Number(args[args.indexOf("PIDs") + 3]), SCOPE);
    }
    return "";
  };
  set(MANAGER, { "cgroup.controllers": "cpu memory pids\n" });
  set(TERMINAL, { "cgroup.procs": "9\n10\n11\n", "cpu.weight": "100\n", "memory.max": "max\n", "memory.min": "0\n", "cpu.max": "max 100000\n", "pids.max": "1000\n" });
  for (const pid of [9, 10, 11]) put(pid, TERMINAL);
  const scope = new OwnScope({ procRoot, cgroupRoot, uid: 7, busctl });
  return { scope, calls, answers, set, put, procRoot, moved: () => readFileSync(join(cgroupRoot, SCOPE, "cgroup.procs"), "utf8").trim().split("\n").filter(Boolean).map(Number), cgroupRoot };
}
const [first, second] = [processOf(10), processOf(11)];

test("AC-2 and AC-4: a scope is made for the job, all its processes are moved there, and those that were missed", async (t) => {
  const s = plantedSystemd(t);
  assert.equal(await s.scope.lower("req_1", [second, first]), true);
  const start = s.calls.at(-1)!;
  assert.deepEqual(start.slice(start.indexOf("StartTransientUnit") + 2, -1).slice(0, 13), ["load-lock-req_1.scope", "fail", "6", "PIDs", "au", "1", "10", "CPUWeight", "t", "10", "TasksMax", "t", "1000"]);
  assert.deepEqual(s.scope.keep("req_1", [first, second]), { changed: 1, beyond: [] });
  s.put(12, TERMINAL);
  s.put(13, SCOPE);
  s.put(14, `${MANAGER}/app.slice/container.scope`);
  s.put(15, TERMINAL, 99);
  const { changed, beyond } = s.scope.keep("req_1", [12, 13, 14, 15].map(processOf));
  assert.deepEqual([changed, beyond.map(({ pid }) => pid)], [1, [14]], "one put elsewhere stays there");
  assert.deepEqual(s.moved(), [11, 12], "nor is a pid that was given again");
});

test("the scope of a job may have as many tasks as the unit it leaves", async (t) => {
  for (const [most, asked] of [["5000\n", "5000"], ["max\n", "18446744073709551615"]]) {
    const s = plantedSystemd(t);
    s.set(TERMINAL, { "pids.max": most });
    assert.equal(await s.scope.lower("req_1", [first]), true);
    const start = s.calls.at(-1)!;
    assert.equal(start[start.indexOf("TasksMax") + 2], asked);
  }
});

test("systemd that is late, or a process that ended first, is no refusal", async (t) => {
  const asked = async (method: string, failure: string, change = (_: ReturnType<typeof plantedSystemd>) => {}) => {
    const s = plantedSystemd(t);
    s.answers.set(method, failure);
    change(s);
    return s.scope.lower("req_1", [first, second]);
  };
  const killed = Object.assign(new Error("Command failed"), { killed: true });
  assert.equal(await asked("StartTransientUnit", "Call failed: Connection timed out"), "unsure");
  assert.equal(await asked("DefaultTasksMax", "Call failed: Connection timed out"), "unsure");
  assert.equal(await asked("StartTransientUnit", "Unit load-lock-req_1.scope was already loaded or has a fragment file."), "unsure");
  assert.equal(await asked("SetUnitProperties", "Call failed: Access denied", (s) => s.put(10, SCOPE)), "unsure", "it is in its scope already");
  assert.equal(await asked("StartTransientUnit", "Call failed: Access denied"), false);
  const s = plantedSystemd(t);
  s.answers.set("StartTransientUnit", killed);
  assert.equal(await s.scope.lower("req_1", [first]), "unsure");
  s.answers.set("StartTransientUnit", () => rmSync(join(s.procRoot, "10"), { recursive: true }));
  assert.equal(await s.scope.lower("req_1", [first, second]), "unsure", "the next try takes another process");
  s.put(10, TERMINAL);
  s.answers.set("StartTransientUnit", () => {});
  assert.equal(await s.scope.lower("req_1", [first, second]), "unsure", "accepted, and not done in time");
  s.set(SCOPE, { "cgroup.procs": "", "cpu.weight": "10" });
  s.put(10, SCOPE);
  assert.equal(s.scope.isLowered("req_1"), true);
  assert.deepEqual(s.scope.keep("req_1", [first, second]), { changed: 1, beyond: [] }, "the rest follows once it is done");
});

test("the weight is given back to the scope as long as it exists", async (t) => {
  const s = plantedSystemd(t);
  await s.scope.lower("req_1", [first]);
  assert.equal(s.scope.isLowered("req_1"), true);
  await s.scope.giveBack("req_1");
  assert.deepEqual(s.calls.at(-1)!.slice(-6), ["load-lock-req_1.scope", "true", "1", "CPUWeight", "t", "100"]);
  s.answers.set("SetUnitProperties", "Call failed: Connection timed out");
  assert.equal(await s.scope.giveBack("req_1"), false);
  s.set(SCOPE, { "cpu.weight": "100" });
  assert.equal(await s.scope.giveBack("req_1"), true, "done although the answer did not come");
  rmSync(join(s.cgroupRoot, SCOPE), { recursive: true });
  const before = s.calls.length;
  assert.equal(await s.scope.giveBack("req_1"), true);
  assert.deepEqual([s.calls.length, s.scope.isLowered("req_1")], [before, false]);
});

test("a job is not taken out of a group that limits it, that it is alone in, or that is not a unit of the user", async (t) => {
  const NESTED = `${MANAGER}/limited.slice/job.scope`;
  const refused: [string, (s: ReturnType<typeof plantedSystemd>) => void][] = [
    ["memory", (s) => s.set(TERMINAL, { "memory.max": "1000000\n" })],
    ["tasks", (s) => s.set(TERMINAL, { "pids.max": "50\n" })],
    ["quota", (s) => s.set(TERMINAL, { "cpu.max": "50000 100000\n" })],
    ["protected memory", (s) => s.set(TERMINAL, { "memory.min": "4096\n" })],
    ["a weight of its own", (s) => s.set(TERMINAL, { "cpu.weight": "50\n" })],
    ["a limited slice", (s) => {
      s.set(`${MANAGER}/limited.slice`, { "memory.max": "1000000\n" });
      s.set(NESTED, { "cgroup.procs": "9\n10\n", "cpu.weight": "100\n" });
      s.put(10, NESTED);
    }],
    ["alone in its unit", (s) => s.set(TERMINAL, { "cgroup.procs": "10\n11\n" })],
    ["a group inside a unit", (s) => s.put(10, `${TERMINAL}/payload`)],
    ["a container of the system", (s) => s.put(10, "/system.slice/docker-1.scope")],
    ["a session that outlives the systemd of the user", (s) => s.put(10, "/user.slice/user-7.slice/session-2.scope")],
    ["no cpu controller", (s) => s.set(MANAGER, { "cgroup.controllers": "memory pids\n" })],
  ];
  for (const [what, change] of refused) {
    const s = plantedSystemd(t);
    change(s);
    assert.equal(await s.scope.lower("req_1", [first, second]), false, what);
    assert.ok(!s.calls.flat().includes("StartTransientUnit"), what);
  }
  const low = plantedSystemd(t);
  low.set(TERMINAL, { "cpu.weight": "5\n" });
  assert.equal(await low.scope.lower("req_1", [first]), "low");
  assert.equal(await plantedSystemd(t, { fails: true }).scope.lower("req_1", [first]), false);
  const odd = plantedSystemd(t);
  assert.equal(await odd.scope.lower("--x y", [first]), false);
  assert.deepEqual(odd.calls, []);
});

// ------------------------------------------------------------------ priority

const threadsOf = (pid: number) => readdirSync(`/proc/${pid}/task`).map(Number);
const niceOf = (pid: number) => threadsOf(pid).map((thread) => os.getPriority(thread));
const readProcess = async (pid: number) => {
  const reader = processReader();
  const processes = await reader.read(() => true, true);
  reader.close?.();
  return processes.find((process) => process.pid === pid)!;
};

test("AC-10: every thread of a running process is lowered, and what it starts then is born so", { skip: linuxOnly }, async (t) => {
  const dir = tempDir("ll-nice-", t);
  const code = `const { spawn } = require("node:child_process"); const { existsSync, writeFileSync } = require("node:fs");
    const timer = setInterval(() => { if (existsSync("go")) { clearInterval(timer); writeFileSync("child", String(spawn("sleep", ["60"]).pid)); setInterval(() => {}, 1000); } }, 20);`;
  const job = trackChild(spawn(process.execPath, ["-e", code], { cwd: dir, stdio: "ignore", detached: true }), t);
  const other = spawnSleep(60, t);
  await until("its threads run", () => threadsOf(job.pid!).length > 4, 5_000, 20);
  await delay(200);
  const way = new LowPriority();
  assert.equal(await way.lower("r", [await readProcess(job.pid!)]), true);
  assert.deepEqual([...new Set(niceOf(job.pid!))], [LOW_PRIORITY]);
  assert.deepEqual(niceOf(other.pid!), [os.getPriority()]);
  writeFileSync(join(dir, "go"), "");
  await until("it starts another", () => existsSync(join(dir, "child")) && readFileSync(join(dir, "child"), "utf8") !== "", 5_000, 20);
  const child = Number(readFileSync(join(dir, "child"), "utf8"));
  t.after(() => process.kill(child, "SIGKILL"));
  assert.deepEqual(niceOf(child), [LOW_PRIORITY]);
  assert.equal(await way.lower("s", [await readProcess(job.pid!)]), "low", "nothing is left to change");
  assert.equal(way.giveBack, undefined);
});

test("macOS and Windows: the priority of the process, given back on Windows only", async () => {
  const run = async (platform: NodeJS.Platform) => {
    const nice = new Map([[1, 0], [2, 10], [3, 0], [4, -7]]);
    const way = new LowPriority({ platform, priorities: { getPriority: (pid) => nice.get(pid!)!, setPriority: (pid: number, priority?: number) => void nice.set(pid, priority!) } });
    assert.equal(await way.lower("r", [1, 2, 4].map(processOf)), true);
    assert.equal(way.keep("r", [1, 2, 3, 4].map(processOf)).changed, 1);
    const low = [...nice.values()];
    await way.giveBack?.("r", [1, 2, 3, 4].map(processOf));
    return [way.how, low, [...nice.values()]];
  };
  assert.deepEqual(await run("darwin"), ["nice", [10, 10, 10, 10], [10, 10, 10, 10]]);
  assert.deepEqual(await run("win32"), ["priority_class", [10, 10, 10, 10], [0, 10, 0, -7]], "each gets what it had of its own");
});

test("this system lowers a process", async (t) => {
  const child = trackChild(spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }), t);
  const way = new LowPriority();
  const process_ = await readProcess(child.pid!);
  // The runner of a CI may itself run below normal.
  if (process.platform === "win32") os.setPriority(child.pid!, 0);
  assert.equal(await way.lower("r", [process_]), true);
  assert.equal(os.getPriority(child.pid!), LOW_PRIORITY);
  if (!way.giveBack) return;
  await way.giveBack("r", [process_]);
  assert.equal(os.getPriority(child.pid!), 0);
});

// -------------------------------------------------------------------- daemon

/** For the jobs that a failed test never told to end. */
const JOB_LIMIT_MS = 100_000;

const endFile = (dir: string, name: string) => join(dir, `${name}-ends`);

const jobOf = (dir: string, name: string) => {
  const atEnd = (action: string) => `const limit = Date.now() + ${JOB_LIMIT_MS};
    setInterval(() => { if (require("node:fs").existsSync(${JSON.stringify(endFile(dir, name))}) || Date.now() > limit) { ${action} } }, 50);`;
  const code = `const { spawn } = require("node:child_process"); console.log("out of ${name}");
    require("node:fs").writeFileSync(${JSON.stringify(join(dir, name))}, String(process.pid));
    spawn(process.execPath, ["-e", ${JSON.stringify(atEnd("process.exit()"))}], { stdio: "ignore" }).unref();
    ${atEnd('spawn("true"); process.exit(7);')}`;
  return ["run", "--op-key", name, "--reason", name, "--", process.execPath, "-e", code];
};

test("AC-2, AC-6, AC-7, AC-10, AC-11: under a daemon, without systemd", { skip: linuxOnly }, async (t) => {
  const dir = tempDir("ll-lower-", t);
  const short = join(dir, "short");
  const entry = join(dirname(fileURLToPath(import.meta.url)), "lowering-daemon.js");
  const state = tempDir("ll-daemon-", t);
  writeFileSync(join(state, "config.json"), JSON.stringify({ config: { pools: { heavy: { capacity: 2 } } } }));
  const d = await startDaemon(t, state, entry, { LL_TEST_SHORT: short, LOAD_LOCK_LOWER_PRIORITY: "on" });
  const pid = (name: string) => Number(readFileSync(join(dir, name), "utf8"));
  const started = (name: string) => until(`${name} runs`, () => existsSync(join(dir, name)) && pid(name) > 0, 15_000, 50);
  const run = (name: string) => {
    const ended = runCli(d, jobOf(dir, name), undefined, JOB_LIMIT_MS);
    ended.catch(() => {});
    return ended;
  };
  const a = run("a");
  await started("a");
  const b = run("b");
  await started("b");
  const holders = async () => (JSON.parse((await runCli(d, ["status", "--json"])).stdout) as StatusResult).pools[0].holders;

  await delay(1_000);
  assert.deepEqual((await holders()).map(({ lowered }) => lowered), [undefined, undefined], "no shortage");
  writeFileSync(short, "");
  await until("b is lowered", async () => (await holders()).some(({ reason, lowered }) => reason === "b" && lowered?.how === "nice"), 40_000, 100);
  assert.deepEqual([...new Set(niceOf(pid("b")))], [LOW_PRIORITY]);
  assert.match((await runCli(d, ["status"])).stdout, /priority lowered .* for the machine ran short of CPU: nice 10, until it ends/);
  assert.deepEqual([(await holders()).find(({ reason }) => reason === "a")!.lowered, [...new Set(niceOf(pid("a")))]], [undefined, [os.getPriority()]]);

  writeFileSync(endFile(dir, "b"), "");
  const ended = await b;
  assert.deepEqual([ended.code, ended.stdout.includes("out of b")], [7, true]);
  await until("its permit has ended", async () => (await holders()).length === 1, 30_000, 100);
  const { events } = await d.client().request<{ events: { type: string; detail?: string }[] }>("events", { sinceId: 0 });
  assert.deepEqual(events.filter(({ type }) => type === "lowered")[0].detail, "the machine is short of CPU");
  const { jobs } = await d.client().request<{ jobs: { id: string }[] }>("stats", {});
  const [{ last, forecast }] = jobs as unknown as { last: { untimed?: true }; forecast?: { durationMs?: number } }[];
  assert.deepEqual([last.untimed, forecast?.durationMs], [true, undefined]);

  await runCli(d, ["configure", "--lower-priority", "off", "--reason", "r"]);
  const pidOfA = pid("a");
  process.kill(-pidOfA, "SIGTERM");
  assert.notEqual((await a).code, 0);
  await until("a is gone", () => !isRunning(pidOfA), 5_000, 50);
  await until("its permit has ended", async () => (await holders()).length === 0, 30_000, 100);
});

test("AC-9: a job lowered before a restart is seen to with the lowering and the footprints both off", { skip: linuxOnly }, async (t) => {
  const state = tempDir("ll-daemon-", t);
  writeFileSync(join(state, "config.json"), JSON.stringify({ config: { sampleFootprint: false } }));
  const entry = join(dirname(fileURLToPath(import.meta.url)), "lowering-daemon.js");
  const d = await startDaemon(t, state, entry, { LL_TEST_SHORT: join(state, "short") });
  const c = d.client();
  const { entry: held } = await c.request("acquire", { agentId: "a", opKey: "op", reason: "r" });
  await c.request("start_job", { permitToken: held.permitToken, pid: spawnSleep(60, t, true).pid });
  await d.stop();
  const journal = join(state, "journal.json");
  const lowered = JSON.stringify({ how: "cpu_weight", since: Date.now() });
  const text = readFileSync(journal, "utf8");
  const planted = text.replace('"mayLower": true', `"mayLower": true, "lowered": ${lowered}`);
  assert.notEqual(planted, text);
  writeFileSync(journal, planted);
  await d.respawn();
  const holder = async () => (JSON.parse((await runCli(d, ["status", "--json"])).stdout) as StatusResult).pools[0].holders[0];
  await until("it is told as given back", async () => (await holder()).lowered?.until !== undefined, 10_000, 100);
});

test("what makes a job lowered, or never so, is known after a restart", () => {
  const m = new Machine(Date.now, defaultConfig());
  const { requestId, permitToken } = m.acquire({ agentId: "a", opKey: "op", reason: "r", harness: "proc:55:123" }).entry!;
  m.startJob(permitToken!, 10, 10, "1", undefined, true);
  m.recordLowered(requestId, { how: "cpu_weight", since: 5 });
  const back = new Machine(Date.now, m.config);
  back.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
  back.recordLowered(requestId, { how: "cpu_weight", since: 5, until: 6 });
  assert.equal(back.eventsSince(0).at(-1)!.detail, "it no longer gives way to the rest of the machine", "whatever the reason");
  const restored = new Machine(Date.now, m.config);
  restored.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
  const [job] = restored.trackedJobs();
  assert.deepEqual([job.agentPids, job.mayLower, job.lowered], [[55], true, { how: "cpu_weight", since: 5 }]);

  const older = new Machine(Date.now, m.config);
  older.restore(m.journalEntries().map(({ mayLower: _, ...entry }) => entry), () => true);
  assert.equal(older.trackedJobs()[0].mayLower, undefined, "an older daemon did not tell a job whose pid is not to be trusted");
});

test("AC-6: a job that was lowered teaches no duration, and nothing when it ended early", () => {
  let now = 1_000_000;
  const job = { rules: 1, job: { id: "j", name: "job" }, family: { id: "f", name: "family" }, project: { id: "p", name: "project" }, tool: { id: "t", name: "tool" }, ignored: [] };
  const run = (seconds: number, { lowered = true, jumped = false } = {}) => {
    const m = new Machine(() => now, defaultConfig());
    const { requestId, permitToken } = m.acquire({ agentId: "a", opKey: "op", reason: "r", job } as never).entry!;
    m.startJob(permitToken!, 10);
    if (lowered) m.recordLowered(requestId, { how: "nice", since: now });
    if (jumped) m.clockJumped();
    const next = new Machine(() => now, m.config);
    next.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
    now += seconds * 1000;
    next.autoRelease(requestId, "gone");
    const [last] = next.learnt.explain({ job } as never).history;
    assert.ok(!("slowed" in last));
    return [last.untimed, last.notLearnt];
  };
  assert.deepEqual(run(2), [true, "ended_early"]);
  assert.deepEqual(run(600), [true, undefined]);
  assert.deepEqual(run(2, { jumped: true }), [true, undefined], "its clock says nothing");
  assert.deepEqual(run(600, { lowered: false }), [undefined, undefined]);
});

test("a process holds its caller when the caller runs under it, whichever process leads their group", { skip: process.platform === "win32" }, (t) => {
  assert.deepEqual([holdsCaller(process.pid), holdsCaller(process.ppid), holdsCaller(spawnSleep(60, t).pid!)], [true, true, false]);
  const unreadable = { stat: () => null, argv: () => [] };
  assert.equal(holdsCaller(5, 6, unreadable), undefined);
});

test("AC-5: only a job whose processes are known for its own may be lowered", { skip: process.platform === "win32" && "no daemon is tested there" }, async (t) => {
  const d = await startDaemon(t);
  const mayLower = async (how: string, sandbox: boolean, params: Record<string, unknown>) => {
    const job = spawnSleep(60, t, true);
    const c = sandbox ? new LLClient({ socket: sandboxSocketPath(d.dir), stateDir: d.dir, spawnDaemon: false }) : d.client();
    t.after(() => c.close());
    const { entry } = await c.request("acquire", { agentId: "a", opKey: `${how}${sandbox}`, reason: "r" });
    await c.request(how, { permitToken: entry.permitToken, pid: job.pid, ...params });
    const stored = JSON.parse(readFileSync(join(d.dir, "journal.json"), "utf8"));
    const found = JSON.stringify(stored).includes('"mayLower":true');
    await c.request("release", { permitToken: entry.permitToken });
    return found;
  };
  assert.equal(await mayLower("start_job", false, {}), true);
  assert.equal(await mayLower("attach_pid", false, { ignorePgids: [], holdsCaller: false }), true);
  assert.equal(await mayLower("attach_pid", false, { ignorePgids: [], holdsCaller: true }), false, "it holds the agent");
  assert.equal(await mayLower("attach_pid", false, {}), false, "an older client");
  assert.equal(await mayLower("start_job", true, {}), false);
  assert.equal(await mayLower("attach_pid", true, { ignorePgids: [], holdsCaller: false }), false);
});
