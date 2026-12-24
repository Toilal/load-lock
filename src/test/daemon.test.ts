/**
 * Integration tests: a REAL daemon process over a real Unix socket, with
 * multiple independent client connections (and separate CLI processes via
 * run-helper/mcp tests). State dirs are temp dirs, never the user's.
 */
import { delay, spawnSleep, startDaemon, tempDir, terminate, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LLClient } from "../shared/client.js";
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
    assert.ok(p.offers[0].offerToken);
    await until("watcher got offered event", () => events.some((e) => e.type === "offered"));
    const offeredEv = events.find((e) => e.type === "offered")!;
    assert.ok(offeredEv.offerToken, "watch push for the owner carries the claim token");
    await until("star watcher got offered event", () => starEvents.some((e) => e.type === "offered"));
    const starEv = starEvents.find((e) => e.type === "offered")!;
    assert.ok(starEv.offerToken, 'watch push for a "*" multiplexer carries the claim token');

    const claimed = await clients[headIdx].request("claim", { offerToken: p.offers[0].offerToken });
    assert.equal((claimed as any).entry.state, "held");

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
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    await c.request("configure", {
      expectedVersion: 1,
      changes: { untrackedLeaseMs: 10_000 },
      reason: "short lease",
      author: "test",
    });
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
