/**
 * Integration tests: a REAL daemon process over a real Unix socket, with
 * multiple independent client connections (and separate CLI processes via
 * run-helper/mcp tests). State dirs are temp dirs, never the user's.
 */
import { type CleanupScope, delay, onCleanup, spawnSleep, startDaemon, startShortLeaseDaemon, tempDir, terminate, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { LLClient } from "../shared/client.js";
import { MAX_LINE_BYTES } from "../shared/protocol.js";
import { isProcessAlive, processStartTime, sweepIntervalMs } from "../core/daemon.js";

const ACQ = (agentId: string, opKey: string, extra: Record<string, unknown> = {}) => ({
  agentId,
  opKey,
  reason: "integration test",
  ...extra,
});

test("concurrent burst: exactly one grant, FIFO queue, no missed wakeup", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    // tight timings for the test
    await c.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });

    const clients: LLClient[] = [];
    for (let i = 0; i < 5; i++) {
      const cl = d.client();
      await cl.connect();
      clients.push(cl);
    }
    const results = await Promise.all(
      clients.map((cl, i) => cl.request("acquire", ACQ(`agent${i}`, `op${i}`))),
    );
    const granted = results.filter((r: any) => r.state === "granted");
    const queued = results.filter((r: any) => r.state === "queued");
    assert.equal(granted.length, 1, "exactly one concurrent grant");
    assert.equal(queued.length, 4);
    assert.deepEqual(
      queued.map((r: any) => r.entry.position).sort(),
      [1, 2, 3, 4],
      "queue positions assigned exactly once",
    );

    // capacity invariant
    const st = await c.request("status", {});
    assert.ok((st as any).pools[0].used <= (st as any).pools[0].capacity);

    // release: the FIFO head must see an offer; nobody else
    const winner = granted[0] as any;
    const headIdx = results.findIndex((r: any) => r.entry?.position === 1);
    const headAgent = `agent${headIdx}`;
    assert.ok(headIdx >= 0);
    const events: Record<string, unknown>[] = [];
    const watcher = d.client();
    await watcher.connect();
    await watcher.watch(headAgent, (ev) => events.push(ev));
    // Regression (live opencode verification found this): a "*" multiplexer
    // watcher (e.g. the OpenCode plugin serving all sessions) must also
    // receive the claim token on offered events.
    const starEvents: Record<string, unknown>[] = [];
    const starWatcher = d.client();
    await starWatcher.connect();
    await starWatcher.watch("*", (ev) => starEvents.push(ev));
    await c.request("release", { permitToken: winner.entry.permitToken });

    const p = (await clients[headIdx].request("pending", { agentId: headAgent })) as any;
    assert.equal(p.offers.length, 1, "queued head receives the offer");
    for (let i = 0; i < 5; i++) {
      if (i !== headIdx) assert.deepEqual((await c.request("pending", { agentId: `agent${i}` })).offers, [], `agent${i} is offered nothing`);
    }
    assert.ok(p.offers[0].offerToken);
    await until("watcher got offered event", () => events.some((e) => e.type === "offered"));
    const offeredEv = events.find((e) => e.type === "offered")!;
    assert.ok(offeredEv.offerToken, "watch push for the owner carries the claim token");
    await until("star watcher got offered event", () => starEvents.some((e) => e.type === "offered"));
    const starEv = starEvents.find((e) => e.type === "offered")!;
    assert.ok(starEv.offerToken, 'watch push for a "*" multiplexer carries the claim token');

    const claimed = await clients[headIdx].request("claim", { offerToken: p.offers[0].offerToken });
    assert.deepEqual([(claimed as any).state, (claimed as any).entry.state], ["granted", "held"]);

    // capacity again: claim consumed the offer, no double admission
    const st2 = (await c.request("status", {})) as any;
    assert.equal(st2.pools[0].used, 1);
    assert.equal(st2.pools[0].capacity, 1);
    for (const cl of clients) cl.close();
    watcher.close();
    starWatcher.close();
    c.close();
  } finally {
    await d.stop();
  }
});

test("bounded blocking wait auto-claims when capacity frees in time", async (t) => {
  const d = await startDaemon(t);
  try {
    const a = d.client();
    const b = d.client();
    await a.connect();
    await b.connect();
    const g = (await a.request("acquire", ACQ("A", "op1"))) as any;
    assert.equal(g.state, "granted");
    const t0 = Date.now();
    const bPromise = b.request("acquire", ACQ("B", "op1", { waitMs: 8000 }));
    await delay(500);
    await a.request("release", { permitToken: g.entry.permitToken });
    const r = (await bPromise) as any;
    assert.equal(r.state, "granted", "waiter is auto-claimed on admission");
    assert.ok(r.entry.permitToken, "waiter receives the permit token");
    assert.ok(Date.now() - t0 < 5000, "woke promptly after the release");
    a.close();
    b.close();
  } finally {
    await d.stop();
  }
});

/** A holds the only permit and B's request `op` waits up to 5 s for it on `connections` clients. */
async function blockedAcquires(t: CleanupScope, connections: number) {
  const d = await startDaemon(t);
  const client = (): LLClient => {
    const c = d.client();
    onCleanup(t, () => c.close());
    return c;
  };
  const a = client();
  const { entry } = await a.request("acquire", ACQ("A", "op"));
  const blocked = [];
  for (let i = 0; i < connections; i++) {
    const c = client();
    blocked.push({ c, answer: c.request("acquire", ACQ("B", "op", { waitMs: 5_000 })) });
    await c.request("hello");
  }
  const free = () => a.request("release", { permitToken: entry.permitToken });
  const pendingB = () => a.request("pending", { agentId: "B" });
  return { d, a, holder: entry, blocked, free, pendingB };
}

test("a client that disconnects while its acquire is blocked is offered the permit, not granted it", async (t) => {
  const { a, blocked, free, pendingB } = await blockedAcquires(t, 1);
  const cut = assert.rejects(blocked[0].answer, /connection closed/);
  blocked[0].c.close();
  await cut;
  await delay(200);
  await free();
  const { offers, held } = await pendingB();
  assert.deepEqual([offers.length, held.length], [1, 0]);
  const again = await a.request("acquire", ACQ("B", "op"));
  assert.deepEqual([again.state, again.entry.requestId], ["granted", offers[0].requestId], "found again by the agent");
});

test("every acquire blocked on the same request is answered", async (t) => {
  const { blocked, free } = await blockedAcquires(t, 3);
  blocked[1].c.close();
  await assert.rejects(blocked[1].answer, /connection closed/);
  const freedAt = Date.now();
  await free();
  const [first, , third] = await Promise.all(blocked.map(({ answer }) => answer.catch(() => null)));
  assert.deepEqual([first.state, third.state], ["granted", "granted"]);
  assert.equal(first.entry.permitToken, third.entry.permitToken);
  assert.ok(Date.now() - freedAt < 3_000, "without waiting for the end of the wait");
});

test("a permit granted to two blocked acquires is kept when only the client of the first is gone", async (t) => {
  const { d, blocked, free, pendingB } = await blockedAcquires(t, 2);
  const cut = assert.rejects(blocked[0].answer, /connection closed/);
  d.child.kill("SIGSTOP");
  const freed = free();
  blocked[0].c.close();
  d.child.kill("SIGCONT");
  await Promise.all([cut, freed]);
  const { state, entry } = await blocked[1].answer;
  assert.equal(state, "granted");
  assert.deepEqual((await pendingB()).held.map((e: any) => e.permitToken), [entry.permitToken]);
});

test("a permit granted to a client already gone is offered again when an earlier call waits for the request (#169)", async (t) => {
  const { d, a, blocked, free, pendingB } = await blockedAcquires(t, 1);
  const { entry } = await a.request("acquire", ACQ("B", "op"));
  const cut = assert.rejects(blocked[0].answer, /connection closed/);
  d.child.kill("SIGSTOP");
  const freed = free();
  blocked[0].c.close();
  d.child.kill("SIGCONT");
  await Promise.all([cut, freed]);
  await until("the permit is offered again", async () => (await pendingB()).offers.length === 1, 5_000, 20);
  const [offer] = (await pendingB()).offers;
  assert.equal(offer.requestId, entry.requestId);
  const { events } = await a.request("events", { agentId: "B" });
  assert.deepEqual(events.filter((ev: any) => ev.entry?.requestId === entry.requestId).map((ev: any) => ev.type), ["queued", "offered", "claimed", "offered"]);
  assert.equal((await a.request("claim", { offerToken: offer.offerToken })).entry.state, "held");
});

test("a call given up gives its request or permit back for its owner only, and no token is shown", async (t) => {
  const { a, free, pendingB } = await blockedAcquires(t, 0);
  const { entry } = await a.request("acquire", ACQ("B", "op"));
  await a.request("acquire", ACQ("B", "op"));
  const cancel = (agentId: string) => a.request("cancel", { requestId: entry.requestId, agentId, givenUp: true });
  await assert.rejects(cancel("C"), { code: "denied" });
  await free();
  assert.equal((await cancel("B")).entry.offerToken, undefined);
  const { offers } = await pendingB();
  const claimed = await a.request("claim", { offerToken: offers[0].offerToken });
  const kept = await a.request("release", { permitToken: claimed.entry.permitToken, givenUp: true });
  assert.deepEqual([kept.releasedNow, kept.entry.state, kept.entry.offerToken], [false, "offered", undefined]);
  await assert.rejects(a.request("start_job", { permitToken: claimed.entry.permitToken, pid: process.pid }), { code: "stale_token" });
});

test("the end of a session takes back all its calls and no other (#122)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = (session?: string) => c.request("acquire", { agentId: "build", opKey: "k", reason: "test", session });
  const cancel = async (more: object) => (await c.request("cancel", { requestId, agentId: "build", ...more })).entry.state;
  const held = await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  const { requestId } = (await acquire("a")).entry;
  await acquire("a");
  await acquire("b");
  assert.equal(await cancel({ endedSession: "unknown" }), "queued");
  assert.equal(await cancel({ givenUp: true, session: "a" }), "queued");
  assert.equal(await cancel({ endedSession: "a" }), "queued", "b relies on it");
  assert.equal(await cancel({ endedSession: "a" }), "queued");
  assert.equal(await cancel({ givenUp: true, session: "a" }), "queued", "a call given up after its session is not taken back twice");
  await assert.rejects(c.request("cancel", { requestId, agentId: "other", endedSession: "b" }), { code: "denied" });
  assert.equal(await cancel({ endedSession: "b" }), "cancelled");

  const own = { requestId: held.entry.requestId, agentId: "other" };
  assert.equal((await c.request("cancel", { ...own, endedSession: "a" })).entry.state, "held", "a permit is left as it is");
});

test("a permit granted to two calls is released once both are given up, and stays held until then", async (t) => {
  const { a, blocked, free, pendingB } = await blockedAcquires(t, 2);
  await free();
  const answers = await Promise.all(blocked.map(({ answer }) => answer));
  const giveUp = (i: number) => blocked[i].c.request("release", { permitToken: answers[i].entry.permitToken, givenUp: true });
  assert.equal((await giveUp(0)).releasedNow, false);
  assert.equal((await pendingB()).held.length, 1);
  assert.equal((await giveUp(1)).releasedNow, true);
  assert.equal((await a.request("status")).pools[0].used, 0);
});

test("a call made for a session is taken back once, however often it gives its permit up (#145)", async (t) => {
  const { a, free } = await blockedAcquires(t, 0);
  await free();
  const ask = async (session: string) => (await a.request("acquire", ACQ("B", "op", { session }))).entry.permitToken;
  const permitToken = await ask("s1");
  assert.equal(await ask("s2"), permitToken);
  const giveUp = async (session: string) => (await a.request("release", { permitToken, givenUp: true, session })).releasedNow;
  assert.deepEqual([await giveUp("s1"), await giveUp("s1")], [false, false]);
  assert.equal(await giveUp("s2"), true);
});

test("a request that nobody can name again ends with the connection that made it, answered or not (#146)", async (t) => {
  const { d, a } = await blockedAcquires(t, 0);
  const ask = async (opKey: string, more: object) => {
    const c = d.client();
    onCleanup(t, () => c.close());
    const { entry } = await c.request("acquire", ACQ("B", opKey, { waitMs: 0, ...more }));
    return { c, requestId: entry.requestId };
  };
  const [unnamed, named, shared] = [await ask("generated", { unnamed: true }), await ask("named", {}), await ask("shared", { unnamed: true, session: "s" })];
  await a.request("acquire", ACQ("B", "shared", { waitMs: 0 }));
  for (const { c } of [unnamed, named, shared]) c.close();
  const queue = async () => (await a.request("pending", { agentId: "B" })).queue.map((e: any) => e.opKey);
  await until("the unnamed request is cancelled", async () => !(await queue()).includes("generated"), 5_000, 20);
  await delay(100);
  assert.deepEqual(await queue(), ["named", "shared"]);
});

test("end_wait answers the acquire it names, on its own connection only", async (t) => {
  const { a, blocked, pendingB } = await blockedAcquires(t, 1);
  let answered = false;
  void blocked[0].answer.then(() => (answered = true));
  for (let callId = 0; callId < 10; callId++) await a.request("end_wait", { callId });
  await blocked[0].c.request("end_wait", { callId: 99 });
  assert.equal(answered, false);
  await blocked[0].c.request("end_wait", { callId: 1 });
  assert.equal((await blocked[0].answer).state, "queued");
  assert.equal((await pendingB()).queue.length, 1, "the request stays in the queue");
});

test("a permit is not given back once work has started under it", async (t) => {
  const { a, holder } = await blockedAcquires(t, 0);
  await a.request("mark_started", { permitToken: holder.permitToken });
  const { releasedNow, entry } = await a.request("release", { permitToken: holder.permitToken, givenUp: true });
  assert.deepEqual([releasedNow, entry.state], [false, "held"]);
});

test("an acquire whose wait ends without capacity is still queued", async (t) => {
  const { a, holder } = await blockedAcquires(t, 0);
  const askedAt = Date.now();
  const { state, entry, counted } = await a.request("acquire", ACQ("B", "op", { waitMs: 300 }));
  assert.deepEqual([state, entry.position, counted], ["queued", 1, true]);
  assert.ok(Date.now() - askedAt >= 290, "after the wait asked for");
  await a.request("release", { permitToken: holder.permitToken });
  assert.equal((await a.request("pending", { agentId: "B" })).offers[0].requestId, entry.requestId);
});

test("an acquire is granted the permit of a process that died while it was blocked", async (t) => {
  const { a, holder, blocked } = await blockedAcquires(t, 1);
  const job = spawnSleep(60, t);
  await a.request("start_job", { permitToken: holder.permitToken, pid: job.pid });
  job.kill("SIGKILL");
  assert.equal((await blocked[0].answer).state, "granted");
});

test("an acquire whose request is cancelled while it is blocked says so", async (t) => {
  const { a, blocked, pendingB } = await blockedAcquires(t, 1);
  const refused = assert.rejects(blocked[0].answer, (e: any) => e.code === "wrong_state" && /was cancelled/.test(e.message));
  await a.request("cancel", { requestId: (await pendingB()).queue[0].requestId });
  await refused;
});

test("offer expiry pauses and hands capacity to the next waiter; rejoin works", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    await c.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 1000, maxWaitMs: 0 },
      reason: "fast expiry",
      author: "test",
    });
    const a = d.client();
    const b = d.client();
    await a.connect();
    await b.connect();
    const g = (await a.request("acquire", ACQ("A", "op1"))) as any;
    const q = (await b.request("acquire", ACQ("B", "op1"))) as any;
    assert.equal(q.state, "queued");
    await a.request("release", { permitToken: g.entry.permitToken });
    const pb = (await b.request("pending", { agentId: "B" })) as any;
    assert.equal(pb.offers.length, 1);
    // do NOT claim; let it expire
    await until("offer expired", async () => {
      const st = (await c.request("status", {})) as any;
      return st.pools[0].paused.length === 1;
    });
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].offers.length, 0, "expired offer does not keep consuming capacity");
    // claim after expiry is rejected; rejoin re-queues
    await assert.rejects(
      b.request("claim", { offerToken: pb.offers[0].offerToken }),
      (e: any) => e.code === "offer_expired",
    );
    const rj = (await b.request("rejoin", { requestId: q.entry.requestId })) as any;
    assert.equal(rj.state, "offered", "rejoined request is admitted into the free capacity");
    a.close();
    b.close();
    c.close();
  } finally {
    await d.stop();
  }
});

test("tracked process: auto-release on death; PID identity checked via start time", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    const sleeper = spawnSleep(60, t);
    if (process.platform === "linux" || process.platform === "darwin") {
      // PID-reuse defense: /proc on Linux, ps lstart on macOS (#116); on
      // Windows liveness is signal 0 (documented limitation), but the
      // auto-release below is cross-platform.
      const st0 = processStartTime(sleeper.pid!);
      assert.ok(st0, "reads the start time (/proc on Linux, ps on macOS)");
      // wrong start time => treated as a different (dead) process
      assert.equal(isProcessAlive(sleeper.pid!, "9999"), false);
      assert.equal(isProcessAlive(sleeper.pid!, st0), true);
    } else {
      assert.equal(isProcessAlive(sleeper.pid!), true);
    }

    const att = (await c.request("attach_pid", { permitToken: g.entry.permitToken, pid: sleeper.pid })) as any;
    assert.equal(att.entry.phase, "running_tracked");

    // kill the tracked process; the daemon sweep must auto-release
    sleeper.kill("SIGKILL");
    await until("auto-release after tracked process death", async () => {
      const st = (await c.request("status", {})) as any;
      return st.pools[0].holders.length === 0;
    });
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].used, 0, "capacity is freed, not leaked");
    c.close();
  } finally {
    await d.stop();
  }
});

test("subprocess survival: parent exits, child keeps the permit until it really ends", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    // parent exits immediately; a child (sleep 4) keeps the process group alive
    const parent = spawn("bash", ["-c", "sleep 4 & exit 0"], { stdio: "ignore", detached: true });
    const pgid = parent.pid!;
    await new Promise<void>((r) => parent.once("exit", () => r())); // leaves the orphan sleep in the pgid
    const att = (await c.request("start_job", { permitToken: g.entry.permitToken, pid: parent.pid, pgid })) as any;
    assert.equal(att.entry.phase, "running_tracked");

    // parent is gone but the process group still runs: permit must be retained
    await delay(1200);
    let st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].holders.length, 1, "permit retained while a subprocess of the job lives");

    // once the whole group is gone, the daemon releases
    await until("auto-release when the process group fully exits", async () => {
      st = (await c.request("status", {})) as any;
      return st.pools[0].holders.length === 0;
    }, 15_000);
    assert.equal(st.pools[0].used, 0);
    c.close();
  } finally {
    await d.stop();
  }
});

test("daemon restart: a tracked permit journaled without pidStartTime (older daemon) is still kept and swept", async (t) => {
  const d = await startDaemon(t);
  const sleeper = spawnSleep(60, t);
  try {
    const c = d.client();
    await c.connect();
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    await c.request("attach_pid", { permitToken: g.entry.permitToken, pid: sleeper.pid });
    c.close();
    await d.stop();

    // Rewrite the journal as a pre-#116 macOS daemon wrote it: no start time.
    const jpath = join(d.dir, "journal.json");
    const journal = JSON.parse(readFileSync(jpath, "utf8")) as any[];
    const held = journal.filter((e) => e.pid === sleeper.pid);
    assert.equal(held.length, 1, "the tracked permit is journaled");
    if (process.platform === "linux" || process.platform === "darwin") assert.ok(held[0].pidStartTime, "this daemon records a start time");
    for (const e of journal) delete e.pidStartTime;
    writeFileSync(jpath, JSON.stringify(journal));

    await d.respawn();
    try {
      const c2 = d.client();
      await c2.connect();
      let st = (await c2.request("status", {})) as any;
      assert.equal(st.pools[0].holders.length, 1, "live pid without a start time keeps its permit");
      sleeper.kill("SIGKILL");
      await until("auto-release once the start-time-less job dies", async () => {
        st = (await c2.request("status", {})) as any;
        return st.pools[0].holders.length === 0;
      });
      c2.close();
    } finally {
      await d.stop();
    }
  } finally {
    sleeper.kill("SIGKILL");
    await d.stop();
  }
});

test("daemon restart: journal restores a running tracked permit; token still releases", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    const permitToken = g.entry.permitToken as string;
    const sleeper = spawnSleep(60, t);
    await c.request("attach_pid", { permitToken: permitToken, pid: sleeper.pid });
    c.close();

    // ---- restart
    await d.stop();
    await d.respawn();

    const c2 = d.client();
    await c2.connect();
    const st = (await c2.request("status", {})) as any;
    assert.equal(st.pools[0].holders.length, 1, "running permit survives the restart");
    assert.equal(st.pools[0].holders[0].phase, "running_tracked");
    assert.equal(st.pools[0].holders[0].pid, sleeper.pid);

    // the SAME permit token still releases (idempotency across restart)
    const rel = (await c2.request("release", { permitToken: permitToken })) as any;
    assert.equal(rel.releasedNow, true);

    // ---- restart with a job that died while we were down
    const g2 = (await c2.request("acquire", ACQ("B", "op1"))) as any;
    const short = spawnSleep(30, t);
    await c2.request("attach_pid", { permitToken: g2.entry.permitToken, pid: short.pid });
    c2.close();
    await d.stop();
    await terminate(short, "SIGKILL");
    await d.respawn();
    const c3 = d.client();
    await c3.connect();
    const st3 = (await c3.request("status", {})) as any;
    assert.equal(st3.pools[0].holders.length, 0, "confirmed-dead job is released at restore, capacity free");
    // duplicate release of the already-released permit is a clean idempotent no-op
    const rel2 = (await c3.request("release", { permitToken: g2.entry.permitToken })) as any;
    assert.equal(rel2.releasedNow, false);
    c3.close();
  } finally {
    await d.stop();
  }
});

test("daemon restart: a paused request can be rejoined; one paused over an hour ago is gone and its op key free", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const held = await c.request("acquire", ACQ("A", "op1"));
  const { requestId } = (await c.request("acquire", ACQ("B", "op1"))).entry;
  await c.request("release", { permitToken: held.entry.permitToken });
  const [offer] = (await c.request("pending", { agentId: "B" })).offers;
  await c.request("decline", { offerToken: offer.offerToken });

  await d.stop();
  const file = join(d.dir, "journal.json");
  const [entry, ...others] = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual([entry.requestId, entry.state, others], [requestId, "paused", []]);
  const old = { ...entry, requestId: "req_old", agentId: "C", claimedAt: entry.claimedAt - 60 * 60_000 };
  writeFileSync(file, JSON.stringify([entry, old]));
  await d.respawn();

  await until("the old one is cancelled", async () => (await c.request("status")).pools[0].paused.length === 1);
  assert.equal((await c.request("rejoin", { requestId, agentId: "B" })).state, "offered");
  const afresh = await c.request("acquire", ACQ("C", "op1"));
  assert.equal(afresh.state, "queued");
  assert.notEqual(afresh.entry.requestId, "req_old");
});

test("sweep interval: LOAD_LOCK_SWEEP_MS sets it, 5 s without a usable value", async (t) => {
  assert.equal(sweepIntervalMs("250"), 250);
  for (const raw of [undefined, "", "abc", "0", "-1", "49", "1.5", "60001"]) assert.equal(sweepIntervalMs(raw), 5_000, String(raw));

  // Each sweep writes the journal, so a removed one comes back once per sweep.
  const d = await startDaemon(t);
  const journal = join(d.dir, "journal.json");
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) {
    rmSync(journal, { force: true });
    await until("the next sweep writes the journal", () => existsSync(journal), 15_000, 20);
  }
  assert.ok(Date.now() - t0 < 10_000, "four sweeps take less than two default intervals");
});

test("forgotten untracked permit: lease reclaims it (heartbeat would renew)", async (t) => {
  const d = await startShortLeaseDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const g = (await c.request("acquire", ACQ("A", "op1"))) as any;
    await c.request("mark_started", { permitToken: g.entry.permitToken });
    // no heartbeats: the lease must reclaim the permit
    await until("untracked lease reclaims the permit", async () => {
      const st = (await c.request("status", {})) as any;
      return st.pools[0].holders.length === 0;
    }, 25_000);
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].used, 0);
    c.close();
  } finally {
    await d.stop();
  }
});

test("an envelope's agentId gives any result that agent's pending (#18)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  t.after(() => c.close());
  const { entry } = await c.request("acquire", ACQ("A", "op1"));
  await c.request("acquire", ACQ("B", "op1"));

  for (const method of ["hello", "status", "get_config", "inspect"]) {
    assert.equal((await c.request(method, {})).pending, undefined, `${method} without an agent`);
    const { pending } = await c.request(method, {}, { agentId: "B" });
    assert.deepEqual(pending.queue.map((e: any) => [e.agentId, e.opKey]), [["B", "op1"]], method);
  }

  const release = async (agentId?: string) => (await c.request("release", { permitToken: entry.permitToken }, { agentId })).pending;
  assert.deepEqual((await release("B")).offers.map((e: any) => e.agentId), ["B"], "the agent asking, not the owner of the permit");
  assert.deepEqual((await release()).offers, [], "the owner, for a client that names no agent");
});

test("offers_for_cwd returns cwd-matched offers with tokens (hook support)", async (t) => {
  const d = await startDaemon(t);
  try {
    const a = d.client();
    const b = d.client();
    await a.connect();
    await b.connect();
    const cwd = tempDir("ll-cwd-", t);
    const g = (await a.request("acquire", ACQ("A", "op1", { cwd }))) as any;
    await b.request("acquire", ACQ("B", "op1", { cwd }));
    await a.request("release", { permitToken: g.entry.permitToken });
    const r = (await b.request("offers_for_cwd", { cwd })) as any;
    assert.equal(r.offers.length, 1);
    assert.ok(r.offers[0].offerToken);
    const r2 = (await b.request("offers_for_cwd", { cwd: "/nonexistent" })) as any;
    assert.equal(r2.offers.length, 0);
    a.close();
    b.close();
  } finally {
    await d.stop();
  }
});

/** A bare connection to the daemon: what it answers, and whether it was closed. */
async function rawConnection(sock: string, t: CleanupScope) {
  const conn = connect(sock);
  onCleanup(t, () => conn.destroy());
  const seen = { text: "", closed: false };
  conn.setEncoding("utf8").on("data", (s) => (seen.text += s));
  conn.on("close", () => (seen.closed = true));
  conn.on("error", () => {});
  await new Promise((resolve) => conn.once("connect", resolve));
  const answers = () => seen.text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { conn, seen, answers };
}

test("a line that is not a request object is refused and the daemon keeps running", async (t) => {
  const d = await startDaemon(t);
  const { conn, answers } = await rawConnection(d.sock, t);
  for (const line of ["null", "5", '"hello"', "[]", "{"]) conn.write(line + "\n");
  conn.write('{"id":7,"method":"hello","params":[]}\n');
  conn.write('{"id":8,"method":"hello"}\n');
  await until("every line is answered", () => answers().length === 7, 5_000, 20);
  const byId = (id: number | null) => answers().filter((a) => a.id === id);
  assert.deepEqual(byId(null).map((a) => a.error.code), Array(5).fill("invalid"));
  assert.match(byId(7)[0].error.message, /params must be an object/);
  assert.equal(byId(8)[0].result.pid, d.child.pid, "the same daemon still answers");
});

test("a character whose bytes come in two chunks is stored as sent (#50)", async (t) => {
  const d = await startDaemon(t);
  const { conn, answers } = await rawConnection(d.sock, t);
  const cwd = "/tmp/été 🔒";
  const line = (id: number, method: string, params: object) => Buffer.from(JSON.stringify({ id, method, params }) + "\n");
  const acquire = line(2, "acquire", ACQ("A", "op1", { cwd }));
  const cut = acquire.indexOf("🔒") + 2;
  // The answer to the first line tells that the daemon has read the half character sent with it.
  conn.write(Buffer.concat([line(1, "hello", {}), acquire.subarray(0, cut)]));
  await until("the first line is answered", () => answers().length === 1, 5_000, 20);
  conn.write(acquire.subarray(cut));
  await until("the second line is answered", () => answers().length === 2, 5_000, 20);

  const c = d.client();
  onCleanup(t, () => c.close());
  assert.equal((await c.request("status", {})).pools[0]!.holders[0]!.cwd, cwd);
});

test("RPC params of the wrong type are refused with the field's name, unknown ones ignored", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const bad: [string, Record<string, unknown>, RegExp][] = [
    ["acquire", { opKey: "o", reason: "r" }, /agentId is required/],
    ["acquire", ACQ("a", "o", { waitMs: "5000" }), /waitMs must be a finite number/],
    ["acquire", ACQ("a", "o", { waitMs: null }), /waitMs must be a finite number/],
    ["acquire", ACQ("a", "o", { labelPrefix: 5 }), /labelPrefix must be a string/],
    ["acquire", ACQ("a", "o", { subscribeIfBusy: "false" }), /subscribeIfBusy must be a boolean/],
    ["claim", {}, /offerToken is required/],
    ["claim", { offerToken: "o", agentId: 5 }, /agentId must be a non-empty string/],
    ["cancel", { requestId: "r", agentId: "" }, /agentId must be a non-empty string/],
    ["rejoin", { requestId: "r", agentId: null }, /agentId must be a non-empty string/],
    ["start_job", { permitToken: "p", pid: "12" }, /pid must be a positive integer/],
    ["events", { sinceEventId: "3" }, /sinceEventId must be a finite number/],
    ["events", { epoch: "3" }, /epoch must be a finite number/],
    ["events", { limit: -1 }, /limit must be a non-negative number/],
    ["wait_for_completion", { requestId: "r", timeoutMs: -1 }, /timeoutMs must be a non-negative number/],
    ["configure", { expectedVersion: "1", changes: { maxWaitMs: 0 }, reason: "r", author: "t" }, /expectedVersion must be an integer/],
    ["configure", { expectedVersion: 1, changes: { maxWaitMs: 0 }, author: "t" }, /reason is required/],
    ["configure", { expectedVersion: 1, changes: { offerTimeoutMs: "30000" }, reason: "r", author: "t" }, /offerTimeoutMs/],
    ["configure", { expectedVersion: 1, changes: { offerTimeoutMs: NaN }, reason: "r", author: "t" }, /offerTimeoutMs/],
  ];
  await assert.rejects(c.request("no_such_method", {}), { code: "unknown_method" });
  const before = await c.request("get_config", {});
  for (const [method, params, message] of bad) {
    await assert.rejects(c.request(method, params), (e: any) => e.code === "invalid" && message.test(e.message), `${method} ${message}`);
  }
  assert.deepEqual(await c.request("get_config", {}), before, "nothing changed");
  assert.equal(existsSync(join(d.dir, "config.json")), false, "nothing was saved");
  const granted = (await c.request("acquire", ACQ("a", "o", { futureField: 1 }))) as any;
  assert.equal(granted.state, "granted");
});

test("a line over 1 MiB is refused and its connection closed; the others keep working", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.connect();

  const atLimit = await rawConnection(d.sock, t);
  const request = '{"id":1,"method":"hello"}';
  atLimit.conn.write(request.padEnd(MAX_LINE_BYTES) + "\n");
  await until("a line of 1 MiB is answered", () => atLimit.answers().length === 1, 5_000, 20);
  assert.equal(atLimit.answers()[0].ok, true);

  for (const [what, sent] of [
    ["never terminated", "x".repeat(MAX_LINE_BYTES + 1)],
    ["terminated", request.padEnd(MAX_LINE_BYTES + 1) + "\n"],
    ["counted in bytes", "é".repeat(MAX_LINE_BYTES / 2 + 1)],
    ["far beyond the limit", "x".repeat(8 * MAX_LINE_BYTES)],
  ]) {
    const { conn, seen, answers } = await rawConnection(d.sock, t);
    conn.write(sent);
    await until(`the connection is closed (${what})`, () => seen.closed, 5_000, 20);
    assert.equal(answers().length, 1, what);
    assert.equal(answers()[0].error.code, "invalid", what);
    assert.match(answers()[0].error.message, /line longer than 1048576 bytes/);
  }
  assert.equal(((await c.request("hello", {})) as any).pid, d.child.pid, "another connection still works");

  const waiting = c.request("wait_for_completion", { requestId: "none" });
  await assert.rejects(
    c.request("acquire", ACQ("a", "o", { reason: "x".repeat(MAX_LINE_BYTES) })),
    (e: any) => e.code === "invalid" && /acquire: the request is longer than/.test(e.message),
    "the shared client refuses it before sending it",
  );
  assert.equal(((await waiting) as any).state, "job_unknown", "its other requests are answered");
});

/** Emit events until the newest has at least the id `latest`. */
async function emitEvents(c: LLClient, latest: number): Promise<void> {
  for (let i = 0; ; i++) {
    const head = await c.request("events", { sinceEventId: Number.MAX_SAFE_INTEGER });
    if (head.latestEventId >= latest) return;
    const { entry } = await c.request("acquire", ACQ("filler", `op${i}`));
    await c.request("release", { permitToken: entry.permitToken });
  }
}

test("events: a consumer resuming from its cursor after a restart gets every new event once", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  t.after(() => c.close());
  await emitEvents(c, 5);
  const before = await c.request("events", { sinceEventId: 0 });
  assert.equal(before.epoch, (await c.request("hello")).epoch);

  await d.stop();
  await d.respawn();
  await emitEvents(c, before.latestEventId + 5);

  const cursor = { sinceEventId: before.latestEventId, epoch: before.epoch };
  const after = await c.request("events", cursor);
  assert.deepEqual(after.events.map((e: any) => e.id), Array.from({ length: after.latestEventId }, (_, i) => i + 1));
  assert.notEqual(after.epoch, before.epoch);
  const next = await c.request("events", { sinceEventId: after.latestEventId, epoch: after.epoch });
  assert.deepEqual(next.events, []);
});

test("events: the token of an offer goes to its owner, not to another agent nor to a pull of everything", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const other = await rawConnection(d.sock, t);
  other.conn.write('{"id":1,"method":"watch","params":{"agentId":"C"}}\n');
  await until("the other agent watches", () => other.answers().some((a) => a.id === 1), 5_000, 20);
  const { entry } = await c.request("acquire", ACQ("A", "op"));
  await c.request("acquire", ACQ("B", "op"));
  await c.request("release", { permitToken: entry.permitToken });
  const { offerToken } = (await c.request("pending", { agentId: "B" })).offers[0];

  const offered = async (params: Record<string, unknown>) => (await c.request("events", params)).events.filter((e: any) => e.type === "offered");
  assert.deepEqual((await offered({ agentId: "B" })).map((e: any) => e.offerToken), [offerToken]);
  assert.deepEqual((await offered({})).map((e: any) => [e.targetAgent, e.offerToken]), [["B", undefined]]);
  assert.deepEqual(await offered({ agentId: "C" }), []);

  await c.request("configure", { expectedVersion: 1, changes: { maxWaitMs: 0 }, reason: "an event for everyone", author: "test" });
  const pushed = () => other.answers().filter((a) => a.event).map((a) => a.type);
  await until("the other agent gets what is for everyone", () => pushed().includes("config_changed"), 5_000, 20);
  assert.deepEqual(pushed(), ["watch_started", "config_changed"]);
});

test("admin_list tells what each permit is held for and whether its process runs", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  assert.deepEqual((await c.request("admin_list")).holders, []);
  const { entry } = await c.request("acquire", ACQ("A", "op"));
  const holder = async () => {
    const { holders, latestEventId } = await c.request("admin_list");
    assert.deepEqual([holders.length, holders[0].entry.requestId, holders[0].entry.permitToken], [1, entry.requestId, undefined]);
    assert.equal(latestEventId, (await c.request("status")).events.latestEventId);
    return holders[0];
  };
  assert.match((await holder()).diagnostics.note, /execution must start within/);
  const job = spawnSleep(60, t);
  await c.request("start_job", { permitToken: entry.permitToken, pid: job.pid });
  const { diagnostics } = await holder();
  assert.deepEqual([diagnostics.tracked, diagnostics.processAlive, diagnostics.longHold], [true, true, false]);
  assert.ok(diagnostics.note.includes(`pid ${job.pid}`), diagnostics.note);
});

test("events: the limit is honoured and the skipped events are reported", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  t.after(() => c.close());
  await emitEvents(c, 5);
  const all = await c.request("events", { sinceEventId: 0 });
  assert.equal(all.truncated, undefined);
  const r = await c.request("events", { sinceEventId: 0, limit: 2 });
  assert.deepEqual(r.events, all.events.slice(-2));
  assert.equal(r.truncated, true);
});

test("watch: the confirmation carries the epoch", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  t.after(() => c.close());
  const pushed: Record<string, unknown>[] = [];
  await c.watch("*", (ev) => pushed.push(ev));
  assert.equal(pushed[0].type, "watch_started");
  assert.equal(typeof pushed[0].epoch, "number");
  assert.equal(pushed[0].epoch, (await c.request("hello")).epoch);
});

test("a release tells how the work ended in its event, cleaned and bounded (#36)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const releasedAfter = async (how: object) => {
    const { entry } = await c.request("acquire", ACQ("A", "op"));
    await c.request("release", { permitToken: entry.permitToken, ...how });
    const again = await c.request("release", { permitToken: entry.permitToken, outcome: "late" });
    assert.equal(again.releasedNow, false);
    const { events } = await c.request("events", { agentId: "A" });
    const released = events.filter((e: any) => e.type === "released" && e.entry.requestId === entry.requestId);
    assert.equal(released.length, 1);
    return [released[0].outcome, released[0].detail];
  };
  assert.deepEqual(await releasedAfter({ outcome: "success", reason: "tests passed" }), ["success", "tests passed"]);
  for (const nothing of [{}, { outcome: "", reason: "" }, { outcome: " ", reason: "\u0000\n" }]) {
    assert.deepEqual(await releasedAfter(nothing), [undefined, undefined]);
  }
  assert.deepEqual(await releasedAfter({ outcome: "a\u001b[2J" + "x".repeat(200), reason: "l1\nl2" + "y".repeat(600) }), [
    "a [2J" + "x".repeat(95),
    "l1 l2" + "y".repeat(495),
  ]);
  await assert.rejects(c.request("release", { permitToken: "prm", reason: 1 }), { code: "invalid" });
});

test("a pid sent to acquire, as older adapters may, changes nothing (#36)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const { state, entry } = await c.request("acquire", ACQ("A", "op", { pid: process.pid, pidStartTime: "1" }));
  assert.deepEqual([state, entry.phase, entry.pid], ["granted", "claimed", undefined]);
});

const taskset = process.platform === "linux" && availableParallelism() > 1 && spawnSync("taskset", ["-V"]).status === 0;
test("inspect: a daemon left one CPU of several tells how busy it is", { skip: !taskset && "needs taskset and several CPUs" }, async (t) => {
  const d = await startDaemon(t);
  const cpu = /^Cpus_allowed_list:\s*(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))![1];
  assert.equal(spawnSync("taskset", ["-p", "-c", cpu, String(d.child.pid)]).status, 0);
  const c = d.client();
  await c.connect();
  assert.equal((await c.request("inspect")).cpu.effectiveCores, 1);
  await until("the use of the CPU is measured", async () => /usable CPUs \d+% busy/.test((await c.request("inspect")).pressure.note));
});
