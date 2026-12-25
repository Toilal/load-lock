/**
 * Damaged state files and writes that fail: the daemon starts on what it can
 * read, keeps the damaged file, and says so in `status`, an event, `doctor`
 * and daemon.log.
 */
import { type DaemonHandle, daemonEnv, daemonMainPath, runCli, runNode, startDaemon, tempDir, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOG_MAX_BYTES, openLog } from "../core/log.js";
import { loadState } from "../core/persist.js";
import { Machine, defaultConfig } from "../core/state.js";
import type { LLClient } from "../shared/client.js";
import type { MachineEvent, StatusResult } from "../shared/protocol.js";

const held = (requestId: string, extra: Record<string, unknown> = {}) => ({
  requestId,
  pool: "heavy",
  agentId: "A",
  opKey: requestId,
  reason: "build",
  weight: 1,
  state: "held",
  permitToken: `prm_${requestId}`,
  phase: "running_untracked",
  claimedAt: Date.now(),
  ...extra,
});

async function connected(d: DaemonHandle): Promise<LLClient> {
  const c = d.client();
  await c.connect();
  return c;
}

const status = (c: LLClient) => c.request<StatusResult>("status", {});

async function recoveries(c: LLClient): Promise<string[]> {
  const { events } = await c.request<{ events: MachineEvent[] }>("events", { sinceEventId: 0 });
  return events.filter((e) => e.type === "state_recovered").map((e) => String(e.detail));
}

const logOf = (dir: string) => readFileSync(join(dir, "daemon.log"), "utf8");

test("an invalid config.json is kept aside and the daemon starts on defaults, saying so", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const config = join(dir, "config.json");
  writeFileSync(`${config}.corrupt`, "an older one");
  writeFileSync(config, '{ "config": { "version": 7, ');
  const c = await connected(await startDaemon(t, dir));

  assert.deepEqual((await c.request("get_config")).config, defaultConfig());
  assert.equal(existsSync(config), false);
  assert.equal(readFileSync(`${config}.corrupt`, "utf8"), '{ "config": { "version": 7, ', "the latest damaged file is kept");
  const expected = `${config} is not valid JSON; kept as ${config}.corrupt, started with the default configuration`;
  assert.deepEqual(await recoveries(c), [expected]);
  assert.deepEqual((await status(c)).warnings, [expected]);
  assert.ok(logOf(dir).includes(expected));
  c.close();
});

for (const content of ["", "null", "[]", '{"config":3}']) {
  test(`config.json containing ${JSON.stringify(content)} is damaged`, (t) => {
    const dir = tempDir("ll-persist-", t);
    writeFileSync(join(dir, "config.json"), content);
    const { config, problems } = loadState(dir);
    assert.deepEqual(config, defaultConfig());
    assert.equal(problems.length, 1);
    assert.ok(existsSync(join(dir, "config.json.corrupt")));
  });
}

test("a bad value in config.json gives way to its default; the rest of the file is used", (t) => {
  const dir = tempDir("ll-persist-", t);
  const path = join(dir, "config.json");
  const agents = `{"ok":{"note":"n"},"bad":{"note":1},"__proto__":{"note":"n"}}`;
  writeFileSync(
    path,
    `{"config":{"version":5,"offerTimeoutMs":"30000","maxWaitMs":null,"startTimeoutMs":60000,
      "pools":{"heavy":{"capacity":"4","kept":1},"gpu":{"capacity":3},"odd":2,"__proto__":{"capacity":9}},
      "guidance":{"notes":4,"heavyWorkHeuristic":"h","agents":${agents}},"future":true},
      "history":[{"author":"a"},"junk"]}`,
  );
  const { config, history, problems } = loadState(dir);
  assert.deepEqual(config, {
    ...defaultConfig(),
    version: 5,
    startTimeoutMs: 60_000,
    pools: { heavy: { capacity: 1, kept: 1 }, gpu: { capacity: 3 }, odd: { capacity: 1 } },
    guidance: { heavyWorkHeuristic: "h", agents: { ok: { note: "n" } } },
    future: true,
  });
  assert.deepEqual(history, [{ author: "a" }]);
  assert.deepEqual(
    problems.map((p) => p.replace(`${path}: `, "")),
    [
      "offerTimeoutMs must be an integer within [1000, 600000]; using the default, 30000",
      "maxWaitMs must be an integer within [0, 600000]; using the default, 5000",
      'pool name cannot be "__proto__"; the pool is left out',
      'pool "heavy": capacity must be a non-negative integer; using 1',
      'pool "odd": capacity must be a non-negative integer; using 1',
      "guidance.notes must be a string; it is left out",
      'guidance.agents "bad": note must be a string; it is left out',
      'guidance.agents id cannot be "__proto__"; it is left out',
      "history has malformed entries; they are left out",
    ],
  );
  assert.ok(existsSync(path), "the file is not set aside");
});

for (const pools of ["{}", "[]", "null", '{"":{"capacity":4}}', '{"__proto__":{"capacity":4}}']) {
  test(`stored pools ${pools} give way to the default ones`, (t) => {
    const dir = tempDir("ll-persist-", t);
    writeFileSync(join(dir, "config.json"), `{"config":{"pools":${pools}}}`);
    const { config, problems } = loadState(dir);
    assert.deepEqual(config, defaultConfig());
    assert.match(problems.at(-1)!, /pools has no usable pool; using the default ones$/);
  });
}

test("a held journal entry without a numeric weight is skipped and counted; capacity stays enforced", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const journal = join(dir, "journal.json");
  const content = JSON.stringify([held("bad", { weight: undefined }), held("good")]);
  writeFileSync(journal, content);
  const c = await connected(await startDaemon(t, dir));

  const st = await status(c);
  assert.deepEqual(st.pools[0].holders.map((h) => h.requestId), ["good"]);
  assert.equal(st.pools[0].used, 1);
  assert.deepEqual(st.warnings, [
    `${journal}: skipped 1 entry malformed or of an unknown kind; the file as it was is kept as ${journal}.corrupt`,
  ]);
  assert.equal(readFileSync(`${journal}.corrupt`, "utf8"), content);
  const res = await c.request("acquire", { agentId: "B", opKey: "op", reason: "r" });
  assert.equal(res.state, "queued", "the pool is full");
  c.close();
});

test("journal entries without a sound weight, owner, token or time are skipped", () => {
  const bad = [
    { weight: "1" },
    { weight: 0 },
    { pool: "__proto__" },
    { opKey: undefined },
    { permitToken: undefined },
    { permitToken: 3 },
    { claimedAt: undefined },
    { claimedAt: "now" },
    { claimedAt: null },
    { state: "queued", weight: null },
  ].map((extra, i) => held(`bad${i}`, extra));
  const m = new Machine();
  const res = m.restore([...bad, null, held("good")], () => null);
  assert.deepEqual([res.kept, res.queued, res.skipped], [1, 0, bad.length + 1]);
  assert.equal(m.used("heavy"), 1);
});

test("a mistyped optional field of a journal entry is left out and the permit kept", () => {
  const m = new Machine();
  const tracked = { phase: "running_tracked", pid: 42 };
  const nulls = { cwd: null, agentLabel: null, pidStartTime: null, startedAt: null, reason: null, pgid: 0 };
  const probed: unknown[] = [];
  const res = m.restore(
    [held("nulls", { ...tracked, ...nulls }), held("nopid", { ...tracked, pid: null }), held("wait", { state: "queued", enqueuedAt: "1" })],
    (e) => {
      probed.push([e.pid, e.pgid, e.pidStartTime]);
      return true;
    },
  );
  assert.deepEqual([res.kept, res.queued, res.skipped], [2, 1, 0]);
  assert.deepEqual(probed, [[42, undefined, undefined]]);
  const { reason, cwd, agentLabel, startedAt, phase } = m.entryById("nulls");
  assert.deepEqual({ reason, cwd, agentLabel, startedAt, phase }, {
    reason: "", cwd: undefined, agentLabel: undefined, startedAt: undefined, phase: "running_tracked",
  });
  assert.equal(m.entryById("nopid").phase, "running_untracked");
});

test("a tracked journal entry without a process gets a lease, so that it cannot be held forever", () => {
  const m = new Machine();
  m.restore([held("lost", { phase: "running_tracked" })], () => null);
  const entry = m.entryById("lost");
  assert.equal(entry.phase, "running_untracked");
  assert.ok(entry.leaseDeadline! > Date.now());
});

test("an unreadable journal.json is kept aside and reported; no token leaks", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const journal = join(dir, "journal.json");
  writeFileSync(journal, '[{"permitToken": prm_secret');
  const c = await connected(await startDaemon(t, dir));

  const expected = `${journal} is not valid JSON; kept as ${journal}.corrupt, started without its permits and requests`;
  assert.deepEqual(await recoveries(c), [expected]);
  assert.deepEqual((await status(c)).warnings, [expected]);
  assert.ok(logOf(dir).includes(expected));
  assert.equal(readFileSync(`${journal}.corrupt`, "utf8"), '[{"permitToken": prm_secret');
  assert.equal((await c.request("acquire", { agentId: "A", opKey: "op", reason: "r" })).state, "granted");
  c.close();
});

test("a journal that cannot be written is reported until a write succeeds, and logged once", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(d);
  assert.deepEqual((await status(c)).warnings, []);

  const journal = join(d.dir, "journal.json");
  await until("a directory takes the journal's place", () => {
    rmSync(journal, { force: true });
    try {
      mkdirSync(journal);
      return true;
    } catch {
      return false;
    }
  }, 5_000, 10);
  const warning = async () => ((await status(c)).warnings ?? []).join();
  await until("status reports the failure", async () => (await warning()).startsWith(`${journal} cannot be written: `), 5_000, 20);
  for (let i = 0; i < 5; i++) await c.request("heartbeat", { agentId: "A" });
  assert.equal(logOf(d.dir).split("cannot be written").length - 1, 1);

  rmdirSync(journal);
  await until("the warning goes", async () => (await warning()) === "", 5_000, 20);
  assert.match(logOf(d.dir), /journal\.json is written again/);
  c.close();
});

test("configure: when the config cannot be saved it fails and changes nothing", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(d);
  await c.request("acquire", { agentId: "A", opKey: "op", reason: "r" });
  await c.request("acquire", { agentId: "B", opKey: "op", reason: "r" });
  const before = await c.request("get_config");
  mkdirSync(join(d.dir, "config.json"));

  const raise = { expectedVersion: 1, changes: { pools: { heavy: { capacity: 4 } } }, reason: "r", author: "t" };
  await assert.rejects(c.request("configure", raise), /config\.json cannot be written, so nothing changed/);
  assert.deepEqual(await c.request("get_config"), before);
  assert.equal((await status(c)).pools[0].queue.length, 1, "nobody is admitted");
  assert.match(logOf(d.dir), /configure: .*cannot be written/);

  rmdirSync(join(d.dir, "config.json"));
  assert.equal((await c.request("configure", raise)).config.pools.heavy.capacity, 4);
  assert.equal((await status(c)).pools[0].offers.length, 1);
  c.close();
});

test("doctor names a damaged config.json, with the daemon started by it or none", async (t) => {
  for (const noSpawn of ["1", "0"]) {
    const dir = tempDir("ll-persist-", t);
    const config = join(dir, "config.json");
    writeFileSync(config, "{");
    const env = { ...daemonEnv(dir), LOAD_LOCK_NO_SPAWN: noSpawn };
    const { code, stdout, stderr } = await runCli({ env }, ["doctor", "--json"]);
    assert.equal(code, noSpawn === "1" ? 69 : 0, stderr);
    const named = JSON.parse(stdout).warnings.filter((w: string) => w.startsWith(`${config} is not valid JSON`));
    assert.equal(named.length, 1, stdout);
    assert.equal(existsSync(config), noSpawn === "1", "doctor itself changes nothing");
  }
});

test("status and doctor say a bad config value once", async (t) => {
  const dir = tempDir("ll-persist-", t);
  writeFileSync(join(dir, "config.json"), '{"config":{"offerTimeoutMs":"1"}}');
  const d = await startDaemon(t, dir);
  assert.match((await runCli(d, ["status"])).stdout, /warning: .*offerTimeoutMs must be an integer/);
  const { warnings } = JSON.parse((await runCli(d, ["doctor", "--json"])).stdout);
  assert.equal(warnings.filter((w: string) => w.includes("offerTimeoutMs")).length, 1);

  const c = await connected(d);
  await c.request("configure", { expectedVersion: 1, changes: { offerTimeoutMs: 60_000 }, reason: "r", author: "t" });
  assert.deepEqual((await status(c)).warnings, [], "the saved file has no bad value");
  c.close();
});

test("daemon.log: start and stop, one line each, rotated once at its size limit", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(d);
  await status(c); // an answer means that the daemon handles SIGTERM
  c.close();
  await d.stop();
  assert.match(logOf(d.dir), /^\S+Z \[\d+\] started v\S+ on \S+\n\S+Z \[\d+\] stopped\n$/);

  const path = join(d.dir, "daemon.log");
  writeFileSync(`${path}.1`, "older");
  writeFileSync(path, "x".repeat(LOG_MAX_BYTES));
  openLog(d.dir)("two\nlines");
  assert.match(logOf(d.dir), /^\S+Z \[\d+\] two lines\n$/);
  assert.equal(readFileSync(`${path}.1`, "utf8").length, LOG_MAX_BYTES);
});

test("a daemon that finds the socket taken leaves the state files alone", async (t) => {
  const d = await startDaemon(t);
  const c = await connected(d);
  await status(c); // an answer means that the daemon has read its state
  c.close();
  const config = join(d.dir, "config.json");
  writeFileSync(config, "{");
  const { code } = await runNode([daemonMainPath, "--state-dir", d.dir, "--socket", d.sock], { env: d.env });
  assert.equal(code, 0);
  assert.equal(readFileSync(config, "utf8"), "{");
});

test("waiting requests of a pool lost with config.json are reported and kept aside; the others survive", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const journal = join(dir, "journal.json");
  const waiting = (id: string, pool: string) => held(id, { pool, state: "queued", permitToken: undefined, phase: undefined });
  const content = JSON.stringify([
    held("holder"),
    waiting("lost1", "net"),
    waiting("lost2", "constructor"),
    waiting("kept", "heavy"),
  ]);
  writeFileSync(join(dir, "config.json"), "{");
  writeFileSync(journal, content);
  const c = await connected(await startDaemon(t, dir));

  const st = await status(c);
  assert.deepEqual(st.pools[0].queue.map((q) => q.requestId), ["kept"]);
  assert.equal(
    st.warnings![1],
    `${journal}: dropped 2 waiting requests of pools that are not configured; the file as it was is kept as ${journal}.corrupt`,
  );
  assert.equal(readFileSync(`${journal}.corrupt`, "utf8"), content);
  c.close();
});

test("a permit held in a pool lost with config.json brings the pool back with capacity 0, saying so", async (t) => {
  const dir = tempDir("ll-persist-", t);
  writeFileSync(
    join(dir, "journal.json"),
    JSON.stringify([held("running", { pool: "gpu" }), held("next", { pool: "gpu", state: "queued", permitToken: undefined, phase: undefined })]),
  );
  const c = await connected(await startDaemon(t, dir));

  const st = await status(c);
  assert.deepEqual(
    st.pools.map((p) => [p.pool, p.capacity, p.holders.map((h) => h.requestId), p.queue.map((q) => q.requestId)]),
    [
      ["heavy", 1, [], []],
      ["gpu", 0, ["running"], ["next"]],
    ],
  );
  assert.match(st.warnings!.join(), /pool "gpu" was not configured but had a held permit: it is back with capacity 0/);
  assert.equal((await recoveries(c)).filter((detail) => detail.startsWith('pool "gpu"')).length, 1);
  assert.equal((await c.request("release", { permitToken: "prm_running" })).releasedNow, true);
  assert.equal((await status(c)).pools[1].queue.length, 1, "nothing is admitted before the capacity is set");

  const other = await c.request("configure", { expectedVersion: st.config.version, changes: { maxWaitMs: 1 }, reason: "r", author: "t" });
  assert.match((await status(c)).warnings!.join(), /pool "gpu"/, "another change leaves the warning");
  await c.request("configure", { expectedVersion: other.config.version, changes: { pools: { gpu: { capacity: 2 } } }, reason: "r", author: "t" });
  assert.deepEqual((await status(c)).warnings, []);
  c.close();
});

test("a config.json with a bad value is left as it is when a pool is brought back for a held permit", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const config = join(dir, "config.json");
  const content = JSON.stringify({ config: { version: 3, pools: [{ gpu: { capacity: 4 } }] }, history: [] });
  writeFileSync(config, content);
  writeFileSync(join(dir, "journal.json"), JSON.stringify([held("running", { pool: "gpu" })]));
  const c = await connected(await startDaemon(t, dir));
  assert.deepEqual((await status(c)).pools.map((p) => [p.pool, p.capacity]), [["heavy", 1], ["gpu", 0]]);
  assert.equal(readFileSync(config, "utf8"), content);
  c.close();
});

test("the queue of a pool brought back for a held permit survives the next restart", async (t) => {
  const dir = tempDir("ll-persist-", t);
  writeFileSync(
    join(dir, "journal.json"),
    JSON.stringify([held("running", { pool: "gpu" }), held("next", { pool: "gpu", state: "queued", permitToken: undefined, phase: undefined })]),
  );
  const first = await startDaemon(t, dir);
  let c = await connected(first);
  const st = await status(c);
  await c.request("release", { permitToken: "prm_running" });
  c.close();
  await first.stop();
  c = await connected(await startDaemon(t, dir));
  assert.deepEqual((await status(c)).pools[1].queue.map((q) => q.requestId), ["next"], "it waits over a restart too");
  const { config } = await c.request("configure", { expectedVersion: st.config.version, changes: { pools: { gpu: { capacity: 1 } } }, reason: "r", author: "t" });
  assert.deepEqual(config.pools, { heavy: { capacity: 1 }, gpu: { capacity: 1 } });
  assert.equal((await status(c)).pools[1].offers.length, 1);
  c.close();
});

test("a sound journal is neither reported nor copied", async (t) => {
  const dir = tempDir("ll-persist-", t);
  writeFileSync(join(dir, "journal.json"), JSON.stringify([held("good")]));
  const c = await connected(await startDaemon(t, dir));
  assert.deepEqual((await status(c)).warnings, []);
  assert.equal(existsSync(join(dir, "journal.json.corrupt")), false);
  c.close();
});

test("daemon.json that cannot be written at start is written once it can be", async (t) => {
  const dir = tempDir("ll-persist-", t);
  const path = join(dir, "daemon.json");
  mkdirSync(path);
  const d = await startDaemon(t, dir);
  const c = await connected(d);
  assert.ok((await status(c)).warnings!.some((w) => w.startsWith(`${path} cannot be written: `)));
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".tmp-")), [], "no temporary file is left");

  rmdirSync(path);
  await until("a sweep writes it", async () => (await status(c)).warnings!.length === 0, 5_000, 20);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).pid, d.child.pid);
  c.close();
});
