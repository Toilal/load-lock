import { type DaemonHandle, delay, onCleanup, startDaemon, tempDir, until } from "./testutil.js";
import { hermesTools, noPython, processAlive } from "./hermes-tools.js";
import type { EntrySnapshot, StatsResult } from "../shared/protocol.js";
import test from "node:test";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The jobs of the Hermes plugin: run_with_permit, their output, their end and their stop. */

/** The files of the outputs of the jobs. */
const outputs = (d: DaemonHandle) => (existsSync(join(d.dir, "jobs")) ? readdirSync(join(d.dir, "jobs")) : []);

test("hermes plugin: job results say what became of the command and its permit", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const tmp = tempDir("ll-hermes-tmp-", t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = async (opKey: string): Promise<string> =>
    (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
  const holders = async (): Promise<any[]> => (await c.request("status")).pools[0].holders;

  const call = hermesTools({ ...d, env: { ...d.env, TMPDIR: tmp } }, t);
  const run = async (permit: string, command: string, more = {}) =>
    call("h_run_with_permit", { permit_token: permit, command, wait: true, wait_timeout_ms: 20_000, ...more });
  const outcome = (r: any) => [r.state, r.ok, r.exit_code, r.permit_released];

  assert.deepEqual(outcome(await run("prm_bogus", "true")), ["failed", false, 69, true], "unknown permit");
  assert.deepEqual(outcome(await run(await acquire("ok"), "exit 3")), ["finished", true, 3, true]);
  assert.deepEqual(outcome(await run(await acquire("signal"), "kill -TERM $$")), ["finished", true, 143, true]);

  const long = await run(await acquire("stopped"), "sleep 60", { wait: false });
  for (let i = 0; i < 2; i++) await call("h_job_stop", { job_id: long.job_id });
  const stopped = await call("h_wait_for_completion", { job_id: long.job_id, timeout_ms: 20_000 });
  assert.deepEqual([stopped.state, stopped.cause, stopped.permit_released], ["stopped_by_request", "stopped", true]);

  const late = await call("stop_once_exited", { permit_token: await acquire("late"), command: "sleep 1" });
  assert.equal(late.stop.stopping, false, "nothing known to stop");
  assert.deepEqual([late.end.state, late.end.cause, late.end.permit_released], ["finished", "job_ended", true]);

  const missing = join(d.dir, "missing");
  const cwd = await run(await acquire("cwd"), "true", { cwd: missing });
  assert.deepEqual(outcome(cwd), ["failed", false, 127, true]);
  assert.ok(cwd.error.includes(missing), cwd.error);
  assert.deepEqual(await holders(), []);

  const dots = await run(await acquire("dots"), "echo first; for i in $(seq 300); do printf .; sleep 0.002; done");
  assert.match(dots.output_tail, /^first\n\.{300}$/, "small writes all stay in the tail");
  assert.deepEqual(outputs(d), [], "no output is left");

  const permit = await acquire("background");
  const bg = await run(permit, "printf unterminated >&2; sleep 60 >/dev/null 2>&1 & true");
  const [holder] = await holders();
  onCleanup(t, () => processAlive(-holder.pgid) && process.kill(-holder.pgid, "SIGKILL"));
  assert.deepEqual(outcome(bg), ["finished", true, 0, false]);
  assert.ok(bg.next_action.includes(`request ${holder.requestId}, process group ${holder.pgid}`), bg.next_action);

  const busy = await run(permit, "true");
  assert.deepEqual(outcome(busy), ["failed", false, 69, false]);
  assert.match(busy.error, /permit already in use/);
  await call("fail_pending", { on: true });
  const unasked = await run(permit, "true");
  assert.equal(unasked.permit_released, false);
  assert.match(unasked.next_action, /could not be asked \(pending failed\)/);
  await call("fail_pending", { on: false });

  const refused = await call("h_job_stop", { job_id: busy.job_id });
  assert.deepEqual([refused.stopping, refused.permit_released], [false, false], "the processes are those of another job");
  assert.ok(refused.note.includes(`process group ${holder.pgid}`), refused.note);
  assert.equal((await call("h_job_stop", { job_id: bg.job_id })).stopping, true);
  await until("the background processes are gone", async () => (await holders()).length === 0);
  const { jobs } = await c.request<StatsResult>("stats");
  assert.deepEqual([jobs![0].last!.notLearnt, jobs![0].last!.exitCode], ["stopped", 0], "nothing is learnt of a job that is stopped");
  for (const [tool, input] of [["h_wait_for_completion", { job_id: bg.job_id }], ["h_job_stop", { job_id: bg.job_id }]] as const) {
    assert.equal((await call(tool, input)).permit_released, true, `${tool} asks again`);
  }

  await until("the output of the background processes is removed", () => outputs(d).length === 0, 15_000, 50);
  assert.equal((await call("h_job_status", { job_id: bg.job_id })).output_tail, bg.output_tail);

  for (const code of [65, 69, 127]) {
    const own = await run(await acquire(`own ${code}`), `echo 'load-lock: permit no longer startable (gone)' >&2; exit ${code}`);
    assert.deepEqual([...outcome(own), own.error], ["finished", true, code, true, undefined], "the command ran, whatever it says and exits with");
  }

  const inner = "echo 'load-lock: permit already in use (permit is running_tracked; cannot start)' >&2";
  assert.deepEqual(outcome(await run(await acquire("inner"), `${inner}; true`)), ["finished", true, 0, true], "the command's own notes");

  const tracked = join(d.dir, "tracked");
  const killing = run(await acquire("killed"), `for i in $(seq 400); do [ -e '${tracked}' ] && break; sleep 0.05; done; kill -KILL $PPID; exec sleep 60`);
  await until("the permit is tracked", async () => (await holders())[0]?.phase === "running_tracked");
  const [orphan] = await holders();
  onCleanup(t, () => process.kill(-orphan.pgid, "SIGKILL"));
  writeFileSync(tracked, "");
  assert.deepEqual(outcome(await killing), ["finished", true, -9, false], "load-lock run killed, its command alive");
  await c.request("release", { permitToken: (await c.request("pending", { agentId: "hermes" })).held[0].permitToken });

  const lost = await acquire("lost");
  await d.stop();
  const unreachable = await run(lost, "true");
  assert.equal(unreachable.permit_released, false);
  assert.match(unreachable.next_action, /could not be asked/);
  assert.deepEqual([unreachable.state, unreachable.exit_code], ["failed", 70], "the command was not started");
  assert.deepEqual(readdirSync(tmp), [], "no status file is left");
});

const deaths: [string, (hermes: ChildProcess) => unknown][] = [
  ["ends", (hermes) => hermes.stdin!.end()],
  ["is killed", (hermes) => hermes.kill("SIGKILL")],
  ["is interrupted from its terminal", (hermes) => process.kill(-hermes.pid!, "SIGINT")],
];
for (const [death, end] of deaths) {
  test(`hermes plugin: a job that keeps writing goes to its end when Hermes ${death}, and a later job removes its output (#142)`, { skip: noPython }, async (t) => {
    // Only the run releases the permit in time.
    const d = await startDaemon(t, undefined, undefined, { LOAD_LOCK_SWEEP_MS: "60000" });
    const tmp = tempDir("ll-hermes-tmp-", t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const permit = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
    const call = hermesTools({ ...d, env: { ...d.env, TMPDIR: tmp } }, t);
    const done = join(d.dir, "done");
    const job = await call("h_run_with_permit", { permit_token: await permit("job"), command: `for i in $(seq 25); do echo $i || exit 1; sleep 0.2; done; touch '${done}'` });
    assert.equal(job.state, "running");
    await until("the permit is tracked", async () => (await c.request("status")).pools[0].holders[0]?.phase === "running_tracked");
    end(call.hermes);
    await until("Hermes is gone", () => call.hermes.exitCode !== null || call.hermes.signalCode !== null);
    // The run then warns that it cannot write its status file, and nobody reads that.
    for (const name of readdirSync(tmp)) rmSync(join(tmp, name), { recursive: true });
    assert.equal(existsSync(done), false, "Hermes is gone before the job ends");

    await until("the job reaches its last command", () => existsSync(done), 15_000, 50);
    await until("the permit is released", async () => (await c.request("status")).pools[0].holders.length === 0, 5_000, 50);
    const released = (await c.request("events")).events.filter((e: any) => e.type === "released");
    assert.deepEqual(released.map((e: any) => e.outcome), ["success"], "by the run, which knows the outcome");

    const [left] = outputs(d);
    const path = join(d.dir, "jobs", left);
    assert.match(readFileSync(path, "utf8"), /^1\n2\n[^]*\n25\n$/);
    const old = new Date(Date.now() - 25 * 3600_000);
    utimesSync(path, old, old);
    const later = await hermesTools(d, t)("h_run_with_permit", { permit_token: await permit("later"), command: "echo ok", wait: true, wait_timeout_ms: 20_000 });
    assert.equal(later.output_tail, "ok\n");
    assert.deepEqual(outputs(d), []);
  });
}

test("hermes plugin: the output of a job is read from its file while it runs, and bounded (#142)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const permit = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
  const go = join(d.dir, "go");
  const cut = await call("h_run_with_permit", { permit_token: await permit("cut"), command: `printf 'a\\342\\202'; while [ ! -e '${go}' ]; do sleep 0.05; done; printf '\\254'; exit 4` });
  await until("it writes", async () => (await call("h_job_status", { job_id: cut.job_id })).output_tail === "a");
  assert.equal(outputs(d).length, 1);
  writeFileSync(go, "");
  const ended = await call("h_wait_for_completion", { job_id: cut.job_id, timeout_ms: 20_000 });
  assert.deepEqual([ended.output_tail, ended.exit_code, ended.permit_released], ["a€", 4, true]);
  assert.deepEqual(outputs(d), []);

  for (const offset of [0, 1, 2, 3]) {
    const file = join(d.dir, "text");
    writeFileSync(file, "🔒".repeat(9_000) + "x".repeat(offset));
    const { output_tail } = await call("h_run_with_permit", { permit_token: await permit(`long ${offset}`), command: `cat '${file}'`, wait: true, wait_timeout_ms: 20_000 });
    assert.equal(output_tail, "🔒".repeat(4_000 - offset) + "x".repeat(offset));
  }

  rmSync(join(d.dir, "jobs"), { recursive: true });
  writeFileSync(join(d.dir, "jobs"), "mine");
  const piped = await call("h_run_with_permit", { permit_token: await permit("piped"), command: "echo out; echo err >&2; exit 3", wait: true, wait_timeout_ms: 20_000 });
  assert.deepEqual([piped.output_tail.split("\n").sort(), piped.exit_code], [["", "err", "out"], 3], "no file can be made");
});

test("hermes plugin: a job stopped before its command starts gives its permit back (#107)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const call = hermesTools(d, t);
  const acquire = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry;
  const held = async () => (await c.request("status")).pools[0].holders.map((h: EntrySnapshot) => [h.requestId, h.phase]);
  const ran = join(d.dir, "ran");
  const slow = {
    "before it handles signals": (marker: string) => `require("node:fs").writeFileSync(${marker}, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`,
    "before it reaches the daemon": (marker: string) => `
      const { connect } = require("node:net").Socket.prototype;
      require("node:net").Socket.prototype.connect = function (...args) { setTimeout(() => connect.apply(this, args), 30_000); return this; };
      process.on("newListener", (event) => event === "SIGINT" && setImmediate(() => require("node:fs").writeFileSync(${marker}, "")));`,
  };
  for (const [when, script] of Object.entries(slow)) {
    const marker = join(d.dir, `${when}.marker`);
    const file = join(d.dir, `${when}.cjs`);
    writeFileSync(file, `if (process.argv[2] === "run") { ${script(JSON.stringify(marker))} }`);
    const { requestId, permitToken } = await acquire(when);
    await call("preload_run", { file });
    const job = await call("h_run_with_permit", { permit_token: permitToken, command: `touch '${ran}'` });
    await until("the run is on its way", () => existsSync(marker));
    assert.deepEqual(await held(), [[requestId, "claimed"]], when);
    await call("preload_run", { file: null });
    await call("h_job_stop", { job_id: job.job_id });
    const end = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
    assert.deepEqual([end.state, end.cause, end.permit_released], ["stopped_by_request", "stopped", true], `${when}: ${end.next_action}`);
    assert.deepEqual(await held(), [], when);
  }
  assert.equal(existsSync(ran), false);
});

test("hermes plugin: the end of a stopped job is told once the daemon has seen it (#107)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t, undefined, undefined, { LOAD_LOCK_SWEEP_MS: "60000" });
  const c = d.client();
  const call = hermesTools(d, t);
  const ready = join(d.dir, "ready");
  const { permitToken } = (await c.request("acquire", { agentId: "hermes", opKey: "K", reason: "test" })).entry;
  const job = await call("h_run_with_permit", { permit_token: permitToken, command: `(trap 'sleep 1; exit' TERM; touch '${ready}'; while :; do sleep 0.05; done) & wait` });
  await until("the background process runs", () => existsSync(ready));
  const [{ pgid }] = (await c.request("status")).pools[0].holders;
  onCleanup(t, () => processAlive(-pgid!) && process.kill(-pgid!, "SIGKILL"));

  await call("h_job_stop", { job_id: job.job_id });
  await until("nothing of the job is left", () => !processAlive(-pgid!));
  await until("load-lock run has exited", async () => !(await call("h_job_status", { job_id: job.job_id })).running);
  assert.equal((await c.request("status")).pools[0].holders.length, 1, "the daemon has not seen it");
  const checked = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 0 });
  assert.doesNotMatch(checked.next_action, /still run/);
  const waiting = call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
  await delay(500);
  await c.request("release", { permitToken }); // as the sweep does
  const end = await waiting;
  assert.deepEqual([end.state, end.permit_released], ["stopped_by_request", true], end.next_action);
});

test("hermes plugin: a stop that follows the end of the command does not say that it stopped it (#129)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const call = hermesTools(d, t);
  const { requestId, permitToken } = (await c.request("acquire", { agentId: "hermes", opKey: "K", reason: "test" })).entry;
  const go = join(d.dir, "go");
  const command = `(trap 'sleep 0.3; exit' TERM; while :; do sleep 0.05; done) >/dev/null 2>&1 & while [ ! -e '${go}' ]; do sleep 0.05; done`;
  const job = await call("h_run_with_permit", { permit_token: permitToken, command });
  await until("the permit is tracked", async () => (await c.request("status")).pools[0].holders[0]?.phase === "running_tracked");
  const [{ pid, pgid }] = (await c.request("status")).pools[0].holders;
  onCleanup(t, () => processAlive(-pgid!) && process.kill(-pgid!, "SIGKILL"));
  writeFileSync(go, "");
  await until("the command has ended", () => !processAlive(pid!), 15_000, 5);
  await delay(100);

  for (let i = 0; i < 2; i++) assert.equal((await call("h_job_stop", { job_id: job.job_id })).stopping, true);
  const end = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
  assert.deepEqual([end.state, end.cause, end.exit_code], ["finished", "job_ended", 0]);
  await until(`nothing holds ${requestId}`, async () => (await c.request("status")).pools[0].holders.length === 0);
  assert.equal(processAlive(-pgid!), false);
});
