/** Waits and holds of ended permits: the aggregation, `load-lock stats`, and the estimate a queued agent gets (#39). */
import { onCleanup, runCli, startDaemon, tempDir, daemonEnv, daemonsIn, type DaemonHandle } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { formatStats } from "../cli/stats.js";
import { Machine, defaultConfig } from "../core/state.js";
import { EndedPermits, OPERATIONS_KEPT, PERMITS_KEPT, type EndedPermit } from "../core/stats.js";
import type { AcquireParams, JournalEntry, StatsResult } from "../shared/protocol.js";

const SECOND = 1_000;

function mk(capacity = 1) {
  let t = 1_000_000;
  const clock = () => t;
  const m = new Machine(clock, { ...defaultConfig(), pools: { heavy: { capacity } } });
  const ask = (agentId: string, opKey: string, more: Partial<AcquireParams> = {}) => m.acquire({ agentId, opKey, reason: "why", ...more });
  return {
    m,
    clock,
    ask,
    pass: (seconds: number) => void (t += seconds * SECOND),
    /** One permit granted at once, held `seconds`, then released. */
    hold(agentId: string, opKey: string, seconds: number, more?: Partial<AcquireParams>) {
      const { entry } = ask(agentId, opKey, more);
      t += seconds * SECOND;
      m.release(entry!.permitToken!);
    },
  };
}

const permit = (more: Partial<EndedPermit>): EndedPermit => ({ operation: "op", agentId: "a", waitMs: 0, heldMs: 0, reclaimed: false, ...more });
const NOTHING = { count: 0, wait: undefined, held: undefined };

test("stats: two permits of an op key give their count, waits and holds, per operation and per agent", () => {
  const { m, ask, pass } = mk();
  const a = ask("a", "build");
  ask("b", "build");
  pass(10);
  m.release(a.entry!.permitToken!);
  pass(2);
  const { entry } = m.claim(m.pending("b").offers[0].offerToken!);
  pass(30);
  m.release(entry.permitToken!);

  const { since, operations, agents } = m.stats();
  assert.equal(since, m.startedAt);
  assert.deepEqual(operations, [
    {
      operation: "build",
      completed: { count: 2, wait: { medianMs: 6 * SECOND, longestMs: 12 * SECOND }, held: { medianMs: 20 * SECOND, longestMs: 30 * SECOND } },
      reclaimed: NOTHING,
    },
  ]);
  assert.deepEqual(
    agents.map((g) => [g.agentId, g.completed.count, g.completed.wait!.longestMs, g.completed.held!.longestMs]),
    [["b", 1, 12 * SECOND, 30 * SECOND], ["a", 1, 0, 10 * SECOND]],
  );
});

test("stats: a wait lasts from the request to the permit, a missed offer included", () => {
  const { m, ask, pass } = mk();
  const a = ask("a", "op");
  const b = ask("b", "op");
  m.release(a.entry!.permitToken!);
  pass(5);
  m.decline(m.pending("b").offers[0].offerToken!);
  pass(5);
  m.rejoin({ requestId: b.entry!.requestId });
  const { entry } = m.claim(m.pending("b").offers[0].offerToken!);
  m.release(entry.permitToken!);
  assert.equal(m.stats().agents.find((g) => g.agentId === "b")!.completed.wait!.longestMs, 10 * SECOND);
});

test("stats: a permit taken back is counted apart, whatever took it", () => {
  const { m, ask, pass, hold } = mk();
  hold("a", "op", 4);
  ask("a", "op");
  pass(120);
  m.tick(m.now());
  const untracked = ask("a", "op");
  m.markStarted(untracked.entry!.permitToken!);
  pass(15 * 60);
  m.tick(m.now());
  const forced = ask("a", "op");
  pass(1);
  m.adminRelease(forced.entry!.requestId);
  const tracked = ask("a", "op");
  m.startJob(tracked.entry!.permitToken!, 1);
  pass(6);
  m.autoRelease(tracked.entry!.requestId, "exited");

  const [{ completed, reclaimed }] = m.stats().operations;
  assert.deepEqual([completed.count, completed.held], [2, { medianMs: 5 * SECOND, longestMs: 6 * SECOND }]);
  assert.deepEqual([reclaimed.count, reclaimed.held], [3, { medianMs: 120 * SECOND, longestMs: 15 * 60 * SECOND }]);
});

test("stats: an unnamed request counts under its reason, also once restored", () => {
  const { m, ask, clock, hold } = mk();
  hold("a", "run/npm test/1", 3, { unnamed: true, reason: "npm test" });
  ask("a", "run/npm test/2", { unnamed: true, reason: "npm test" });
  ask("b", "named", { reason: "npm test" });
  assert.deepEqual(m.stats().operations.map((o) => o.operation), ["npm test"]);

  const restored = new Machine(clock, m.config);
  restored.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
  assert.deepEqual(restored.stats().operations, []);
  restored.release(restored.pending("a").held[0].permitToken!);
  assert.deepEqual(restored.stats().operations.map((o) => o.operation), ["npm test"]);
});

test("stats: a restart keeps how long a permit was waited for", () => {
  const { m, ask, pass, clock } = mk();
  const first = ask("a", "op");
  ask("b", "op");
  pass(9);
  m.release(first.entry!.permitToken!);
  const { entry } = m.claim(m.pending("b").offers[0].offerToken!);
  pass(1);
  const restored = new Machine(clock, m.config);
  restored.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => true);
  restored.release(entry.permitToken!);
  const [{ completed }] = restored.stats().operations;
  assert.deepEqual([completed.wait!.longestMs, completed.held!.longestMs], [9 * SECOND, 1 * SECOND]);
});

test("stats: a restart keeps when a request was made; the wait of an older daemon's permit is unknown", () => {
  const { m, ask, pass, clock } = mk();
  const held = ask("a", "held");
  ask("b", "waits");
  pass(7);
  const journal = JSON.parse(JSON.stringify(m.journalEntries())) as JournalEntry[];
  delete journal.find((j) => j.state === "held")!.requestedAt;
  const restored = new Machine(clock, m.config);
  restored.restore(journal, () => true);
  restored.release(held.entry!.permitToken!);
  const { entry } = restored.claim(restored.pending("b").offers[0].offerToken!);
  restored.release(entry.permitToken!);
  assert.deepEqual(
    restored.stats().operations.map((o) => [o.operation, o.completed.count, o.completed.wait?.longestMs, o.completed.held!.longestMs]),
    [["waits", 1, 7 * SECOND, 0], ["held", 1, undefined, 7 * SECOND]],
  );
});

test("stats: only the last permits of an operation and the last operations are kept", () => {
  const ended = new EndedPermits();
  for (let i = 0; i < PERMITS_KEPT + 1; i++) ended.add(permit({ operation: "often", heldMs: i === 0 ? 1e9 : 5 }));
  assert.deepEqual(ended.report().operations[0].completed, { count: PERMITS_KEPT, wait: { medianMs: 0, longestMs: 0 }, held: { medianMs: 5, longestMs: 5 } });

  for (let i = 0; i < OPERATIONS_KEPT - 1; i++) ended.add(permit({ operation: `op${i}` }));
  ended.add(permit({ operation: "often" }));
  ended.add(permit({ operation: "one more" }));
  const { operations } = ended.report();
  assert.equal(operations.length, OPERATIONS_KEPT);
  assert.deepEqual(operations.slice(0, 2).map((o) => o.operation), ["one more", "often"]);
  assert.equal(ended.usualHoldMs("op0"), undefined, "the one used longest ago is gone");
});

test("a queued request is told of the holder expected to end first, when that is known", () => {
  const { m, ask, pass, hold } = mk(2);
  hold("a", "long", 600);
  hold("a", "short", 60);
  const lost = ask("a", "taken back");
  pass(1);
  m.adminRelease(lost.entry!.requestId);
  ask("a", "taken back");
  assert.equal(m.holderAhead("heavy"), undefined);
  ask("a", "long");
  assert.deepEqual(m.holderAhead("heavy"), { usualHoldMs: 600 * SECOND, heldForMs: 0 });

  m.configure({ expectedVersion: 1, changes: { pools: { heavy: { capacity: 3 } } }, reason: "r", author: "t" });
  pass(20);
  ask("a", "short");
  pass(10);
  assert.deepEqual(m.holderAhead("heavy"), { usualHoldMs: 60 * SECOND, heldForMs: 10 * SECOND });
  assert.equal(m.holderAhead("other"), undefined);

  pass(51);
  assert.deepEqual(m.holderAhead("heavy"), { usualHoldMs: 600 * SECOND, heldForMs: 81 * SECOND }, "the short one is late, and may never end");
  pass(600);
  assert.deepEqual(m.holderAhead("heavy"), { usualHoldMs: 600 * SECOND, heldForMs: 681 * SECOND }, "all are late: the one that is the least so");
});

test("stats: an agent is named by its id, whatever the labels of its permits", () => {
  const { m, hold } = mk();
  hold("none", "op", 1);
  for (const agentId of ["a", "b"]) {
    hold(agentId, "op", 1, { agentLabel: "shared" });
    hold(agentId, "op", 1, { agentLabel: "load-lock run" });
    hold(agentId, "op", 1, { agentLabel: "load-lock run", labelPrefix: "box" });
  }
  const { agents } = m.stats();
  assert.deepEqual(agents.map((g) => [g.agentId, g.completed.count]), [["b", 3], ["a", 3], ["none", 1]]);
  assert.doesNotMatch(JSON.stringify(agents), /shared|load-lock run|box/);
});

// ---------------------------------------------------------------- text output

const NOW = 10_000_000;
const report = (permits: EndedPermit[]): StatsResult => {
  const ended = new EndedPermits();
  permits.forEach((p) => ended.add(p));
  return { since: NOW - 3_600_000, ...ended.report() };
};

test("stats text: aligned columns, and a list where the terminal is narrow", () => {
  const r = report([
    permit({ operation: "\u001b[31mbuild\nred", waitMs: 90_000, heldMs: 245_000 }),
    permit({ operation: "x".repeat(200), agentId: "Bee\u009b", heldMs: 2_000 }),
    permit({ operation: "lost", reclaimed: true, heldMs: 120_000 }),
  ]);
  for (const width of [200, 100, 80, 40, 20]) {
    const text = formatStats(r, NOW, width);
    assert.doesNotMatch(text, /[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
    const lines = text.split("\n");
    const named = lines.filter((l) => /build|xxx|lost|Bee/.test(l));
    assert.ok(named.length >= 4 && named.every((l) => l.length <= width), text);
  }
  const lines = formatStats(r, NOW, 100).split("\n");
  const start = lines.findIndex((l) => l.startsWith("operation"));
  const rows = lines.slice(start, start + 4);
  assert.equal(new Set(rows.map((l) => l.length)).size, 1, rows.join("\n"));
  assert.match(rows[1], /^lost +0 +- +- +- +- +1 \(2m 00s\)$/);
  assert.match(rows[2], /^x+… +1 +0ms +0ms +2s +2s +-$/);
  assert.match(rows[3], /^ \[31mbuild red +1 +1m 30s +1m 30s +4m 05s +4m 05s +-$/);
  assert.match(formatStats(r, NOW, 40), /\n {4}permits {4}1\n {4}wait {7}1m 30s, at most 1m 30s\n {4}held {7}4m 05s, at most 4m 05s\n/);
});

// ------------------------------------------------------------------- surfaces

const statsOf = async (d: Pick<DaemonHandle, "env">) => JSON.parse((await runCli(d, ["stats", "--json"])).stdout);

test("load-lock stats: reports what has ended, and starts empty after a restart, with nothing written", async (t) => {
  const d = await startDaemon(t);
  const empty = await runCli(d, ["stats"]);
  assert.equal(empty.code, 0);
  assert.match(empty.stdout, /^no permit has ended since the daemon started at \d\d:\d\d:\d\d, \w+ ago\n$/);

  const c = d.client();
  for (const agentId of ["a", "b"]) {
    const { entry } = await c.request("acquire", { agentId, opKey: "stats-op", reason: "why" });
    await c.request("release", { permitToken: entry.permitToken });
  }
  const { operations, agents } = await statsOf(d);
  assert.deepEqual([operations.length, operations[0].operation, operations[0].completed.count, agents.length], [1, "stats-op", 2, 2]);
  assert.match((await runCli(d, ["stats"])).stdout, /\nstats-op +2 /);

  c.close();
  await d.stop();
  assert.ok(existsSync(join(d.dir, "journal.json")));
  for (const file of readdirSync(d.dir, { withFileTypes: true }).filter((f) => f.isFile())) {
    assert.doesNotMatch(file.name, /stat/);
    if (file.name.endsWith(".json")) assert.doesNotMatch(readFileSync(join(d.dir, file.name), "utf8"), /stats-op/, file.name);
  }
  await d.respawn();
  assert.deepEqual((await statsOf(d)).operations, []);
});

test("load-lock stats starts no daemon, and says that none runs", async (t) => {
  const dir = tempDir("ll-stats-", t);
  const none = { env: daemonEnv(dir) };
  const { code, stdout } = await runCli(none, ["stats"]);
  assert.equal(code, 69);
  assert.match(stdout, /^load-lock: nothing to show, the stats are given by the daemon, which keeps what it learnt of the jobs: daemon not running on /);
  assert.equal((await statsOf(none)).running, false);
  assert.deepEqual(daemonsIn([dir]), []);
});

test("load-lock stats says that a daemon without them must be updated", async (t) => {
  const dir = tempDir("ll-stats-", t);
  const server = createServer((sock) => {
    sock.on("error", () => {});
    sock.on("data", (data) => {
      const { id, method } = JSON.parse(String(data));
      const answer =
        method === "hello"
          ? { ok: true, result: { protocolVersion: 1, pid: process.pid, startedAt: 1, configVersion: 1, daemonVersion: "1.7.4" } }
          : { ok: false, error: { code: "invalid", message: `unknown method "${method}"` } };
      sock.write(JSON.stringify({ id, ...answer }) + "\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(join(dir, "daemon.sock"), resolve));
  onCleanup(t, () => server.close());
  const { code, stderr } = await runCli({ env: daemonEnv(dir) }, ["stats"]);
  assert.equal(code, 65);
  assert.match(stderr, /the daemon v1\.7\.4 keeps no stats and must be updated: /);
});

test("stats leave out a permit given back before any work started under it, and count one released by its agent", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const missing = join(d.dir, "missing");
  for (const named of [[], ["--op-key", "build"]]) {
    assert.equal((await runCli(d, ["run", ...named, "--", missing, "x"])).code, 127);
    assert.equal((await runCli(d, ["run", ...named, "--cwd", missing, "--", "true"])).code, 127);
  }
  const mcp = await connectMcp(t, d);
  const mine = await c.request("acquire", { agentId: "a", opKey: "mcp", reason: "r" });
  await mcp.callTool({ name: "run_with_permit", arguments: { permit_token: mine.entry.permitToken, command: "true", cwd: missing } });
  assert.deepEqual((await c.request("status")).pools[0].holders, []);

  const given = await c.request("acquire", { agentId: "a", opKey: "given up", reason: "r" });
  await c.request("release", { permitToken: given.entry.permitToken, givenUp: true });
  assert.deepEqual((await statsOf(d)).operations, []);

  const kept = await c.request("acquire", { agentId: "a", opKey: "kept", reason: "r" });
  await c.request("release", { permitToken: kept.entry.permitToken });
  assert.deepEqual((await statsOf(d)).operations.map((o: { operation: string }) => o.operation), ["kept"]);
});

const ESTIMATE = /^(This request: may start any moment\. |Estimate for one holder, not for your whole wait: its work usually takes ~\d+m?s, and it has held its permit for \d+m?s\.$)/;

/** A holder whose operation has ended once before. */
async function startWithKnownHolder(t: Parameters<typeof startDaemon>[0]) {
  const d = await startDaemon(t);
  const c = d.client();
  const acquire = () => c.request("acquire", { agentId: "holder", opKey: "secret words", reason: "secret words" });
  await c.request("release", { permitToken: (await acquire()).entry.permitToken });
  await acquire();
  return { d, c };
}

test("a queued agent gets the median hold of the holder's operation from the CLI, MCP and OpenCode", async (t) => {
  const { d, c } = await startWithKnownHolder(t);
  const cli = await runCli(d, ["acquire", "--op-key", "k", "--reason", "r", "--agent", "cli"]);
  const answer = JSON.parse(cli.stdout);
  assert.deepEqual([cli.code, answer.state, typeof answer.ahead.usualHoldMs], [68, "queued", "number"]);
  assert.match(answer.estimate, ESTIMATE);

  const run = await runCli(d, ["run", "--op-key", "k2", "--agent", "cli", "--wait-ms", "0", "--", "true"]);
  assert.equal(run.code, 68);
  assert.match(run.stderr.trimEnd().split("\n").at(-1)!, ESTIMATE);

  const mcp = await connectMcp(t, d);
  const told = JSON.parse(((await mcp.callTool({ name: "acquire", arguments: { reason: "r", op_key: "k" } })).content as { text: string }[])[0].text);
  const opencode = await (await openCodeTools(t, d))("acquire", { reason: "r", op_key: "k" });
  for (const r of [told, opencode]) {
    assert.equal(r.state, "queued");
    assert.match(r.estimate, ESTIMATE);
    assert.deepEqual(Object.values(r.ahead).map((v) => typeof v), ["number", "number"]);
    assert.doesNotMatch(JSON.stringify(r), /secret words/);
  }

  const { queue } = await c.request("pending", { agentId: "cli" });
  await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 2 } } }, reason: "r", author: "t" });
  const [offer] = (await c.request("pending", { agentId: "cli" })).offers;
  assert.equal(offer.requestId, queue[0].requestId);
  await c.request("decline", { offerToken: offer.offerToken });
  const rejoined = JSON.parse((await runCli(d, ["rejoin", "--id", offer.requestId, "--agent", "cli"])).stdout);
  assert.deepEqual([rejoined.state, ESTIMATE.test(rejoined.estimate)], ["queued", true]);
});

test("a queued Hermes agent gets the median hold of the holder's operation", { skip: noPython }, async (t) => {
  const { d } = await startWithKnownHolder(t);
  const r = await hermesTools(d, t)("h_acquire", { agent_id: "me", op_key: "k", reason: "r" });
  assert.deepEqual([r.ok, r.state, typeof r.ahead.usual_hold_ms, typeof r.ahead.held_for_ms], [true, "queued", "number", "number"]);
  assert.match(r.estimate, ESTIMATE);
});

test("a queued agent is told nothing of an operation that never ended", async (t) => {
  const d = await startDaemon(t);
  await d.client().request("acquire", { agentId: "holder", opKey: "first", reason: "r" });
  const answer = JSON.parse((await runCli(d, ["acquire", "--op-key", "k", "--reason", "r", "--agent", "me"])).stdout);
  assert.deepEqual([answer.state, "ahead" in answer, "estimate" in answer], ["queued", false, false]);
});
