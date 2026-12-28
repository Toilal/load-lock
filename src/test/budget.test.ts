/** What a pool whose mode is "auto" grants (#195). */
import { type CleanupScope, type DaemonHandle, onCleanup, runCli, startDaemon, tempDir, trackChild, until, cliMainPath } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { MachineFigures, Unmeasured } from "../core/budget.js";
import { MachineWatch } from "../core/machine-watch.js";
import { saveLearnt } from "../core/persist.js";
import { footprintSupported } from "../core/process-readers.js";
import { defaultConfig, Machine } from "../core/state.js";
import { lineText, renderFrame } from "../dashboard/frame.js";
import { buildDashboardView } from "../dashboard/view.js";
import { LLClient } from "../shared/client.js";
import type { JobIdentity, PoolConfig, ProtocolError, StatusResult } from "../shared/protocol.js";
import { machineSize } from "../core/sysinfo.js";
import { recogniseJob } from "../shared/recognise.js";

const GIB = 1024 ** 3;
const MIN = 60_000;
/** How the memory of the jobs is read here: two kinds do not compare. */
const SAMPLED_AS = process.platform === "linux" ? ("pss" as const) : ("rss" as const);
const notSampled = !footprintSupported() && "the processes of a job are not sampled here";

const FREE: MachineFigures = { cores: 16, memoryBytes: 32 * GIB, availableBytes: 28 * GIB, short: [] };

const job = (name: string, family = name): JobIdentity => ({
  project: { id: "p", name: "p" },
  job: { id: name, name },
  family: { id: `f-${family}`, name: family },
  tool: { id: "t", name: "t" },
  ignored: [],
});

/** A machine whose pool "heavy" is in the auto mode, where `big` needs 8 GiB, 10 with the margin, and `small` 1 GiB. */
function mk(pools: Record<string, PoolConfig> = { heavy: { capacity: 1, mode: "auto" } }) {
  const clock = { now: 1_000_000_000_000 };
  const m = new Machine(() => clock.now, { ...defaultConfig(), pools });
  const teach = (name: string, gib: number | undefined, cores: number | undefined = 1, minutes = 5) =>
    m.learnt.add(job(name), { durationMs: minutes * MIN, cores, ...(gib !== undefined && { memoryBytes: gib * GIB, memory: "pss" }), alone: true, succeeded: true });
  teach("big", 8);
  teach("small", 1);
  const machine: { figures: MachineFigures | Unmeasured; looks: number } = { figures: FREE, looks: 0 };
  m.readMachine = () => (machine.looks++, machine.figures);
  m.admitAll();
  const ask = (agentId: string, name?: string, pool = "heavy") => m.acquire({ agentId, opKey: "k", reason: "r", pool, job: name === undefined ? undefined : job(name) });
  const start = (agentId: string, name?: string, pool = "heavy", usesGib?: number) => {
    const { state, entry } = ask(agentId, name, pool);
    assert.equal(state, "granted", `${agentId} is granted`);
    m.markStarted(entry!.permitToken!);
    if (usesGib !== undefined) use(entry!.requestId, usesGib);
    return entry!;
  };
  const use = (requestId: string, gib: number, highest = gib) =>
    m.recordFootprint(requestId, { cores: 1, sampledMs: 5_000, memoryBytes: highest * GIB, memory: "pss" }, { cores: 1, memoryBytes: gib * GIB });
  const queued = (agentId: string) => m.pending(agentId).queue[0];
  const offered = (agentId: string) => m.pending(agentId).offers.length === 1;
  const becomes = (figures: Partial<MachineFigures> | Unmeasured) => (machine.figures = "unmeasured" in figures ? figures : { ...FREE, ...figures });
  const look = (figures: Partial<MachineFigures> | Unmeasured) => {
    becomes(figures);
    m.admitAll();
  };
  return { m, clock, teach, ask, start, use, queued, offered, becomes, look, machine };
}

test("AC-1: two jobs whose forecasts fit together both run, and one that does not fit waits for its memory", () => {
  const { m, start, ask, offered } = mk();
  const a = start("a", "big");
  start("b", "big");
  const { state, entry } = ask("c", "big");
  assert.equal(state, "queued", "30 GiB with the margin, of the 24.8 that are not kept free");
  assert.deepEqual([entry!.waitsFor!.for, /memory/.test(entry!.waitsFor!.why)], ["job", true]);
  m.release(a.permitToken!);
  assert.ok(offered("c"));
});

test("AC-1: what is still to come counts: a running job is counted for what is left of its forecast", () => {
  const { m, start, ask, use, look } = mk();
  const { requestId } = start("a", "big");
  look({ availableBytes: 14 * GIB });
  assert.equal(ask("b", "big").state, "queued", "20 GiB to come of the 10.8 left");
  use(requestId, 9);
  assert.equal(m.pending("b").queue.length, 1, "what it uses counts once the machine was looked at since");
  look({ availableBytes: 14 * GIB });
  assert.equal(m.pending("b").offers.length, 0, "1 and 10 GiB to come");
  look({ availableBytes: 14.3 * GIB });
  assert.equal(m.pending("b").offers.length, 1);
});

test("AC-1: a job above its forecast leaves nothing to come, and no room of its own", () => {
  const { start, ask, look } = mk();
  start("a", "small", "heavy", 12);
  look({ availableBytes: 13.1 * GIB });
  assert.equal(ask("b", "big").state, "queued", "10 GiB of the 9.9 left");
  look({ availableBytes: 13.3 * GIB });
  assert.equal(ask("b", "big").state, "offered");
});

test("AC-1: the jobs of the other pools count for their memory, not for their cores nor for running alone", () => {
  const { start, ask, teach } = mk({ heavy: { capacity: 1, mode: "auto" }, other: { capacity: 3 } });
  teach("wide", 10, 16);
  start("a", "wide", "other");
  start("b", undefined, "other");
  start("c", "small");
  start("d", "small");
  assert.equal(ask("e", "big").state, "queued", "12.5, 2.5 and 10 GiB");
  assert.equal(ask("f", "small", "other").state, "granted", "that pool has a fixed capacity");
});

test("AC-1: the cores may add up to twice those of the machine, and a job whose cores are not known takes them all", () => {
  const { m, teach, start, ask } = mk();
  teach("wide", 1, 16);
  m.learnt.add(job("untimed"), { durationMs: 1, untimed: true, memoryBytes: GIB, memory: "pss", alone: true, succeeded: true });
  start("a", "wide");
  start("b", "untimed");
  const { state, entry } = ask("c", "small");
  assert.deepEqual([state, entry!.waitsFor!.for], ["queued", "job"]);
  assert.match(entry!.waitsFor!.why, /cores/);
});

test("AC-2: a job without a forecast from its own runs runs alone in its pool: it waits for the others, and nothing starts beside it", () => {
  for (const [what, prepare, name] of [
    ["never seen", () => {}, "new"],
    ["guessed from its family", (m: Machine) => m.learnt.add(job("sibling", "new"), { durationMs: MIN, memoryBytes: GIB, memory: "pss", alone: true, succeeded: true }), "new"],
    ["whose runs were not measured", (m: Machine) => m.learnt.add(job("new"), { durationMs: MIN, alone: true, succeeded: true }), "new"],
    ["measured in a part of its runs only", (m: Machine) => m.learnt.add(job("new"), { durationMs: MIN, memoryBytes: GIB, memory: "pss", partial: true, alone: true, succeeded: true }), "new"],
    ["asked without its command", () => {}, undefined],
  ] as [string, (m: Machine) => void, string | undefined][]) {
    const { m, start, ask, offered, queued } = mk();
    prepare(m);
    const a = start("a", "small");
    const { state, entry } = ask("b", name);
    assert.equal(state, "queued", what);
    assert.match(entry!.waitsFor!.why, /runs alone/);
    m.release(a.permitToken!);
    assert.ok(offered("b"), what);
    ask("c", "small");
    assert.deepEqual([queued("c").waitsFor!.for, /runs alone/.test(queued("c").waitsFor!.why)], ["job", true], what);
  }
});

test("AC-2: one run measured whole is enough, whatever the partial ones, and of the memory read the same way", () => {
  const { m, start, ask } = mk();
  const add = (gib: number, partial?: true, memory: "pss" | "rss" = "pss") => m.learnt.add(job("new"), { durationMs: MIN, memoryBytes: gib * GIB, memory, partial, alone: true, succeeded: true });
  start("a", "small");
  add(1, true);
  assert.equal(ask("b", "new").state, "queued");
  add(1);
  add(2, true);
  assert.equal(ask("b", "new").state, "offered");
  assert.equal(m.learnt.forecast(job("new"))!.memoryBytes, 2 * GIB, "the partial ones still raise it");
  add(1, true, "rss");
  assert.equal(ask("c", "new").state, "queued");
});

test("AC-3: when nothing runs, the first of the queue is granted whatever its forecast and the state of the machine", () => {
  const { m, teach, start, ask, look, offered } = mk();
  teach("huge", 900, 200);
  look({ availableBytes: 0, short: ["memory", "CPU", "disk"] });
  const a = start("a", "huge");
  assert.equal(ask("b", "huge").state, "queued");
  m.release(a.permitToken!);
  assert.ok(offered("b"));
});

test("a capacity of 0 still pauses the pool, and a weight counts only for being accepted", () => {
  const paused = mk({ heavy: { capacity: 0, mode: "auto" } });
  const { state, entry } = paused.ask("a", "small");
  assert.deepEqual([state, entry!.waitsFor], ["queued", undefined]);
  const { m, start } = mk({ heavy: { capacity: 2, mode: "auto" } });
  start("a", "small");
  assert.equal(m.acquire({ agentId: "b", opKey: "k", reason: "r", weight: 2, job: job("small") }).state, "granted");
  assert.throws(() => m.acquire({ agentId: "c", opKey: "k", reason: "r", weight: 3, job: job("small") }), /can never be admitted/);
});

test("AC-4: nothing passes a big job that is first in the queue", () => {
  const { m, start, ask, queued, offered, look } = mk();
  const permits = [start("a", "big"), start("b", "big")];
  ask("c", "big");
  assert.equal(ask("d", "small").state, "queued");
  look({});
  assert.match(queued("d").waitsFor!.why, /before it in the queue/);
  assert.equal(m.acquire({ agentId: "e", opKey: "k", reason: "r", job: job("small"), subscribeIfBusy: false }).state, "denied");
  m.release(permits[0].permitToken!);
  assert.ok(offered("c") && offered("d"), "both fit now");
});

test("AC-5: with a fixed capacity, what was learnt and the machine change neither the grants nor the answers", () => {
  const trace = (pools: Record<string, PoolConfig>, figures?: MachineFigures) => {
    const { m, start, ask, use } = mk(pools);
    const { requestId, permitToken } = start("a", "small");
    if (figures) {
      m.readMachine = () => figures;
      m.admitAll();
    }
    use(requestId, 3);
    const answers: unknown[] = [ask("b", "small"), ask("c")];
    answers.push(m.status(undefined, true), m.pending("b"));
    m.release(permitToken!);
    answers.push(m.status(undefined, true));
    return JSON.stringify(answers).replace(/(req|off|prm)_[0-9a-f]+/g, "$1");
  };
  const alone = trace({ heavy: { capacity: 1 } });
  assert.equal(trace({ heavy: { capacity: 1 } }, { ...FREE, availableBytes: 0, short: ["CPU"] }), alone);
  assert.doesNotMatch(alone, /waitsFor|"mode"|budget|unmeasured|aboveForecast|"forecast":\{[^}]*\},"position/);
  assert.equal(trace({ heavy: { capacity: 1, mode: "fixed" } }).replaceAll(',"mode":"fixed"', ""), alone);
});

test("AC-8: while the machine is short nothing starts beside a job, and the turn comes with the end of the shortage", () => {
  const { start, ask, look, queued, offered } = mk();
  start("a", "small");
  look({ short: ["CPU", "disk"] });
  const { state, entry } = ask("b", "small");
  assert.deepEqual([state, entry!.waitsFor!.for], ["queued", "machine"]);
  assert.match(entry!.waitsFor!.why, /short of CPU and disk/);
  look({ short: ["memory"], availableBytes: 0 });
  assert.equal(queued("b").waitsFor!.for, "machine", "rather than its memory, which may fit once the shortage is over");
  look({});
  assert.ok(offered("b"));
});

test("AC-8: until it is known whether the CPU is short, nothing starts beside a job", () => {
  const { start, ask, look, queued, offered } = mk();
  look({ cpuUnknown: true });
  start("a", "small");
  ask("b", "small");
  assert.deepEqual([queued("b").waitsFor!.for, /not known yet/.test(queued("b").waitsFor!.why)], ["machine", true]);
  look({});
  assert.ok(offered("b"));
});

test("AC-8: each decision goes by the machine of that moment, whatever ends or comes", () => {
  const ends: [string, (h: ReturnType<typeof mk>, permit: string) => unknown][] = [
    ["a release", ({ m }, permit) => m.release(permit)],
    ["the end of its process", ({ m }) => m.autoRelease(m.pending("b").held[0].requestId, "gone")],
    ["a request cancelled before it", ({ m, queued }) => m.cancel({ requestId: queued("first").requestId, agentId: "first" })],
    ["an acquire that gives its command again", ({ ask }) => ask("first", "small")],
    ["a configuration", ({ m }) => m.configure({ expectedVersion: 1, changes: { maxWaitMs: 1 }, reason: "r", author: "t" })],
  ];
  for (const [what, end] of ends) {
    for (const short of [true, false]) {
      const h = mk();
      h.start("a", "small");
      const { permitToken } = h.start("b", "small");
      h.look({ short: short ? [] : ["memory"], availableBytes: short ? 5 * GIB : 28 * GIB });
      h.ask("first", "big");
      h.ask("c", "small");
      assert.equal(h.offered("c"), false, what);
      h.becomes(short ? { short: ["memory"] } : {});
      end(h, permitToken!);
      assert.equal(h.offered("first") || h.offered("c"), !short, `${what}, ${short ? "short since" : "no longer short"}`);
    }
  }
  const h = mk();
  h.start("a", "small");
  h.becomes({ short: ["disk"] });
  assert.equal(h.ask("b", "small").state, "queued", "an acquire");
  h.becomes({});
  h.m.decline(h.ask("b", "small").entry!.offerToken!);
  h.becomes({ short: ["disk"] });
  h.m.rejoin({ requestId: h.m.pending("b").paused[0].requestId, agentId: "b" });
  assert.equal(h.offered("b"), false, "a rejoin");
});

test("AC-1: the end of a job of another pool gives its turn at once to the request that waited for its memory", () => {
  const { m, teach, start, ask, offered } = mk({ gpu: { capacity: 1 }, heavy: { capacity: 1, mode: "auto" } });
  teach("wide", 14);
  const { permitToken } = start("a", "wide", "gpu");
  start("b", "small");
  assert.equal(ask("c", "big").state, "queued");
  m.release(permitToken!);
  assert.ok(offered("c"));
});

test("AC-5: the machine is not looked at without a pool in the auto mode", () => {
  const { m, start, ask, machine } = mk({ heavy: { capacity: 1 } });
  const { permitToken } = start("a", "small");
  ask("b", "small");
  m.release(permitToken!);
  assert.equal(machine.looks, 0);
});

test("AC-9: without figures the fixed capacity applies, and the status says why", () => {
  const { m, start, ask, look, queued } = mk({ heavy: { capacity: 2, mode: "auto" } });
  look({ unmeasured: "it is planted so" });
  start("a");
  start("b");
  assert.equal(ask("c", "small").state, "queued");
  assert.match(queued("c").waitsFor!.why, /fixed capacity .* it is planted so/);
  const [pool] = m.status(undefined, true).pools;
  assert.deepEqual([pool.mode, pool.unmeasured, pool.budget], ["auto", "it is planted so", undefined]);

  look({});
  assert.equal(m.status().pools[0].unmeasured, undefined);
  m.configure({ expectedVersion: 1, changes: { sampleFootprint: false }, reason: "r", author: "t" });
  assert.match(m.status().pools[0].unmeasured!, /footprints of the jobs are off/);
});

test("AC-9: the machine gives no figure when its available memory, or what a limit leaves, is not told", () => {
  const dir = tempDir("ll-watch-");
  const system = { cpus: () => Array(4).fill({ model: "x", speed: 0, times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }), availableParallelism: () => 4, loadavg: () => [0, 0, 0], totalmem: () => 8 * GIB, freemem: () => 6 * GIB };
  const states: ("short" | "between" | "enough")[] = [];
  const watch = (machine: object) => new MachineWatch({ cpu: { read: () => ({ state: states.shift()!, busyCores: 0, cores: 4 }), reset: () => {} }, pressure: dir, machine: { root: join(dir, "cgroup"), procCgroup: join(dir, "own"), os: system, platform: "linux" as const, ...machine } });
  const cpuUnknown = true;
  assert.deepEqual(watch({}).read(), { cores: 4, memoryBytes: 8 * GIB, availableBytes: 6 * GIB, short: [], cpuUnknown });
  assert.ok("unmeasured" in watch({ platform: "darwin", vmStat: () => undefined }).read());

  mkdirSync(join(dir, "cgroup"));
  writeFileSync(join(dir, "cgroup", "cgroup.controllers"), "");
  writeFileSync(join(dir, "cgroup", "memory.max"), String(4 * GIB));
  assert.ok("unmeasured" in watch({}).read());
  writeFileSync(join(dir, "cgroup", "memory.current"), String(3 * GIB));
  assert.deepEqual(watch({}).read(), { cores: 4, memoryBytes: 4 * GIB, availableBytes: GIB, short: [], cpuUnknown });

  const pressure = (file: string, full: number) => writeFileSync(join(dir, file), `some avg10=99.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=1\n`);
  const short = (w: MachineWatch) => (w.read() as MachineFigures).short;
  pressure("memory", 4.99);
  pressure("io", 39.99);
  assert.deepEqual(short(watch({})), []);
  pressure("memory", 5);
  pressure("io", 40);
  assert.deepEqual(short(watch({})), ["memory", "disk"]);

  pressure("memory", 0);
  pressure("io", 0);
  const w = watch({});
  const seen = (["between", "short", "between", "enough", "between", "short"] as const).map((state) => {
    states.push(state);
    w.sampleCpu();
    return short(w).length;
  });
  assert.deepEqual(seen, [0, 1, 1, 0, 0, 1], "between the two, what was decided stands");
  w.reset();
  assert.deepEqual(short(w), []);
  const known = () => !(w.read() as MachineFigures).cpuUnknown;
  const looks = [undefined, undefined, "short"].map((state) => {
    states.push(state as "short");
    w.sampleCpu();
    return known();
  });
  assert.deepEqual(looks, [false, true, true], "a system without a figure is not waited for");
});

test("AC-1: under nested limits, the memory left is that of the level with the least room", () => {
  const levels: { v2: string[]; v1: string[] } = { v2: ["memory.max", "memory.current"], v1: ["memory.limit_in_bytes", "memory.usage_in_bytes"] };
  for (const version of ["v2", "v1"] as const) {
    /** The limit and the usage, in GiB, of the outer level and of the inner one. */
    const left = (outer: (number | undefined)[], inner: (number | undefined)[]) => {
      const root = tempDir("ll-nested-");
      const base = version === "v2" ? root : join(root, "memory");
      mkdirSync(join(root, "cpu"), { recursive: true });
      writeFileSync(join(root, version === "v2" ? "cgroup.controllers" : "cpu/cpu.cfs_quota_us"), version === "v2" ? "memory" : "-1");
      for (const [path, figures] of [["outer", outer], ["outer/inner", inner]] as const) {
        mkdirSync(join(base, path), { recursive: true });
        figures.forEach((gib, i) => gib !== undefined && writeFileSync(join(base, path, levels[version][i]), String(gib * GIB)));
      }
      writeFileSync(join(root, "own"), version === "v2" ? "0::/outer/inner" : "5:memory:/outer/inner");
      const { leftBytes } = machineSize({ root, procCgroup: join(root, "own"), platform: "linux", os: { cpus: () => [], availableParallelism: () => 4, loadavg: () => [0, 0, 0], totalmem: () => 32 * GIB, freemem: () => 24 * GIB } });
      return leftBytes === undefined ? undefined : leftBytes / GIB;
    };
    assert.equal(left([8, 7.5], [4, 1]), 0.5, `${version}: the outer one, although its limit is higher`);
    assert.equal(left([8, 2], [4, 1]), 3, `${version}: the inner one`);
    assert.equal(left([undefined, 7.5], [4, 1]), 3, `${version}: a level without a limit does not count`);
    assert.equal(left([8, undefined], [4, 1]), undefined, `${version}: one that does not tell its usage`);
    assert.equal(left([4, 5], [8, 1]), 0, `${version}: above its limit`);
    assert.equal(left([64, 1], [64, 1]), 24, `${version}: the machine has less`);
  }
});

test("AC-10: a request without its command is asked for it, and is seen again once it gives it", () => {
  const { start, ask, queued } = mk();
  start("a", "small");
  assert.match(ask("b").entry!.waitsFor!.why, /same op key and the command/);
  assert.match(ask("c").entry!.waitsFor!.why, /before it in the queue.*same op key and the command/);
  assert.doesNotMatch(ask("d", "small").entry!.waitsFor!.why, /command/);
  assert.equal(ask("b", "small").state, "offered");
  assert.match(queued("c").waitsFor!.why, /runs alone/);
});

test("AC-7: a job whose highest memory is above the forecast of its own runs is flagged, with the auto mode only", () => {
  const flags = (mode?: "auto") => {
    const { m, start, use } = mk({ heavy: { capacity: 3, mode } });
    const [a, b, c] = [start("a", "small"), start("b", "small"), mode ? undefined : start("c", "new")];
    use(a.requestId, 0.5, 1.1);
    use(b.requestId, 1, 1);
    if (c) use(c.requestId, 20);
    return m.status(undefined, true).pools[0].holders.map(({ running }) => running!.aboveForecast);
  };
  assert.deepEqual(flags("auto"), [true, undefined]);
  assert.deepEqual(flags(), [undefined, undefined, undefined]);
});

test("the expected start follows what the jobs need: beside those that fit, after the end of those that do not", () => {
  const { m, clock, teach, start, ask, queued, look } = mk({ heavy: { capacity: 1, mode: "auto" }, other: { capacity: 1 } });
  teach("long", 8, 1, 60);
  start("a", "big");
  start("b", "long");
  const at = (agentId: string) => {
    const { expectedStart } = queued(agentId);
    return expectedStart && { minutes: (expectedStart.at - clock.now) / MIN, atLeast: expectedStart.atLeast };
  };
  ask("c", "big");
  ask("d", "small");
  assert.deepEqual([at("c"), at("d")], [{ minutes: 5, atLeast: true }, { minutes: 5, atLeast: true }], "at the earliest, as the machine may hold them longer");
  ask("e", "new");
  assert.deepEqual(at("e"), { minutes: 60, atLeast: true }, "alone, after the last of them");
  look({ short: ["CPU"] });
  assert.deepEqual(at("c"), { minutes: 5, atLeast: true });

  const beside = mk({ heavy: { capacity: 1, mode: "auto" }, other: { capacity: 1 } });
  beside.start("a", "big", "other");
  beside.start("b", "small");
  beside.teach("huge", 14);
  beside.ask("c", "huge");
  assert.equal((beside.queued("c").expectedStart!.at - beside.clock.now) / MIN, 5, "the memory of the other pool comes back too");
  assert.equal(m.pending("c").offers.length, 0);
});

test("a restart keeps the needs of the jobs that run, and grants nothing beside them by the capacity", () => {
  const before = mk({ heavy: { capacity: 5, mode: "auto" } });
  before.start("a", "big");
  before.start("b", "big");
  before.ask("c", "big");
  const after = mk({ heavy: { capacity: 5, mode: "auto" } });
  after.m.restore(JSON.parse(JSON.stringify(before.m.journalEntries())), () => true);
  assert.match(after.queued("c").waitsFor!.why, /memory/);
});

test("AC-12: configure sets the mode with or without the capacity, and refuses an unknown one", () => {
  const { m } = mk({ heavy: { capacity: 2 } });
  const configure = (pools: object) => m.configure({ expectedVersion: m.config.version, changes: { pools } as never, reason: "r", author: "t" }).config.pools;
  assert.deepEqual(configure({ heavy: { mode: "auto" } }), { heavy: { capacity: 2, mode: "auto" } });
  assert.deepEqual(configure({ heavy: { capacity: 3 } }), { heavy: { capacity: 3, mode: "auto" } });
  assert.deepEqual(configure({ gpu: { capacity: 1, mode: "auto", create: true }, heavy: { capacity: 1, mode: "fixed" } }), { heavy: { capacity: 1, mode: "fixed" }, gpu: { capacity: 1, mode: "auto" } });
  assert.throws(() => configure({ heavy: { mode: "turbo" } }), /mode must be "fixed" or "auto"/);
  assert.throws(() => configure({ npu: { mode: "auto", create: true } }), /pool "npu" is new: give its capacity/);
  assert.throws(() => configure({ gpu: { mode: "auto", remove: true } }), /remove goes with neither/);
});

/** Asks again under the key of `ask`, for a command that has to be refused. */
function refusedFor(h: ReturnType<typeof mk>, agentId: string, name: string, why: RegExp) {
  assert.throws(
    () => h.ask(agentId, name),
    (err: ProtocolError) => err.code === "wrong_state" && why.test(err.message) && /Run what the turn was given for, or acquire the new command under another op key/.test(err.message),
    `${agentId}: ${name}`,
  );
}

test("#213 AC-4: a turn given to a command is not one for another that does not fit beside the other jobs", () => {
  const h = mk();
  const { m, teach, start, ask, queued, offered } = h;
  teach("wide", 1, 32);
  const a = start("a", "big");
  start("b", "big");
  const permit = ask("c", "small").entry!;
  const kept = () => {
    const { state, entry } = ask("c");
    assert.deepEqual([state, entry!.permitToken, entry!.job, entry!.startDeadline], ["granted", permit.permitToken, job("small"), permit.startDeadline]);
  };
  refusedFor(h, "c", "new", /keeps its permit .*has to run alone/);
  refusedFor(h, "c", "big", /memory/);
  refusedFor(h, "c", "wide", /cores/);
  kept();

  ask("d", "big");
  ask("e", "small");
  assert.ok(queued("d") && queued("e"));
  m.release(a.permitToken!);
  const { offerToken } = m.pending("e").offers[0];
  refusedFor(h, "e", "new", /keeps its offer .*has to run alone/);
  refusedFor(h, "e", "big", /memory/);
  assert.ok(offered("e"));
  assert.deepEqual([m.pending("e").offers[0].offerToken, m.pending("e").offers[0].job], [offerToken, job("small")]);
  m.claim(offerToken!);
});

test("#213 AC-4: a job that runs alone keeps the others from taking another command than theirs", () => {
  const h = mk();
  h.start("a", "small");
  const { permitToken } = h.ask("b", "small").entry!;
  h.ask("c", "small");
  h.m.startJob(permitToken!, 4242, 4242, undefined, job("new"));
  h.teach("medium", 2);
  refusedFor(h, "c", "medium", /a job beside it has to run alone/);
});

test("#213 AC-5: a command that fits beside the other jobs, the request itself left out, takes the place of the first one", () => {
  const { m, start, ask, look, becomes } = mk();
  start("a", "big");
  const { permitToken } = ask("b", "small").entry!;
  const takes = (name: string) => {
    const { state, entry } = ask("b", name);
    assert.deepEqual([state, entry!.permitToken, entry!.job!.job.id], ["granted", permitToken, name]);
  };
  becomes({ short: ["CPU", "memory"] });
  takes("big");
  look({ availableBytes: 23.5 * GIB });
  assert.equal(m.startWarning(permitToken!, job("big")), undefined);
  takes("small");
  takes("big");
});

test("#213 AC-5: the same job, or one expected to need no more, is taken whatever the machine has left", () => {
  const h = mk();
  const { m, teach, start, ask, look } = h;
  teach("less", 7);
  teach("wider", 7, 2);
  m.learnt.add(job("untimed"), { durationMs: 1, untimed: true, memoryBytes: GIB, memory: "pss", alone: true, succeeded: true });
  start("a", "small");
  ask("b", "big");
  look({ availableBytes: 0, short: ["memory"] });
  refusedFor(h, "b", "wider", /memory/);
  refusedFor(h, "b", "untimed", /memory/);
  assert.equal(ask("b", "big").state, "granted");
  assert.equal(ask("b", "less").entry!.job!.job.id, "less");
  refusedFor(h, "b", "big", /memory/);
  m.learnt.forget({ all: true });
  assert.equal(ask("b", "less").state, "granted", "nothing is known of it any more");
});

test("#213: a request asked without its command, granted alone, takes any command", () => {
  const { m, ask } = mk({ heavy: { capacity: 1, mode: "auto" }, other: { capacity: 1 } });
  ask("z", "big", "other");
  const { permitToken } = ask("a").entry!;
  assert.equal(ask("a", "new").entry!.job!.job.id, "new");
  assert.equal(ask("a", "big").state, "granted");
  assert.equal(m.startWarning(permitToken!, job("new")), undefined);
});

test("#213 AC-6: a job started with a command that does not fit goes on at its own forecast, with a warning", () => {
  const { m, start, ask, queued, look } = mk();
  const a = start("a", "big");
  start("b", "big");
  const { permitToken } = ask("c", "small").entry!;
  assert.equal(m.startWarning(permitToken!, undefined), undefined);
  assert.equal(m.startWarning(permitToken!, job("small")), undefined);
  assert.match(m.startWarning(permitToken!, job("new"))!, /has to run alone/);
  assert.match(m.startWarning(permitToken!, job("big"))!, /not given for this command.*memory.*It runs, and counts for what it needs/);
  m.startJob(permitToken!, 4242, 4242, undefined, job("big"));
  assert.equal(m.status(undefined, true).pools[0].budget!.memoryBytes, 30 * GIB);
  assert.equal(m.startWarning(permitToken!, job("new")), undefined, "it has started");
  ask("d", "small");
  look({});
  assert.match(queued("d").waitsFor!.why, /memory/);
  m.release(a.permitToken!);
  assert.equal(queued("d"), undefined);
});

test("#213 AC-7: a request that waits, a fixed capacity and a machine without figures take any command", () => {
  const waiting = mk();
  waiting.start("a", "small");
  waiting.start("b", "big");
  assert.equal(waiting.ask("c", "new").state, "queued");
  waiting.look({ short: ["CPU"] });
  assert.deepEqual([waiting.ask("c", "big").state, waiting.queued("c").job], ["queued", job("big")]);
  assert.deepEqual([waiting.ask("c", "new").state, waiting.queued("c").job], ["queued", job("new")]);

  const fixed = mk({ heavy: { capacity: 2 } });
  const unmeasured = mk({ heavy: { capacity: 2, mode: "auto" } });
  unmeasured.look({ unmeasured: "why" });
  for (const { m, start, ask } of [fixed, unmeasured]) {
    start("a", "big");
    const { permitToken } = ask("b", "small").entry!;
    assert.deepEqual([ask("b", "new").state, ask("b").entry!.job], ["granted", job("new")]);
    ask("b", "small");
    assert.equal(m.startWarning(permitToken!, job("new")), undefined);
  }
});

// ------------------------------------------------------------ with a daemon

const json = async (d: DaemonHandle, ...args: string[]) => JSON.parse((await runCli(d, args)).stdout);

/** A daemon on a planted machine, its pool in the auto mode, that knows the jobs of `commands` by the GiB they need. */
async function plantMachine(t: CleanupScope, commands: Record<string, number>, config: object = {}, env: Record<string, string> = {}) {
  const dir = tempDir("ll-machine-", t);
  const state = tempDir("ll-daemon-", t);
  const pressure = (file: "memory" | "io", full: number) => writeFileSync(join(dir, file), `full avg10=${full.toFixed(2)} avg60=0.00 avg300=0.00 total=1\n`);
  pressure("memory", 0);
  pressure("io", 0);
  writeFileSync(join(dir, "available-gib"), "28");
  writeFileSync(join(state, "config.json"), JSON.stringify({ config: { pools: { heavy: { capacity: 1, mode: "auto" } }, ...config } }));
  const at = Date.now();
  saveLearnt(state, Object.entries(commands).map(([command, gib]) => ({ ...recogniseJob(command, dir)!, runs: 1, lastAt: at, history: [{ at, durationMs: 60_000, cores: 1, memoryBytes: gib * GIB, memory: SAMPLED_AS, alone: true }] })), {});
  const d = await startDaemon(t, state, join(dirname(fileURLToPath(import.meta.url)), "budget-daemon.js"), { LL_TEST_MACHINE: dir, ...env });
  const run = (command: string) => trackChild(spawn(process.execPath, [cliMainPath, "run", "--cwd", dir, "--op-key", command, "--", command], { env: d.env, stdio: "ignore" }), t, "SIGTERM");
  const pool = async (...args: string[]) => ((await json(d, "status", "--json", ...args)) as StatusResult).pools[0];
  const running = (count: number) => until(`${count} jobs run`, async () => (await pool()).holders.filter((h) => h.startedAt).length === count);
  return { d, dir, run, pool, running, pressure };
}

test("AC-1, AC-6, AC-8, AC-11: under a daemon, what is set aside and what each request waits for is shown to the person", { skip: notSampled }, async (t) => {
  const { d, dir, run, pool, running, pressure } = await plantMachine(t, { "sleep 61": 8, "sleep 62": 8, "sleep 63 63": 8 });
  run("sleep 61");
  run("sleep 62");
  await running(2);
  assert.equal((await runCli(d, ["acquire", "--cwd", dir, "--agent", "c", "--op-key", "c", "--reason", "third", "--command", "sleep 63 63"])).code, 68);
  const status = (await runCli(d, ["status"])).stdout;
  assert.match(status, /pool "heavy": auto mode, 20\.0Gi of 32\.0Gi of memory, 2\.0 of 16 cores set aside \(held \+ outstanding offers\), 1 queued/);
  assert.match(status, /queued #1: .*third.*\n    expected: 1m 00s, 1\.0 cores, 8\.0Gi \(few runs\)\n    waits for another job: the memory/);
  const top = (await runCli(d, ["top", "--once"])).stdout;
  assert.match(top, /POOL heavy .*auto: 20\.0Gi of 32\.0Gi of memory, 2\.0 of 16 cores set aside · queue 1/);
  assert.match(top, /waits for another job: the memory/);
  assert.doesNotMatch(top, /over by/);

  const agents = [await d.client().request("status"), await (await connectMcp(t, d)).callTool({ name: "status", arguments: {} })];
  if (!noPython) agents.push(await hermesTools(d, t)("h_status", {}));
  const sandbox = new LLClient({ socket: join(d.dir, "sandbox", "daemon.sock"), stateDir: d.dir, spawnDaemon: false });
  onCleanup(t, () => sandbox.close());
  agents.push(await sandbox.request("status", { jobs: true }));
  for (const seen of agents) {
    assert.match(JSON.stringify(seen), /waits_?for/i);
    assert.doesNotMatch(JSON.stringify(seen), /memory_?bytes|"forecast|budget/i);
  }

  for (const [short, what] of [[() => pressure("memory", 50), "memory"], [() => pressure("io", 50), "disk"], [() => writeFileSync(join(dir, "cpu-short"), ""), "CPU"]] as const) {
    short();
    await until(`short of ${what}`, async () => new RegExp(`short of .*${what}`).test((await pool()).queue[0].waitsFor!.why));
  }
  assert.match((await runCli(d, ["status"])).stdout, /waits for the machine: it is short of CPU, memory and disk/);
  await runCli(d, ["cancel", "--id", (await pool()).queue[0].requestId, "--agent", "c"]);
  assert.equal((await json(d, "acquire", "--cwd", dir, "--agent", "e", "--op-key", "e", "--reason", "r", "--command", "sleep 61")).state, "queued");
  writeFileSync(join(dir, "available-gib"), "32");
  pressure("memory", 0);
  pressure("io", 0);
  rmSync(join(dir, "cpu-short"));
  await until("no permit ended, and it no longer waits for the machine", async () => (await pool()).queue[0].waitsFor!.for === "job");
});

test("AC-8: once the shortage is over, the queued request is offered its turn without any permit having ended", { skip: notSampled }, async (t) => {
  const { d, dir, run, pool, running } = await plantMachine(t, { "sleep 61": 1, "sleep 62 62": 1 });
  writeFileSync(join(dir, "cpu-short"), "");
  run("sleep 61");
  await running(1);
  const waiting = json(d, "wait", "--id", (await json(d, "acquire", "--cwd", dir, "--agent", "b", "--op-key", "b", "--reason", "r", "--command", "sleep 62 62")).entry.requestId, "--agent", "b", "--timeout", "30000");
  assert.equal((await pool()).queue[0].waitsFor!.for, "machine");
  rmSync(join(dir, "cpu-short"));
  assert.equal((await waiting).state, "granted");
  assert.equal((await pool()).holders.length, 2);
});

test("AC-7: load-lock status and top flag a job that uses more memory than its forecast", { skip: notSampled }, async (t) => {
  const { d, run, pool, running } = await plantMachine(t, { "sleep 61": 1 / 1024 ** 2 });
  run("sleep 61");
  await running(1);
  await until("a sample", async () => (await pool()).holders[0].running?.uses !== undefined);
  for (const args of [["status"], ["top", "--once"]]) assert.match((await runCli(d, args)).stdout, /above its forecast/, args[0]);
});

test("AC-10: the answers to the agent say what its request waits for, and ask for the command", { skip: notSampled }, async (t) => {
  const { d, dir, run, running } = await plantMachine(t, { "sleep 61": 1 });
  run("sleep 61");
  await running(1);
  const asks = /^another job: it runs alone.*same op key and the command/;
  const mcp = await connectMcp(t, d);
  const call = async (name: string, args: object) => JSON.parse(((await mcp.callTool({ name, arguments: { ...args } })).content as { text: string }[])[0].text);
  const asked = await call("acquire", { reason: "r", op_key: "k" });
  assert.match(asked.waits_for, asks);
  assert.match((await call("wait_for_turn", { request_id: asked.request_id, timeout_ms: 0 })).waits_for, asks);
  assert.match((await call("pending", {})).queue[0].waitsFor.why, /runs alone/);
  await call("cancel", { request_id: asked.request_id });
  assert.match((await json(d, "acquire", "--agent", "x", "--op-key", "k", "--reason", "r")).waits_for, asks);
  const refused = await runCli(d, ["run", "--cwd", dir, "--agent", "y", "--op-key", "k", "--wait-ms", "0", "--", "sleep 60 60 60"]);
  assert.match(refused.stderr, /It waits for another job: others are before it/);
});

test("#213 AC-4, AC-6: each surface tells the agent that its command does not fit in the turn of another one", { skip: notSampled }, async (t) => {
  const { d, dir, run, running } = await plantMachine(t, { "sleep 61": 8, "sleep 62 62": 1 });
  run("sleep 61");
  await running(1);
  const daemon = d.client();
  const permitOf = async (opKey: string): Promise<string> => {
    const { state, entry } = await daemon.request("acquire", { agentId: "x", opKey, reason: "r", job: recogniseJob("sleep 62 62", dir) });
    assert.equal(state, "granted");
    return entry.permitToken;
  };
  const mcp = await connectMcp(t, d);
  const call = async (name: string, args: object) => ((await mcp.callTool({ name, arguments: { ...args } })).content as { text: string }[])[0].text;
  const process_ = () => trackChild(spawn("sleep", ["300"], { detached: true, stdio: "ignore" }), t).pid!;
  const unseen = "sleep 0.3 0.3";
  const refusal = /keeps its permit for what it was first asked for.*has to run alone/;
  const warning = /^The permit was not given for this command.*has to run alone/;

  const permit = await permitOf("k");
  const again = ["--agent", "x", "--op-key", "k", "--cwd", dir];
  assert.match(await call("acquire", { reason: "r", op_key: "k", agent_id: "x", command: unseen }), refusal);
  for (const args of [["acquire", ...again, "--reason", "r", "--command", unseen], ["run", ...again, "--", unseen]]) {
    const { code, stderr } = await runCli(d, args);
    assert.deepEqual([code, refusal.test(stderr)], [69, true], stderr);
  }
  const hermes = noPython ? undefined : hermesTools(d, t);
  if (hermes) {
    const refused = await hermes("h_acquire", { reason: "r", op_key: "k", agent_id: "x", command: unseen });
    assert.deepEqual([refused.ok, refusal.test(refused.stderr)], [false, true], JSON.stringify(refused));
  }
  assert.equal(await permitOf("k"), permit);

  const permits = [permit];
  for (const key of ["l", "m", "n", "o", "p", "q"]) permits.push(await permitOf(key));
  const ran = await runCli(d, ["run", "--cwd", dir, "--permit", permits[0], "--", unseen]);
  assert.deepEqual([ran.code, /load-lock: warning: The permit was not given/.test(ran.stderr)], [0, true], ran.stderr);
  assert.match(JSON.parse(await call("run_with_permit", { permit_token: permits[1], command: unseen })).warning, warning);
  assert.match(JSON.parse(await call("run_with_permit", { permit_token: permits[2], command: unseen, wait: true })).warning, warning);
  if (hermes) {
    const job = await hermes("h_run_with_permit", { permit_token: permits[3], command: unseen });
    assert.match(job.warning, warning, JSON.stringify(job));
    assert.match((await hermes("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 })).warning, warning);
    assert.match((await hermes("h_attach_pid", { permit_token: permits[4], pid: process_(), command: unseen })).warning, warning);
  }
  assert.match(JSON.parse(await call("attach_pid", { permit_token: permits[5], pid: process_(), command: unseen })).warning, warning);
  assert.match((await json(d, "attach-pid", "--permit", permits[6], "--pid", String(process_()), "--command", unseen)).warning, warning);
});

test("AC-9: with the footprints off, or that fail, the fixed capacity applies and load-lock status says so", { skip: notSampled }, async (t) => {
  const { d } = await plantMachine(t, {}, { sampleFootprint: false });
  assert.match((await runCli(d, ["status"])).stdout, /0\/1 in use \(held \+ outstanding offers\)\n  auto mode, but the fixed capacity applies: the footprints of the jobs are off/);
  assert.match((await runCli(d, ["top", "--once"])).stdout, /POOL heavy .*0\/1 used.*\n  auto mode, .*the footprints of the jobs are off/);
  assert.equal((await runCli(d, ["configure", "--sample-footprint", "on", "--reason", "r"])).code, 0);
  assert.match((await runCli(d, ["status"])).stdout, /set aside/);

  const failing = await plantMachine(t, { "sleep 61": 1, "sleep 62": 1 }, {}, { LL_TEST_WORKER: "file:///nonexistent/worker.js" });
  failing.run("sleep 61");
  await failing.running(1);
  await until("the failure is told", async () => /the jobs cannot be measured: /.test((await failing.pool()).unmeasured ?? ""));
  assert.equal((await json(failing.d, "acquire", "--cwd", failing.dir, "--agent", "b", "--op-key", "b", "--reason", "r", "--command", "sleep 62")).state, "queued", "the capacity is 1");
});

test("AC-12: the mode set through configure is kept by a restart, and an unknown one is refused", async (t) => {
  const d = await startDaemon(t);
  const configure = (...args: string[]) => runCli(d, ["configure", "--reason", "r", ...args]);
  assert.equal((await configure("--pool", "heavy", "--mode", "auto")).code, 0);
  const refused = await configure("--mode", "turbo");
  assert.deepEqual([refused.code, /mode must be "fixed" or "auto"/.test(refused.stderr)], [65, true]);
  assert.equal((await configure("--mode", "")).code, 65);
  assert.equal((await configure("--pool", "heavy", "--mode", "auto", "--remove")).code, 64);
  await d.stop();
  assert.deepEqual(JSON.parse(readFileSync(join(d.dir, "config.json"), "utf8")).config.pools, { heavy: { capacity: 1, mode: "auto" } });
  await d.respawn();
  assert.deepEqual((await json(d, "get-config")).config.pools, { heavy: { capacity: 1, mode: "auto" } });
  const mcp = await connectMcp(t, d);
  const answer = JSON.stringify(await mcp.callTool({ name: "configure", arguments: { expected_version: 2, reason: "r", author: "t", changes: { pools: { heavy: { mode: "fixed" } } } } }));
  assert.match(answer, /fixed/);
  assert.equal((await json(d, "get-config")).config.pools.heavy.mode, "fixed");
  if (!noPython) {
    await hermesTools(d, t)("h_configure", { expected_version: 3, reason: "r", author: "t", changes: { pools: { heavy: { mode: "auto" } } } });
    assert.equal((await json(d, "get-config")).config.pools.heavy.mode, "auto");
  }
});

test("the dashboard does not call a pool in the auto mode full nor over its capacity", () => {
  const { m, start } = mk();
  start("a", "small");
  start("b", "small");
  const shown = (jobs: boolean) =>
    renderFrame(buildDashboardView({ status: m.status(undefined, jobs), inspect: null, events: [], latestEventId: 0, state: "live", lastSyncAt: 0, now: 0 }), 200)
      .filter((line) => lineText(line).startsWith("POOL"))
      .map((line) => [lineText(line), line[0].role]);
  assert.deepEqual(shown(true), [["POOL heavy  [#---------]  auto: 2.5Gi of 32.0Gi of memory, 2.0 of 16 cores set aside · queue 0 · paused 0", "accent"]]);
  assert.match(shown(false)[0][0], /auto: 2 at once · queue/);
});
