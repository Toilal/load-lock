/**
 * End-to-end tests for the `load-lock run` helper: separate CLI processes
 * (independent OS processes, as a real agent would spawn them) against a real
 * daemon; exit codes and automatic release semantics.
 */
import { type DaemonHandle, daemonEnv, delay, onCleanup, runCli, startDaemon, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("run: success and failure propagate exit codes and auto-release", async (t) => {
  const d = await startDaemon(t);
  try {
    const ok = await runCli(d, ["run", "--reason", "build", "--op-key", "ok1", "--", "sh", "-c", "echo heavy-done"]);
    assert.equal(ok.code, 0, `stdout: ${ok.stdout}\nstderr: ${ok.stderr}`);
    assert.ok(ok.stdout.includes("heavy-done"));
    const bad = await runCli(d, ["run", "--reason", "build", "--op-key", "bad1", "--", "sh", "-c", "exit 3"]);
    assert.equal(bad.code, 3, "the job's exit code propagates");
    // both permits auto-released
    const c = d.client();
    await c.connect();
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].holders.length, 0);
    assert.equal(st.pools[0].used, 0);
    c.close();
  } finally {
    await d.stop();
  }
});

test("run: exits 68 (queued) while another process holds the permit; FIFO continuation", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // a holder that keeps the permit for ~2s, in a SEPARATE process
    const holder = runCli(d, ["run", "--reason", "hold", "--op-key", "hold1", "--wait-ms", "0", "--", "sleep", "2"]);
    await (async () => {
      // wait until the holder actually holds
      for (let i = 0; i < 50; i++) {
        const st = (await c.request("status", {})) as any;
        if (st.pools[0].holders.length === 1) return;
        await delay(100);
      }
      throw new Error("holder did not acquire");
    })();
    const queued = await runCli(d, ["run", "--reason", "second", "--op-key", "q1", "--wait-ms", "0", "--", "true"]);
    assert.equal(queued.code, 68, "queued run exits 68 instead of blocking forever");
    assert.equal((await holder).code, 0);
    // after the holder finishes, capacity is free again
    const st2 = (await c.request("status", {})) as any;
    assert.equal(st2.pools[0].holders.length, 0);
  } finally {
    await d.stop();
  }
});

test("decline: CLI declines an offer and capacity passes on; heartbeat renews a lease", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // A holds; B queues; release A -> B is offered.
    const acqA = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a1", "--reason", "hold", "--json"]);
    assert.equal(acqA.code, 0);
    const aPermit = (JSON.parse(acqA.stdout) as any).entry.permitToken;
    const acqB = await runCli(d, ["acquire", "--agent", "agentB", "--op-key", "b1", "--reason", "waiter", "--json"]);
    assert.equal(acqB.code, 68);
    const bReqId = (JSON.parse(acqB.stdout) as any).entry.requestId;
    await c.request("release", { permitToken: aPermit });
    const pend = (await c.request("pending", { agentId: "agentB" })) as any;
    assert.equal(pend.offers.length, 1, "B holds an offer after A releases");
    const offer = pend.offers[0].offerToken;

    // The new CLI command declines it explicitly.
    const dec = await runCli(d, ["decline", "--offer", offer, "--json"]);
    assert.equal(dec.code, 0, `decline stdout: ${dec.stdout}\nstderr: ${dec.stderr}`);
    assert.equal((JSON.parse(dec.stdout) as any).ok, true);
    const st = (await c.request("status", {})) as any;
    assert.equal(st.pools[0].used, 0, "declined offer frees the reserved capacity");
    assert.equal(st.pools[0].paused.length, 1, "B's request is paused after declining");

    // rejoin (already covered) puts B back; instead exercise heartbeat: A
    // claims a fresh permit and marks it started (untracked lease), then the
    // CLI heartbeat command renews the lease under an explicit agent id.
    const acqC = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a2", "--reason", "untracked", "--json"]);
    assert.equal(acqC.code, 0, `reacquire stdout: ${acqC.stdout}`);
    const cPermit = (JSON.parse(acqC.stdout) as any).entry.permitToken;
    await runCli(d, ["mark-started", "--permit", cPermit, "--json"]);
    const hb = await runCli(d, ["heartbeat", "--agent", "agentA", "--json"]);
    assert.equal(hb.code, 0, `heartbeat stdout: ${hb.stdout}\nstderr: ${hb.stderr}`);
    assert.equal((JSON.parse(hb.stdout) as any).ok, true);
    const pendA = (await c.request("pending", { agentId: "agentA" })) as any;
    assert.equal(pendA.held.length, 1, "the untracked permit is still held after heartbeat");
    await c.request("release", { permitToken: cPermit });

    // B rejoins and cleans up its paused request.
    await runCli(d, ["rejoin", "--id", bReqId, "--json"]);
    const dec2 = (await c.request("pending", { agentId: "agentB" })) as any;
    const newOffer = dec2.offers[0]?.offerToken;
    assert.ok(newOffer, "B is offered again after rejoin");
    await runCli(d, ["claim", "--offer", newOffer, "--json"]);
  } finally {
    await d.stop();
  }
});

test("wait: bounded blocking offer-watcher for scriptable flows", async (t) => {
  const d: DaemonHandle = await startDaemon(t);
  const c = d.client();
  try {
    await c.connect();
    // A holds; B queues (as a separate CLI process for realism)
    const acqA = await runCli(d, ["acquire", "--agent", "agentA", "--op-key", "a1", "--reason", "hold", "--json"]);
    assert.equal(acqA.code, 0);
    const aPermit = (JSON.parse(acqA.stdout) as any).entry.permitToken;
    const acqB = await runCli(d, ["acquire", "--agent", "agentB", "--op-key", "b1", "--reason", "waiter", "--json"]);
    assert.equal(acqB.code, 68);
    const bReqId = (JSON.parse(acqB.stdout) as any).entry.requestId;

    // waiter watches for its offer in a separate process
    const waiter = runCli(d, ["wait", "--id", bReqId, "--agent", "agentB", "--timeout", "8000", "--json"]);
    await delay(300);
    await c.request("release", { permitToken: aPermit });
    const w = await waiter;
    assert.equal(w.code, 0, `waiter stdout: ${w.stdout}\nstderr: ${w.stderr}`);
    const permit = (JSON.parse(w.stdout) as any).permit_token;
    assert.ok(permit, "wait prints the claimed permit token");
    // clean up: release B
    const rel = await runCli(d, ["release", "--permit", permit, "--json"]);
    assert.equal(rel.code, 0);
  } finally {
    await d.stop();
  }
});

test("run: a command of any length runs, and the daemon stores a bounded description of it", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const files = Array.from({ length: 6 }, () => "f".repeat(100_000));
  for (const command of [["true"], ["true", ...files], ["true", ...files, "other"]]) {
    const r = await runCli(d, ["run", "--", ...command]);
    assert.equal(r.code, 0, r.stderr);
  }
  const { events } = (await c.request("events", { sinceEventId: 0 })) as any;
  const reasons = events.filter((e: any) => e.type === "granted").map((e: any) => e.entry.reason);
  assert.equal(reasons.length, 3);
  assert.equal(reasons[0], "true", "a short command is stored as it is");
  for (const long of reasons.slice(1)) {
    assert.ok(long.startsWith("true ffff") && long.length < 1_100, `${long.length} characters`);
  }
  assert.notEqual(reasons[1], reasons[2], "commands that start alike are told apart");
});

test("run: the permit comes from LOAD_LOCK_PERMIT when --permit is absent, and the job does not see it", async (t) => {
  const d = await startDaemon(t);
  const acquire = async (key: string): Promise<string> =>
    JSON.parse((await runCli(d, ["acquire", "--op-key", key, "--reason", "r"])).stdout).entry.permitToken;
  const print = ["--", "sh", "-c", 'echo "[${LOAD_LOCK_PERMIT-unset}]"'];
  const run = (permit: string, flags: string[] = []) => runCli({ env: { ...d.env, LOAD_LOCK_PERMIT: permit } }, ["run", ...flags, ...print]);

  // The pool has one slot: a run that took another permit would be queued.
  const fromEnv = await run(await acquire("env"), ["--wait-ms", "0"]);
  assert.deepEqual([fromEnv.code, fromEnv.stdout], [0, "[unset]\n"], fromEnv.stderr);
  const { pools } = JSON.parse((await runCli(d, ["status", "--json"])).stdout);
  assert.equal(pools[0].holders.length, 0, "the permit is released");

  const fromFlag = await run("prm_other", ["--permit", await acquire("flag")]);
  assert.deepEqual([fromFlag.code, fromFlag.stdout], [0, "[unset]\n"], fromFlag.stderr);

  const empty = await run("");
  assert.deepEqual([empty.code, empty.stdout], [64, ""]);
  assert.match(empty.stderr, /LOAD_LOCK_PERMIT is empty/);
});

test("run: a daemon it starts does not see LOAD_LOCK_PERMIT", { skip: process.platform !== "linux" && "reads /proc" }, async (t) => {
  const dir = tempDir("ll-run-env-", t);
  const env = daemonEnv(dir);
  await runCli({ env: { ...env, LOAD_LOCK_PERMIT: "prm_unknown" } }, ["run", "--", "true"]);
  const { pid } = JSON.parse(readFileSync(join(dir, "daemon.json"), "utf8"));
  const environ = readFileSync(`/proc/${pid}/environ`, "utf8");
  assert.ok(environ.includes(dir));
  assert.ok(!environ.includes("LOAD_LOCK_PERMIT"));
});
