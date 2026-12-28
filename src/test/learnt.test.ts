/** What is learnt of each job from its runs, and where it is shown (#194). */
import { type DaemonHandle, daemonEnv, onCleanup, runCli, startDaemon, tempDir, until, trackChild, cliMainPath } from "./testutil.js";
import { connectMcp } from "./surfaces.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatExplained, formatStats } from "../cli/stats.js";
import { Daemon } from "../core/daemon.js";
import { type EndedRun, forecastOf, JOBS_KEPT, KEPT_FOR_MS, LearntJobs, RUNS_KEPT, UNLEARNT_KEPT } from "../core/learnt.js";
import { loadLearnt, saveLearnt } from "../core/persist.js";
import { footprintSupported } from "../core/process-readers.js";
import { defaultConfig, Machine } from "../core/state.js";
import { buildDashboardView } from "../dashboard/view.js";
import { lineText, renderFrame } from "../dashboard/frame.js";
import type { ExplainJobResult, JobIdentity, JobRun, StatsResult, StatusResult } from "../shared/protocol.js";
import { LLClient } from "../shared/client.js";
import { recogniseJob } from "../shared/recognise.js";

const MIB = 1024 * 1024;
const notSampled = !footprintSupported() && "the processes of a job are not sampled here";

const job = (name = "build", { project = "p", family = name.split(" ")[0], variant }: { project?: string; family?: string; variant?: string } = {}): JobIdentity => ({
  rules: 1,
  project: { id: `project-${project}`, name: project },
  job: { id: `${project}-${name}`, name },
  ...(variant ? { variant } : {}),
  family: { id: `family-${project}-${family}`, name: family },
  tool: { id: "tool", name: "tool" },
  ignored: [],
});

const run = (more: Partial<EndedRun> = {}): EndedRun => ({ durationMs: 60_000, cores: 2, memoryBytes: 100 * MIB, memory: "pss", alone: true, succeeded: true, ...more });
const mib = (count: number) => run({ memoryBytes: count * MIB });

function learner() {
  const clock = { now: 1_000_000_000_000 };
  const learnt = new LearntJobs(() => clock.now);
  return { learnt, clock, teach: (identity: JobIdentity, ...runs: EndedRun[]) => runs.forEach((each) => (clock.now += 1_000, learnt.add(identity, each))) };
}

test("AC-3: a run above the forecast raises it at once, and it comes down slowly after several lighter ones", () => {
  const { learnt, teach } = learner();
  const memory = () => learnt.forecast(job())!.memoryBytes! / MIB;
  teach(job(), mib(100), mib(100), mib(100));
  assert.equal(memory(), 100);
  teach(job(), mib(400));
  assert.equal(memory(), 400);
  teach(job(), mib(100), mib(100));
  assert.equal(memory(), 400, "held for a few lighter runs");
  teach(job(), mib(100));
  assert.ok(memory() < 400 && memory() >= 350, `${memory()} MiB`);
  for (let i = 0; i < RUNS_KEPT; i++) teach(job(), mib(100));
  assert.equal(memory(), 100);
});

test("the usual duration and cores follow the runs, faster up than down, and less beside other jobs", () => {
  const usual = (...runs: Partial<EndedRun>[]) => forecastOf(runs.map((each) => run(each) as unknown as JobRun))!;
  const up = usual({ durationMs: 100 }, { durationMs: 200 }).durationMs! - 100;
  const down = 200 - usual({ durationMs: 200 }, { durationMs: 100 }).durationMs!;
  assert.ok(up > down && down > 0, `${up} up, ${down} down`);
  const crowded = usual({ durationMs: 100, cores: 4 }, { durationMs: 200, cores: 1, alone: false });
  assert.ok(crowded.durationMs! - 100 < up);
  assert.equal(usual({ durationMs: 900, alone: false }, { durationMs: 100 }).durationMs, 100, "the first run alone replaces those beside others");
  assert.equal(usual({ memoryBytes: 1 }, { memoryBytes: 9, alone: false }).memoryBytes, 9, "the memory counts whole");
});

test("AC-4: a run stopped, taken back, or that failed much sooner than usual teaches nothing", () => {
  const { learnt, teach } = learner();
  teach(job(), run(), run(), run());
  const before = learnt.forecast(job());
  const heavy = { memoryBytes: 900 * MIB, cores: 9 };
  teach(job(), run({ ...heavy, notLearnt: "stopped" }), run({ ...heavy, notLearnt: "reclaimed" }), run({ ...heavy, succeeded: false, exitCode: 1, durationMs: 29_000 }));
  assert.deepEqual(learnt.forecast(job()), before);
  assert.deepEqual(learnt.explain({ job: job() }).history.slice(0, 3).map((each) => each.notLearnt), ["ended_early", "reclaimed", "stopped"]);
  teach(job(), run({ succeeded: false, exitCode: 1, durationMs: 55_000 }));
  assert.equal(learnt.forecast(job())!.runs, 4, "one that failed at its end did its work");
  teach(job("new"), run({ succeeded: false, durationMs: 500 }));
  assert.equal(learnt.forecast(job("new"))!.from, "project");
});

test("runs that teach nothing never push out those that do", () => {
  const { learnt, teach } = learner();
  teach(job(), ...Array.from({ length: RUNS_KEPT + 3 }, () => run()), ...Array.from({ length: 30 }, () => run({ notLearnt: "stopped" })));
  const { history, learnt: known } = learnt.explain({ job: job() });
  assert.equal(history.length, RUNS_KEPT + UNLEARNT_KEPT);
  assert.equal(known!.forecast!.runs, RUNS_KEPT);
  assert.equal(known!.runs, RUNS_KEPT + 33);
});

test("a job never seen takes the forecast of its family, then of its project, else none; the confidence says which", () => {
  const { learnt, teach } = learner();
  assert.equal(learnt.forecast(job("npm a")), undefined);
  teach(job("make x"), run({ durationMs: 10_000, memoryBytes: 900 * MIB }));
  assert.deepEqual([learnt.forecast(job("npm a"))!.from, learnt.forecast(job("npm a"))!.confidence], ["project", "guess"]);
  teach(job("npm b"), run({ durationMs: 20_000 }));
  teach(job("npm c"), run({ memoryBytes: 300 * MIB }));
  const { from, confidence, memoryBytes, runs } = learnt.forecast(job("npm a"))!;
  assert.deepEqual([from, confidence, memoryBytes, runs], ["family", "guess", 300 * MIB, 2]);
  assert.equal(learnt.forecast(job("npm a", { project: "other" })), undefined);
  teach(job("npm a"), run());
  assert.deepEqual([learnt.forecast(job("npm a"))!.from, learnt.forecast(job("npm a"))!.confidence], ["job", "low"]);
  teach(job("npm a"), run(), run());
  assert.equal(learnt.forecast(job("npm a"))!.confidence, "good");
});

test("two kinds of memory are never mixed: the latest one counts", () => {
  const { learnt, teach } = learner();
  teach(job("npm a"), run({ memory: "rss", memoryBytes: 900 * MIB }), run());
  const { memory, memoryBytes } = learnt.forecast(job("npm a"))!;
  assert.deepEqual([memory, memoryBytes], ["pss", 100 * MIB]);
  teach(job("npm b"), run({ memory: "rss", memoryBytes: 800 * MIB }));
  teach(job("npm a"), run());
  assert.deepEqual([learnt.forecast(job("npm new"))!.memory, learnt.forecast(job("npm new"))!.memoryBytes], ["pss", 100 * MIB]);
});

test("a run sampled on less than half of it counts for its memory only, and lets no other fade", () => {
  const partial = run({ partial: true, cores: undefined, memoryBytes: 10 * MIB });
  const { learnt, teach } = learner();
  teach(job(), mib(500), ...Array.from({ length: 6 }, () => partial));
  assert.deepEqual([learnt.forecast(job())!.memoryBytes, learnt.forecast(job())!.cores], [500 * MIB, 2]);
});

test("jobs are forgotten 90 days after their last run, and past 500, those that ran the longest ago", () => {
  const { learnt, clock, teach } = learner();
  teach(job("old"), run());
  clock.now += KEPT_FOR_MS - 1_000;
  teach(job("kept"), run());
  learnt.changed = false;
  learnt.forgetOld();
  assert.equal(learnt.report().length, 2);
  clock.now += 1_000;
  learnt.forgetOld();
  assert.deepEqual([learnt.changed, learnt.report().map((each) => each.job.name)], [true, ["kept"]]);
  for (let i = 0; i < JOBS_KEPT; i++) teach(job(`j${i}`), run());
  assert.equal(learnt.report().length, JOBS_KEPT);
  assert.throws(() => learnt.explain({ id: "p-kept" }), /no such job/);
  const again = new LearntJobs(() => clock.now + KEPT_FOR_MS + 1);
  again.restore(learnt.stored());
  assert.deepEqual([again.report(), again.changed], [[], true]);
});

test("a clock set back keeps no job for longer", () => {
  const { learnt, clock, teach } = learner();
  teach(job(), run());
  const [stored] = learnt.stored();
  const back = { now: clock.now - 10 * KEPT_FOR_MS };
  const again = new LearntJobs(() => back.now);
  again.restore([stored]);
  back.now += KEPT_FOR_MS + 1;
  again.forgetOld();
  assert.deepEqual(again.report(), []);
});

test("AC-10: variants kept apart teach two forecasts, take their past runs with them, and forget undoes it", () => {
  const { learnt, teach } = learner();
  const [a, b] = [job("test", { variant: "va" }), job("test", { variant: "vb" })];
  teach(a, mib(100), mib(100));
  teach(b, mib(900));
  assert.equal(learnt.forecast(a)!.memoryBytes, 900 * MIB);
  assert.equal(learnt.keepApart(b).apartNow, true);
  assert.equal(learnt.keepApart(b).apartNow, false);
  assert.deepEqual([learnt.forecast(a)!.memoryBytes, learnt.forecast(b)!.memoryBytes], [100 * MIB, 900 * MIB]);
  teach(b, mib(950));
  teach(a, mib(110));
  assert.deepEqual([learnt.forecast(a)!.memoryBytes, learnt.forecast(b)!.memoryBytes], [110 * MIB, 950 * MIB]);
  assert.deepEqual(learnt.report().map(({ id, runs }) => [id, runs]), [["p-test", 3], ["vb", 2]]);
  assert.equal(learnt.forget({ job: b }), 1);
  assert.equal(learnt.forecast(b)!.memoryBytes, 110 * MIB, "with its job again");
  teach(job("lone", { variant: "vc" }), run());
  learnt.keepApart(job("lone", { variant: "vc" }));
  assert.deepEqual(learnt.report().filter((each) => each.job.name === "lone").map(({ id }) => id), ["vc"], "no job without a run is left");
  assert.throws(() => learnt.keepApart(job("test")), /neither a file nor a variable/);
});

test("AC-6: a job is found and forgotten by the start of its id, unless several have it", () => {
  const { learnt, teach } = learner();
  teach(job("ab"), run());
  teach(job("ac"), run());
  assert.throws(() => learnt.forget({ id: "p-a" }), /2 jobs/);
  assert.throws(() => learnt.forget({}), /name a job/);
  assert.equal(learnt.forget({ id: "p-ab" }), 1);
  assert.throws(() => learnt.forget({ id: "p-ab" }), /no such job/);
  assert.equal(learnt.forget({ all: true }), 1);
  assert.deepEqual(learnt.stored(), []);
});

// ------------------------------------------------------------------ on disk

test("learnt.json: a damaged file is set aside, a malformed job or run left out, and what a newer version wrote kept", (t) => {
  const dir = tempDir("ll-learnt-", t);
  const path = join(dir, "learnt.json");
  writeFileSync(path, "{ not json");
  const damaged = loadLearnt(dir);
  assert.deepEqual([damaged.jobs, damaged.problems.length, readFileSync(`${path}.corrupt`, "utf8")], [[], 1, "{ not json"]);

  const good = { ...job(), runs: 2, lastAt: 5, newer: true, history: [{ at: 1, durationMs: 5, alone: true, newer: 1 }, { at: 1, durationMs: -5, alone: true }, null] };
  writeFileSync(path, JSON.stringify({ formatVersion: 9, newer: "kept", jobs: [good, { ...good, history: undefined }, { ...good, job: "x" }, null] }));
  const { jobs, extra, problems } = loadLearnt(dir);
  assert.match(problems.join(), /3 malformed jobs are left out/);
  assert.equal(JSON.parse(readFileSync(`${path}.corrupt`, "utf8")).jobs.length, 4, "the file as it was is kept");
  assert.deepEqual([jobs.length, jobs[0].history], [1, [{ at: 1, durationMs: 5, alone: true, newer: 1 }]]);
  saveLearnt(dir, jobs, extra);
  const { newer, jobs: [written] } = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual([newer, written.newer], ["kept", true]);
});

const texts = (dir: string): string =>
  readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name))).filter((file) => statSync(file).isFile()).map((file) => readFileSync(file, "utf8")).join("\n");

const json = async (d: Pick<DaemonHandle, "env">, ...args: string[]) => {
  const { code, stdout, stderr } = await runCli(d, [...args, "--json"]);
  assert.equal(code, 0, `${args.join(" ")}: ${stdout}${stderr}`);
  return JSON.parse(stdout);
};

test("AC-1, AC-2, AC-5, AC-8, AC-9, AC-6: runs teach a forecast, kept over a restart without the values of the command, shown, then forgotten", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-learnt-", t);
  const command = "KEY=hunter1 sleep 0.4 --token hunter2 --out=hunter3 || true";
  const line = () => runCli(d, ["run", "--cwd", cwd, "--", command]);
  for (let i = 0; i < 3; i++) assert.equal((await line()).code, 0);
  const [learnt] = ((await json(d, "stats")) as StatsResult).jobs!;
  assert.deepEqual([learnt.runs, learnt.forecast!.runs, learnt.forecast!.confidence, learnt.forecast!.from], [3, 3, "good", "job"]);
  assert.equal(learnt.last!.expected!.runs, 2);

  assert.doesNotMatch(texts(d.dir), /hunter/);
  await d.stop();
  assert.doesNotMatch(texts(d.dir), /hunter/);
  await d.respawn();
  assert.deepEqual(((await json(d, "stats")) as StatsResult).jobs, [learnt]);

  await line();
  const { last } = ((await json(d, "stats")) as StatsResult).jobs![0];
  assert.equal(last!.expected!.durationMs, learnt.forecast!.durationMs, "what was used is set against the forecast");

  const stats = (await runCli(d, ["stats"])).stdout;
  assert.match(stats, /^project ll-learnt-/m);
  assert.match(stats, /4 runs, the last \S+ ago; confidence: good, from 4 runs of this job/);
  assert.match(stats, /last run +\S+ \([+-]\d+%\)/);
  const explained = (await runCli(d, ["explain", "--cwd", cwd, `timeout 5 ${command}`])).stdout;
  assert.match(explained, new RegExp(`^job +${learnt.id.slice(0, 8)}, 4 runs$`, "m"));
  assert.match(explained, /^ignored .*KEY=….*timeout 5|^ignored .*timeout 5.*KEY=…/m);
  assert.match(explained, /^forecast .*confidence: good, from 4 runs of this job$/m);
  assert.doesNotMatch(stats + explained, /hunter/);
  assert.deepEqual((await json(d, "explain", learnt.id.slice(0, 8))).learnt.id, learnt.id);

  writeFileSync(join(d.dir, "learnt.json.corrupt"), JSON.stringify(learnt));
  assert.deepEqual(await json(d, "forget", learnt.id.slice(0, 8)), { forgotten: 1 });
  for (const file of readdirSync(d.dir).filter((name) => name.includes("learnt"))) assert.doesNotMatch(readFileSync(join(d.dir, file), "utf8"), new RegExp(`${learnt.id}|sleep`), file);
  assert.equal(existsSync(join(d.dir, "learnt.json.corrupt")), false);
  const again = await runCli(d, ["forget", learnt.id.slice(0, 8)]);
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /no such job/);
});

test("AC-4: a command that is stopped, or stops at once on an error, changes no forecast", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-learnt-", t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const explain = (): Promise<ExplainJobResult> => c.request("explain_job", { job: recogniseJob("sh work.sh", cwd) });
  const script = (text: string) => writeFileSync(join(cwd, "work.sh"), text);
  // Long enough for the next command to end in under half of it on a busy machine.
  script("sleep 4");
  assert.equal((await runCli(d, ["run", "--cwd", cwd, "--", "sh", "work.sh"])).code, 0);
  const { forecast } = await explain();
  assert.equal(forecast!.from, "job");

  script("exit 3");
  assert.equal((await runCli(d, ["run", "--cwd", cwd, "--", "sh", "work.sh"])).code, 3);
  // It answers the signal with a success, as many servers do.
  script("trap 'exit 0' TERM; while :; do sleep 0.1; done");
  const stopped = trackChild(spawn(process.execPath, [cliMainPath, "run", "--cwd", cwd, "--", "sh", "work.sh"], { env: d.env, stdio: "ignore" }), t, "SIGTERM");
  await until("the command runs", async () => (await c.request<StatusResult>("status")).pools[0].holders[0]?.phase === "running_tracked");
  await new Promise((resolve) => setTimeout(resolve, 300));
  stopped.kill("SIGTERM");
  await until("the three runs are known", async () => (await explain()).history.length === 3);
  const after = await explain();
  assert.deepEqual(after.history.map((each) => each.notLearnt), ["stopped", "ended_early", undefined]);
  assert.deepEqual(after.forecast, forecast);
});

test("AC-11: status and top show the forecast and the use of a job that runs; an agent and a sandbox do not see them", { skip: notSampled }, async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-learnt-", t);
  const args = ["run", "--cwd", cwd, "--op-key", "k", "--reason", "work", "--", "sh -c 'while [ ! -e done ]; do :; done'"];
  writeFileSync(join(cwd, "done"), "");
  assert.equal((await runCli(d, args)).code, 0);
  rmSync(join(cwd, "done"));
  const c = d.client();
  onCleanup(t, () => c.close());
  const child = trackChild(spawn(process.execPath, [cliMainPath, ...args], { env: d.env, stdio: "ignore" }), t, "SIGTERM");
  const status = () => c.request<StatusResult>("status", { jobs: true });
  await until("a sample", async () => ((await status()).pools[0].holders[0]?.running?.uses?.cores ?? 0) > 0);
  const { running } = (await status()).pools[0].holders[0];
  assert.equal(running!.forecast!.from, "job");
  assert.ok(running!.uses!.memoryBytes > 0 && running!.uses!.highestMemoryBytes >= running!.uses!.memoryBytes);

  const shown = /job: .* · expected: .* · uses now: [\d.]+ cores, /;
  assert.match((await runCli(d, ["status"])).stdout, shown);
  assert.match((await runCli(d, ["top", "--once"])).stdout, /job: .* · expected: /);
  assert.match(renderFrame(buildDashboardView({ status: await status(), inspect: null, events: [], latestEventId: 0, state: "live", lastSyncAt: 0, now: Date.now() }), 240).map(lineText).join("\n"), /uses now: /);

  const secretive = [await c.request("status"), await c.request("events"), await c.request("admin_list")];
  const mcp = await connectMcp(t, d);
  secretive.push(await mcp.callTool({ name: "status", arguments: {} }));
  if (!noPython) secretive.push(await hermesTools(d, t)("h_status", {}));
  assert.doesNotMatch(JSON.stringify(secretive), /"running":|expected|while \[/);

  const sandbox = new LLClient({ socket: join(d.dir, "sandbox", "daemon.sock"), stateDir: d.dir, spawnDaemon: false });
  onCleanup(t, () => sandbox.close());
  assert.equal((await sandbox.request<StatusResult>("status", { jobs: true })).pools[0].holders[0].running, undefined);
  assert.equal((await sandbox.request<StatsResult>("stats")).jobs, undefined);
  for (const [method, params] of [["explain_job", { id: "a" }], ["keep_apart", { job: job("make", { variant: "v" }) }], ["forget_job", { all: true }]] as const) {
    await assert.rejects(sandbox.request(method, params), { code: "denied" });
  }
  writeFileSync(join(cwd, "done"), "");
  await new Promise((resolve) => child.once("exit", resolve));
});

test("explain --apart has two variants of a command learnt apart, and says when nothing tells them apart", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-learnt-", t);
  const line = (mode: string) => `MODE=${mode} sleep 0.1`;
  const go = async (mode: string) => assert.equal((await runCli(d, ["run", "--cwd", cwd, "--", line(mode)])).code, 0);
  await go("full");
  await go("quick");
  assert.match((await runCli(d, ["explain", "--cwd", cwd, line("full")])).stdout, /variant [0-9a-f]{4}[^]*--apart/);
  assert.match((await runCli(d, ["explain", "--cwd", cwd, "--apart", line("full")])).stdout, /kept apart from now on/);
  await go("full");
  await go("quick");
  const { jobs } = (await json(d, "stats")) as StatsResult;
  assert.deepEqual(jobs!.map(({ runs, variant }) => [runs, variant !== undefined]), [[2, false], [2, true]]);
  const plain = await runCli(d, ["explain", "--cwd", cwd, "--apart", "sleep 0.1"]);
  assert.match(plain.stderr, /neither a file nor a variable/);
  assert.equal((await runCli(d, ["explain", "--apart", "abcdef12"])).code, 64);
});

test("explain and forget start no daemon", async (t) => {
  const none = { env: daemonEnv(tempDir("ll-learnt-", t)) };
  for (const args of [["explain", "make"], ["forget", "--all"]]) {
    const { code } = await runCli(none, args);
    assert.equal(code, 69, args.join(" "));
  }
  assert.equal((await runCli(none, ["forget", "make", "--all"])).code, 64);
  assert.equal((await runCli(none, ["forget"])).code, 64);
});

// ------------------------------------------------------------- the machine

test("AC-7: permits are granted the same whatever was learnt, and a queued answer is given the forecast", () => {
  const trace = (memory?: number) => {
    let now = 1_000_000;
    const m = new Machine(() => now, { ...defaultConfig(), pools: { heavy: { capacity: 2 } } });
    if (memory) for (let i = 0; i < 3; i++) m.learnt.add(job(), { ...mib(memory), durationMs: 90_000 });
    const seen: unknown[] = [];
    const permits: string[] = [];
    const ask = (agentId: string, weight = 1) => {
      const { state, entry } = m.acquire({ agentId, opKey: agentId, reason: "r", weight, job: job() });
      seen.push([agentId, state]);
      if (entry?.permitToken) permits.push(entry.permitToken);
      return m.holderAhead("heavy");
    };
    ask("a");
    ask("b");
    m.markStarted(permits[0]);
    now += 10_000;
    const ahead = ask("c", 2);
    ask("d");
    for (const permit of permits) m.release(permit);
    seen.push(m.pending("c").offers.length, m.pending("d").offers.length);
    return { seen, ahead };
  };
  const [without, light, heavy] = [trace(), trace(1), trace(500_000)];
  assert.deepEqual(light.seen, without.seen);
  assert.deepEqual(heavy.seen, without.seen);
  assert.equal(without.ahead, undefined);
  assert.deepEqual(heavy.ahead, { usualHoldMs: 90_000, heldForMs: 10_000 });
});

test("a permit under which nothing started teaches nothing; one marked as started teaches its duration", () => {
  let now = 1_000_000;
  const m = new Machine(() => now, defaultConfig());
  const hold = (started: boolean, more: object = {}) => {
    const { permitToken } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
    if (started) m.markStarted(permitToken!);
    now += 30_000;
    m.release(permitToken!, more);
  };
  hold(false);
  assert.deepEqual(m.learnt.report(), []);
  hold(true);
  assert.deepEqual([m.learnt.forecast(job())!.durationMs, m.learnt.forecast(job())!.memoryBytes], [30_000, undefined]);
  for (const exitCode of [124, 130, 143]) hold(true, { exitCode });
  assert.deepEqual(m.learnt.explain({ job: job() }).history.map((each) => each.notLearnt), ["stopped", "stopped", "stopped", undefined]);
});

test("a job whose end the daemon sees itself teaches what its exit code allows, and nothing when it is unknown and early", () => {
  let now = 1_000_000;
  const m = new Machine(() => now, defaultConfig());
  const auto = (seconds: number, exitCode?: number) => {
    const { permitToken, requestId } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
    m.startJob(permitToken!, 1);
    if (exitCode !== undefined) m.commandExited(permitToken!, exitCode);
    now += seconds * 1_000;
    m.autoRelease(requestId, "gone");
    return m.learnt.explain({ job: job() }).history[0].notLearnt;
  };
  assert.equal(auto(2), "ended_early", "a first run");
  assert.equal(auto(600), undefined);
  assert.equal(auto(2), "ended_early");
  assert.equal(auto(2, 1), "ended_early");
  assert.equal(auto(400, 137), "stopped");
  assert.equal(auto(500), undefined, "long enough");
  assert.equal(auto(2, 0), undefined, "known to have succeeded");
});

test("a run during which the machine slept, or its clock went back, teaches its memory only", async () => {
  let now = 1_700_000_000_000;
  const m = new Machine(() => now, defaultConfig());
  const hold = (ms: number, jumped: boolean, bytes: number) => {
    const { permitToken, requestId } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
    m.startJob(permitToken!, 1);
    m.recordFootprint(requestId, { cores: 1, sampledMs: 60_000, memoryBytes: bytes, memory: "pss" });
    if (jumped) m.clockJumped();
    now += ms;
    m.release(permitToken!, { exitCode: 0 });
    return m.learnt.forecast(job())!;
  };
  hold(60_000, false, 10);
  const slept = hold(8 * 3_600_000, true, 50);
  assert.deepEqual([slept.durationMs, slept.cores, slept.memoryBytes], [60_000, 1, 50]);
  assert.equal(hold(-3_600_000, true, 5).durationMs, 60_000);
  assert.ok(hold(120_000, false, 5).durationMs! > 60_000, "the next job is timed again");
});

test("untimed runs count for the memory of a forecast, not for its confidence", () => {
  const { learnt, teach } = learner();
  const slept = run({ untimed: true, durationMs: 9e7, memoryBytes: 700 * MIB });
  teach(job(), slept);
  const only = learnt.forecast(job())!;
  assert.deepEqual([only.from, only.confidence, only.runs, only.durationMs, only.memoryBytes], ["job", "low", 1, undefined, 700 * MIB]);
  assert.match(formatExplained(learnt.explain({ job: job() }), job(), 0), /^forecast +700Mi; confidence: low/m);
  assert.equal(learnt.forecast(job("build other"))!.memoryBytes, 700 * MIB);
  teach(job(), run(), slept);
  const { confidence, runs, durationMs } = learnt.forecast(job())!;
  assert.deepEqual([confidence, runs, durationMs], ["low", 1, 60_000]);
});

test("the CPU time of a job whose end came late or whose machine slept is that of its samples", () => {
  let now = 1_000_000;
  const cpuMs = (end: (m: Machine, permit: string, requestId: string) => void) => {
    const m = new Machine(() => now, defaultConfig());
    const { permitToken, requestId } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
    m.startJob(permitToken!, 1);
    m.recordFootprint(requestId, { cores: 2, sampledMs: 1_000, memoryBytes: 1, memory: "pss" });
    now += 6_000;
    end(m, permitToken!, requestId);
    return m.stats().operations[0].footprint!.latest.cpuMs;
  };
  assert.equal(cpuMs((m, permit) => m.release(permit, { exitCode: 0 })), 12_000);
  assert.equal(cpuMs((m, permit, id) => (m.commandExited(permit, 0), m.autoRelease(id, "gone"))), 2_000);
  assert.equal(cpuMs((m, permit) => (m.clockJumped(), m.release(permit, { exitCode: 0 }))), 2_000);
});

test("the daemon sees that the machine slept from the gap in its clock", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });
  const daemon = new Daemon({ stateDir: tempDir("ll-learnt-", t) }) as unknown as { machine: { clockJumped: () => void }; watchClock: () => void };
  let jumps = 0;
  daemon.machine = { clockJumped: () => void jumps++ };
  const after = (ms: number) => {
    t.mock.timers.setTime(Date.now() + ms);
    daemon.watchClock();
    return jumps;
  };
  assert.deepEqual([after(5_000), after(30_000), after(-500), after(3_600_000), after(5_000), after(-60_000)], [0, 0, 0, 1, 1, 2]);
});

test("a restart keeps what makes a run teach less, or nothing", () => {
  let now = 1_000_000;
  const learntAfter = (note: (m: Machine, permit: string) => void) => {
    const m = new Machine(() => now, defaultConfig());
    const { permitToken } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
    m.startJob(permitToken!, 1);
    note(m, permitToken!);
    const next = new Machine(() => now, defaultConfig());
    next.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
    now += 60_000;
    next.autoRelease(next.heldEntries()[0].requestId, "gone");
    return next.learnt.explain({ job: job() }).history[0];
  };
  assert.equal(learntAfter((m, permit) => m.jobStopping(permit)).notLearnt, "stopped");
  assert.equal(learntAfter((m, permit) => m.commandExited(permit, 3)).exitCode, 3);
  assert.equal(learntAfter((m) => m.clockJumped()).untimed, true);
});

/** Its processes are found gone after 3 s, then again 8 s later. */
const goneTwice = (runnerTells: boolean, between: (m: Machine, permit: string, requestId: string) => Machine | void) => {
  let now = 1_000_000;
  let m = new Machine(() => now, defaultConfig());
  const { permitToken, requestId } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
  m.startJob(permitToken!, 1, 1, undefined, undefined, true, runnerTells);
  m = between(m, permitToken!, requestId) ?? m;
  m.recordFootprint(requestId, { cores: 2, sampledMs: 3_000, memoryBytes: 1, memory: "pss" });
  now += 3_000;
  m.autoRelease(requestId, "gone");
  now += 8_000;
  const heldBetween = m.heldEntries().length === 1;
  if (heldBetween) m.autoRelease(requestId, "gone");
  const [ended] = m.learnt.explain({ job: job() }).history;
  return { heldBetween, held: m.heldEntries().length, durationMs: ended.durationMs, notLearnt: ended.notLearnt, exitCode: ended.exitCode };
};

test("a job left to a runner that never tells its end lasted until it was found gone (#212)", () => {
  const early = { held: 0, durationMs: 3_000, notLearnt: "ended_early", exitCode: undefined };
  assert.deepEqual(goneTwice(true, () => {}), { heldBetween: true, ...early });
  assert.deepEqual(goneTwice(false, () => {}), { heldBetween: false, ...early });
  assert.deepEqual(goneTwice(true, (m, permit) => m.commandExited(permit, 0)), { heldBetween: false, held: 0, durationMs: 3_000, notLearnt: undefined, exitCode: 0 });
  const restarted = (m: Machine) => {
    const next = new Machine(() => m.now(), defaultConfig());
    next.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
    return next;
  };
  assert.deepEqual(goneTwice(true, restarted), { heldBetween: true, ...early }, "after a restart");
});

test("a job that its runner releases after it was found gone lasted until then (#212)", () => {
  let now = 1_000_000;
  const m = new Machine(() => now, defaultConfig());
  const { permitToken, requestId } = m.acquire({ agentId: "a", opKey: "k", reason: "r", job: job() }).entry!;
  m.startJob(permitToken!, 1, 1, undefined, undefined, true, true);
  now += 3_000;
  m.autoRelease(requestId, "gone");
  now += 4_000;
  m.release(permitToken!, { exitCode: 0 });
  const [{ durationMs, exitCode, notLearnt }] = m.learnt.explain({ job: job() }).history;
  assert.deepEqual([durationMs, exitCode, notLearnt], [3_000, 0, undefined]);
});

test("the exit code of a command that leaves processes behind is what its run is judged by", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-learnt-", t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const go = async (code: number, nth: number) => {
    const command = `sleep 2 & exit ${code}`;
    assert.equal((await runCli(d, ["run", "--cwd", cwd, "--", command])).code, code);
    let history: JobRun[] = [];
    await until("the permit is released", async () => (history = (await c.request<ExplainJobResult>("explain_job", { job: recogniseJob(command, cwd) })).history).length === nth);
    return [history[0].exitCode, history[0].notLearnt];
  };
  assert.deepEqual(await go(1, 1), [1, "ended_early"]);
  assert.deepEqual(await go(0, 2), [0, undefined]);
});

test("stats and explain say that a run taught nothing, and compare no two kinds of memory", () => {
  const { learnt, clock, teach } = learner();
  teach(job(), run({ memory: "rss" }), run({ memoryBytes: 200 * MIB }), run({ notLearnt: "stopped" }));
  const stats = { since: clock.now, operations: [], agents: [], kept: { operations: 1, permitsPerOperation: 1 }, jobs: learnt.report() } as unknown as StatsResult;
  assert.match(formatStats(stats, clock.now, 100), /last run .*nothing learnt: stopped/);
  const lines = formatExplained(learnt.explain({ job: job() }), job(), clock.now).split("\n");
  assert.match(lines.find((line) => /^ .*200Mi/.test(line))!, /200Mi$/, "no gap between pss and rss");
});
