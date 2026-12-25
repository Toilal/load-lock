/**
 * Integration tests for wait_for_turn (issue #11): a REAL daemon process over
 * a real Unix socket with multiple independent client connections. Exercises
 * the shared client-side bounded wait (src/shared/wait-turn.ts) that serves
 * the CLI `wait` command, the MCP wait_for_turn tool and the OpenCode plugin
 * tool: FIFO wakeup with auto-claim, structured timeout, paused/rejoin,
 * mid-wait cancellation, waits that carry on across a daemon restart, and
 * clean AbortSignal cancellation with no orphaned waiter.
 */
import { delay, onCleanup, restartDuringNextRequest, runCli, startDaemon, until, type DaemonHandle } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { LLClient } from "../shared/client.js";
import { GiveBackWindow } from "../shared/give-back.js";
import { WaitAbortedError } from "../shared/wait-start.js";
import { waitForTurn } from "../shared/wait-turn.js";
import { TOOLS } from "../tools/table.js";

const ACQ = (agentId: string, opKey: string, extra: Record<string, unknown> = {}) => ({
  agentId,
  opKey,
  reason: "integration test",
  ...extra,
});

/** Start a wait that is expected to stay pending for at least `ms`. */
function expectPending(ms: number): Promise<"pending" | "done"> {
  return delay(ms).then(() => "pending" as const);
}

test("wait_for_turn: sleeper wakes granted with an auto-claimed permit after the holder releases (FIFO preserved)", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    await cA.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });

    const a = (await cA.request("acquire", ACQ("agentA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    const cC = d.client();
    await cB.connect();
    await cC.connect();
    clients.push(cB, cC);
    const b = (await cB.request("acquire", ACQ("agentB", "opB"))) as any;
    assert.equal(b.state, "queued");
    assert.equal(b.entry.position, 1);
    const c = (await cC.request("acquire", ACQ("agentC", "opC"))) as any;
    assert.equal(c.state, "queued");
    assert.equal(c.entry.position, 2);

    // B sleeps (no request_id: default target resolution must pick the queued one).
    const waitB = waitForTurn({ client: cB, agentId: "agentB", timeoutMs: 15_000 });
    const early = await Promise.race([waitB.then(() => "done"), expectPending(400)]);
    assert.equal(early, "pending", "the wait blocks while the holder keeps the permit");

    const st = (await cA.request("status", {})) as any;
    assert.equal(st.pools[0].used, 1, "the sleeping wait holds no capacity");

    // The holder finishes; B must wake already holding a claimed permit.
    await cA.request("release", { permitToken: a.entry.permitToken });
    const rB = await waitB;
    assert.equal(rB.state, "granted");
    assert.equal(rB.autoClaimed, true, "the offer was auto-claimed inside the claim window");
    assert.ok(rB.entry?.permitToken, "granted result carries the permit token");
    assert.match(rB.nextAction, /via run_with_permit/);
    assert.doesNotMatch(rB.nextAction, /load_lock/);
    assert.ok((rB.entry as any).offerToken === undefined || !(rB.entry as any).offerToken, "claimed permit has no lingering offer token");
    assert.ok(rB.waitedMs >= 300);

    // FIFO: C is still queued behind B's claimed permit, and goes next.
    const pendC = (await cC.request("pending", { agentId: "agentC" })) as any;
    assert.equal(pendC.queue.length, 1);
    assert.equal(pendC.queue[0].position, 1);

    await cB.request("release", { permitToken: rB.entry!.permitToken });
    const rC = await waitForTurn({ client: cC, agentId: "agentC", timeoutMs: 15_000 });
    assert.equal(rC.state, "granted");
    assert.equal(rC.autoClaimed, true);
    assert.ok(rC.entry?.permitToken);
    await cC.request("release", { permitToken: rC.entry!.permitToken });
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: timeout returns still_queued with position and holders, not an error", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    await cA.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });
    const a = (await cA.request("acquire", ACQ("holderA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    await cB.connect();
    clients.push(cB);
    const b = (await cB.request("acquire", ACQ("waiterB", "opB"))) as any;
    assert.equal(b.state, "queued");
    const requestId = b.entry.requestId as string;

    const r = await waitForTurn({ client: cB, agentId: "waiterB", requestId, timeoutMs: 900 });
    assert.equal(r.state, "still_queued", "timeout is a structured result, not an error");
    assert.equal(r.requestId, requestId);
    assert.equal(r.queuePosition, 1);
    assert.equal(r.queueLength, 1);
    assert.ok(Array.isArray(r.holders) && r.holders.length >= 1, "holder info included");
    assert.equal(r.holders![0].agentId, "holderA");
    assert.ok(r.waitedMs >= 800, `waited the full bound (waitedMs=${r.waitedMs})`);
    assert.match(r.nextAction ?? "", /wait_for_turn|wait again/i);

    // The queued request is untouched by the timed-out wait.
    const pend = (await cB.request("pending", { agentId: "waiterB" })) as any;
    assert.equal(pend.queue.length, 1);
    assert.equal(pend.queue[0].position, 1);
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: paused request returns rejoin instructions, and rejoin then wait succeeds", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    const cfg = (await cA.request("get_config", {})) as any;
    await cA.request("configure", {
      expectedVersion: cfg.config.version,
      changes: { offerTimeoutMs: 1_000, maxWaitMs: 0 },
      reason: "fast offer expiry for the paused path",
      author: "test",
    });
    const a = (await cA.request("acquire", ACQ("holdA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    await cB.connect();
    clients.push(cB);
    const b = (await cB.request("acquire", ACQ("pauseB", "opB"))) as any;
    assert.equal(b.state, "queued");
    const requestId = b.entry.requestId as string;

    // Let the offer expire so the request lands in paused.
    await cA.request("release", { permitToken: a.entry.permitToken });
    await until(
      "offer expires and B lands in paused",
      async () => {
        const p = (await cB.request("pending", { agentId: "pauseB" })) as any;
        return p.paused.length === 1;
      },
      15_000,
    );

    const r = await waitForTurn({ client: cB, agentId: "pauseB", requestId, timeoutMs: 5_000 });
    assert.equal(r.state, "paused", "paused resolves immediately with a structured result");
    assert.match(r.nextAction ?? "", /rejoin/i, "rejoin instructions included");
    assert.equal((r.entry as any)?.state, "paused");

    // Rejoin, then sleep again: the freed capacity must reach B and auto-claim.
    await cB.request("rejoin", { requestId });
    const r2 = await waitForTurn({ client: cB, agentId: "pauseB", timeoutMs: 10_000 });
    assert.equal(r2.state, "granted");
    assert.equal(r2.autoClaimed, true);
    assert.ok(r2.entry?.permitToken);
    await cB.request("release", { permitToken: r2.entry!.permitToken });
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: request cancelled mid-wait resolves cancelled with re-acquire instructions", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    await cA.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });
    const a = (await cA.request("acquire", ACQ("holdA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    await cB.connect();
    clients.push(cB);
    const b = (await cB.request("acquire", ACQ("waitB", "opB"))) as any;
    assert.equal(b.state, "queued");
    const requestId = b.entry.requestId as string;

    const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 15_000 });
    const early = await Promise.race([wait.then(() => "done"), expectPending(400)]);
    assert.equal(early, "pending");

    // Someone else cancels the request while we sleep.
    await cA.request("cancel", { requestId });
    const r = await wait;
    assert.equal(r.state, "cancelled", "cancellation resolves the wait with the request's state");
    assert.match(r.nextAction ?? "", /acquire/i, "re-acquire instructions included");

    const pend = (await cB.request("pending", { agentId: "waitB" })) as any;
    assert.equal(pend.queue.length + pend.paused.length + pend.offers.length, 0, "nothing orphaned in pending");
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

/** holdA holds the only permit and waitB is queued behind it. */
async function heldAndQueued(
  t: TestContext,
): Promise<{ d: DaemonHandle; cA: LLClient; cB: LLClient; permitToken: string; requestId: string }> {
  const d = await startDaemon(t);
  const cA = d.client();
  const cB = d.client();
  t.after(() => {
    cA.close();
    cB.close();
  });
  await cA.request("configure", {
    expectedVersion: 1,
    changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
    reason: "test timings",
    author: "test",
  });
  const a = await cA.request("acquire", ACQ("holdA", "opA"));
  assert.equal(a.state, "granted");
  const b = await cB.request("acquire", ACQ("waitB", "opB"));
  assert.equal(b.state, "queued");
  return { d, cA, cB, permitToken: a.entry.permitToken, requestId: b.entry.requestId };
}

/** `client`, with `before(method)` awaited ahead of each request. */
function intercept(client: LLClient, before: (method: string) => Promise<void> | void): LLClient {
  const wrapped = Object.create(client) as LLClient;
  wrapped.request = async (method, params, opts) => {
    await before(method);
    return client.request(method, params, opts);
  };
  return wrapped;
}

/** Free the permit and return the token of the offer waitB gets. */
async function offerToB(cA: LLClient, permitToken: string): Promise<string> {
  await cA.request("release", { permitToken });
  const pending = await cA.request("pending", { agentId: "waitB" });
  assert.equal(pending.offers.length, 1);
  return pending.offers[0].offerToken;
}

test("wait_for_turn: a wait carries on across a daemon restart and is granted on the same request id", async (t) => {
  const { d, cA, cB, permitToken, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 60_000 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(400)]), "pending");

  await d.stop();
  await d.respawn();

  const pending = await cA.request("pending", { agentId: "waitB" });
  assert.deepEqual(pending.queue.map((e: any) => e.requestId), [requestId], "the daemon restored the request");
  assert.equal(await Promise.race([wait.then((r) => r.state), expectPending(1_000)]), "pending");

  await cA.request("release", { permitToken });
  const r = await wait;
  assert.equal(r.state, "granted");
  assert.equal(r.autoClaimed, true);
  assert.equal(r.requestId, requestId);
  assert.equal(r.entry?.requestId, requestId);
});

test("wait_for_turn: a cancellation after a daemon restart still ends the wait as cancelled", async (t) => {
  const { d, cA, cB, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 60_000 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(400)]), "pending");

  await d.stop();
  await d.respawn();
  await cA.request("cancel", { requestId });

  assert.equal((await wait).state, "cancelled");
});

test("wait_for_turn: a restart is noticed when the new daemon's event ids are past the cursor", async (t) => {
  const { d, cA, cB, requestId } = await heldAndQueued(t);
  let pulls = 0;
  const client = intercept(cB, async (method) => {
    if (method !== "events" || ++pulls !== 2) return;
    const { latestEventId } = await cA.request("events", {});
    await d.stop();
    await d.respawn();
    await cA.request("cancel", { requestId });
    for (let i = 0; i < latestEventId; i++) {
      const { entry } = await cA.request("acquire", ACQ("filler", `op${i}`));
      await cA.request("cancel", { requestId: entry.requestId });
    }
  });
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 10_000 });
  assert.equal(r.state, "cancelled");
});

for (const target of ["given", "default"]) {
  test(`wait_for_turn: a restart during the first request of a wait is ridden out (${target} request id)`, async (t) => {
    const { d, cB, requestId } = await heldAndQueued(t);
    await restartDuringNextRequest(d);

    const r = await waitForTurn({
      client: cB,
      agentId: "waitB",
      requestId: target === "given" ? requestId : undefined,
      timeoutMs: 0,
    });
    assert.equal(r.state, "still_queued");
    assert.equal(r.requestId, requestId);
    assert.equal(r.queuePosition, 1);
  });
}

test("wait_for_turn: a request paused when the daemon restarts is still paused, and can rejoin", async (t) => {
  const { d, cA, cB, permitToken, requestId } = await heldAndQueued(t);
  await cA.request("decline", { offerToken: await offerToB(cA, permitToken) });

  await d.stop();
  await d.respawn();

  const r = await waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 5_000 });
  assert.equal(r.state, "paused");
  assert.match(r.nextAction, /rejoin/);
  assert.equal((await cB.request("rejoin", { requestId, agentId: "waitB" })).state, "offered");
});

test("wait_for_turn: a daemon unreachable at the deadline leaves the request still_queued as last seen", async (t) => {
  const { d, cB, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 1_500 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(400)]), "pending");

  await d.stop();

  const r = await wait;
  assert.equal(r.state, "still_queued");
  assert.equal(r.queuePosition, 1);
  assert.match(r.nextAction, /call wait_for_turn again/);
});

test("wait_for_turn: an offer landing during the last sleep before the deadline is claimed", async (t) => {
  const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 1_500, pollMs: 60_000 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(500)]), "pending");

  await offerToB(cA, permitToken);

  const r = await wait;
  assert.equal(r.state, "granted");
  assert.equal(r.autoClaimed, true);
  assert.equal(r.requestId, requestId);
});

test("wait_for_turn: a request declined mid-wait is reported paused", async (t) => {
  const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 15_000, pollMs: 1_500 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(500)]), "pending");

  await cA.request("decline", { offerToken: await offerToB(cA, permitToken) });

  const r = await wait;
  assert.equal(r.state, "paused");
  assert.equal(r.entry?.state, "paused");
  assert.match(r.nextAction, /rejoin/);
});

test("wait_for_turn: a permit claimed elsewhere then reclaimed mid-wait is reported reclaimed", async (t) => {
  const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 15_000, pollMs: 1_500 });
  assert.equal(await Promise.race([wait.then(() => "done"), expectPending(500)]), "pending");

  await cA.request("claim", { offerToken: await offerToB(cA, permitToken) });
  await cA.request("admin_release", { requestId });

  const r = await wait;
  assert.equal(r.state, "reclaimed");
  assert.match(r.nextAction, /acquire again/);
});

test("wait_for_turn: the queue length is the one of the pool, other agents included", async (t) => {
  const { d, requestId } = await heldAndQueued(t);
  const cC = d.client();
  t.after(() => cC.close());
  const c = await cC.request("acquire", ACQ("waitC", "opC"));
  assert.equal(c.entry.position, 2);

  const r = await waitForTurn({ client: cC, agentId: "waitC", timeoutMs: 0 });
  assert.equal(r.state, "still_queued");
  assert.notEqual(r.requestId, requestId);
  assert.equal(r.queuePosition, 2);
  assert.equal(r.queueLength, 2);
  assert.match(r.nextAction, /position 2 of 2/);
});

test("wait_for_turn: a request cancelled just before the state is read is reported cancelled", async (t) => {
  const { cA, cB, requestId } = await heldAndQueued(t);
  const client = intercept(cB, async (method) => {
    if (method === "pending") await cA.request("cancel", { requestId });
  });
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 5_000 });
  assert.equal(r.state, "cancelled");
});

test("wait_for_turn: an abort while the state is read leaves the offer unclaimed", async (t) => {
  const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
  await offerToB(cA, permitToken);
  const abort = new AbortController();
  const client = intercept(cB, (method) => {
    if (method === "pending") abort.abort();
  });
  await assert.rejects(
    waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 5_000, signal: abort.signal }),
    WaitAbortedError,
  );
  const pending = await cA.request("pending", { agentId: "waitB" });
  assert.equal(pending.offers.length, 1);
  assert.equal(pending.held.length, 0);
});

for (const shared of [false, true]) {
  test(`wait_for_turn: a permit claimed as the wait is aborted is ${shared ? "kept by the other call told of it" : "offered again"}`, async (t) => {
    const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
    await offerToB(cA, permitToken);
    const abort = new AbortController();
    let other: Promise<any> | undefined;
    const client = Object.create(cB) as LLClient;
    client.request = async (method, params, opts) => {
      const asked = cB.request(method, params, opts);
      if (method === "claim") {
        if (shared) other = cB.request("acquire", ACQ("waitB", "opB"));
        abort.abort();
      }
      return asked;
    };
    await assert.rejects(waitForTurn({ client, agentId: "waitB", requestId, signal: abort.signal }), WaitAbortedError);
    await cB.request("hello");
    await cB.request("hello");
    const { offers, held } = await cA.request("pending", { agentId: "waitB" });
    assert.deepEqual([offers.length, held.length], shared ? [0, 1] : [1, 0]);
    assert.equal([...offers, ...held][0].requestId, requestId);
    if (shared) assert.equal((await other).entry.permitToken, held[0].permitToken);
  });
}

/** A blocked `acquire` of waitB, on a connection of its own, is granted the permit while waitB also relies on it by another call. */
async function grantedToBlocked(t: TestContext) {
  const s = await heldAndQueued(t);
  await s.cA.request("configure", { expectedVersion: 2, changes: { maxWaitMs: 10_000 }, reason: "test timings", author: "test" });
  const other = s.d.client();
  t.after(() => other.close());
  const blocked = other.request("acquire", ACQ("waitB", "opB", { waitMs: 10_000 }));
  await other.request("hello");
  const free = async (): Promise<string> => {
    await s.cA.request("release", { permitToken: s.permitToken });
    const { state, entry } = await blocked;
    assert.equal(state, "granted");
    return entry.permitToken;
  };
  return { ...s, other, free };
}

test("wait_for_turn: the permit it answers with is valid when a blocked acquire is given up just after its grant (#170)", async (t) => {
  const { cA, cB, other, requestId, free } = await grantedToBlocked(t);
  const client = Object.create(cB) as LLClient;
  let givenUp: string | undefined;
  client.request = async (method, params, opts) => {
    const result: any = await cB.request(method, params, opts);
    if (method === "pending" && result.held.length && !givenUp) {
      givenUp = result.held[0].permitToken as string;
      await other.request("release", { permitToken: givenUp, givenUp: true });
    }
    return result;
  };
  const wait = waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 15_000 });
  const first = await free();
  const r = await wait;
  assert.equal(givenUp, first, "the wait saw the permit of the other call");
  assert.deepEqual([r.state, r.autoClaimed], ["granted", true]);
  const info = await cA.request("permit_info", { permitToken: r.entry!.permitToken });
  assert.deepEqual([info.held, info.startable], [true, true]);
});

test("wait_for_turn: a permit that another call keeps is granted, by the end of the wait, and at once when work started or for a check (#170)", async (t) => {
  const { cA, cB, requestId, free } = await grantedToBlocked(t);
  const wait = (timeoutMs: number) => waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs });
  const sleeping = wait(15_000);
  const permitToken = await free();
  const granted = (r: Awaited<typeof sleeping>, withinMs: number) => {
    assert.deepEqual([r.state, r.autoClaimed, r.entry?.permitToken], ["granted", false, permitToken]);
    assert.ok(r.waitedMs < withinMs, `${r.waitedMs} ms`);
  };
  granted(await sleeping, 10_000);
  granted(await wait(0), 1_000);
  granted(await wait(500), 2_000);
  await cA.request("mark_started", { permitToken });
  granted(await wait(15_000), 1_000);
});

test("wait_for_turn: a permit that another call keeps is granted while there is time left to start its work (#170)", async (t) => {
  const { cA, cB, requestId, free } = await grantedToBlocked(t);
  await cA.request("configure", { expectedVersion: 3, changes: { startTimeoutMs: 2_000 }, reason: "test timings", author: "test" });
  const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 15_000 });
  const permitToken = await free();
  const r = await wait;
  assert.deepEqual([r.state, r.entry?.permitToken], ["granted", permitToken]);
  assert.ok(r.entry!.startDeadline! - Date.now() > 300, "with time to start the work");
  assert.equal((await cA.request("permit_info", { permitToken })).startable, true);
});

test("wait_for_turn: a permit seen before the daemon stops answering is granted at the end of the wait (#170)", async (t) => {
  const { cB, requestId, free } = await grantedToBlocked(t);
  const permitToken = await free();
  let looks = 0;
  const client = intercept(cB, (method) => {
    if (method === "pending" && ++looks > 1) throw new Error("no answer");
  });
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 600 });
  assert.ok(looks > 1, "it looked again");
  assert.deepEqual([r.state, r.entry?.permitToken], ["granted", permitToken]);
});

test("wait_for_turn: once the daemon stops answering, a permit seen is granted within its time to start only (#170)", async (t) => {
  for (const [slowMs, state] of [[0, "granted"], [2_100, "still_queued"]] as const) {
    const { cA, cB, requestId, free } = await grantedToBlocked(t);
    await cA.request("configure", { expectedVersion: 3, changes: { startTimeoutMs: 2_000 }, reason: "test timings", author: "test" });
    await free();
    let gone = false;
    const client = intercept(cB, async (method) => {
      if (gone) {
        await delay(slowMs);
        throw new Error("no answer");
      }
      gone = method === "pending";
    });
    const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: slowMs ? 4_000 : 15_000 });
    assert.equal(r.state, state);
    if (state === "granted") assert.ok(r.entry!.startDeadline! > Date.now(), "before its start deadline");
  }
});

test("wait_for_turn: a permit that another call used and released between two looks is told as such (#170)", async (t) => {
  const { cA, cB, requestId, free } = await grantedToBlocked(t);
  const permitToken = await free();
  let looks = 0;
  const client = intercept(cB, async (method) => {
    if (method !== "pending" || ++looks !== 2) return;
    await cA.request("mark_started", { permitToken });
    await cA.request("release", { permitToken });
  });
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 15_000 });
  assert.equal(r.state, "not_found");
  assert.match(r.nextAction, /^Another of your calls had the permit/);
});

test("the look again at a claimed permit takes 3 s at most, and at most half of the time left to start (#170)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const looksFor = (left?: number) => {
    const window = new GiveBackWindow();
    const from = Date.now();
    const deadline = left === undefined ? undefined : from + left;
    while (window.lookAgain(true, deadline)) t.mock.timers.setTime(Date.now() + 10);
    return Date.now() - from;
  };
  assert.deepEqual([undefined, 120_000, 6_000, 2_000, 0, -50].map(looksFor), [3_000, 3_000, 3_000, 1_000, 0, 0]);
  const window = new GiveBackWindow();
  assert.equal(window.lookAgain(true), true);
  t.mock.timers.setTime(Date.now() + 3_000);
  assert.equal(window.lookAgain(true), false);
  assert.equal(window.lookAgain(false), false);
  assert.equal(window.lookAgain(true), true, "a permit claimed anew has a window of its own");
});

test("wait_for_turn: a permit whose claim timed out is granted with a token that stays valid", async (t) => {
  const { d, cA, cB, permitToken, requestId } = await heldAndQueued(t);
  await offerToB(cA, permitToken);
  const client = Object.create(cB) as LLClient;
  client.request = async (method, params, opts) => {
    if (method !== "claim") return cB.request(method, params, opts);
    d.child.kill("SIGSTOP");
    return cB.request(method, params, { ...opts, timeoutMs: 100 }).finally(() => setTimeout(() => d.child.kill("SIGCONT"), 100));
  };
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 5_000 });
  assert.equal(r.state, "granted");
  await cB.request("hello");
  await cB.request("start_job", { permitToken: r.entry!.permitToken, pid: process.pid });
});

test("wait_for_turn: a permit claimed is offered again when the call is cancelled before its result is given", async (t) => {
  const { cA, cB, permitToken, requestId } = await heldAndQueued(t);
  await offerToB(cA, permitToken);
  const abort = new AbortController();
  let claimed = false;
  const client = intercept(cB, (method) => {
    if (claimed && method === "pending") abort.abort();
    claimed ||= method === "claim";
  });
  const host = { client, agentId: "waitB", cwd: "/", jobs: new Map(), renewed: new Set<string>(), outlivingGroups: () => [], signal: abort.signal };
  const result = (await TOOLS.find((tool) => tool.name === "wait_for_turn")!.run({}, host)) as { state: string };
  assert.equal(result.state, "aborted");
  const { offers, held } = await cA.request("pending", { agentId: "waitB" });
  assert.deepEqual([offers.map((o: any) => o.requestId), held.length], [[requestId], 0]);
});

test("wait_for_turn: a daemon that goes away and never tells the state gives still_queued", async (t) => {
  for (const timeoutMs of [0, 400]) {
    const { d, cB, requestId } = await heldAndQueued(t);
    const client = intercept(cB, async (method) => {
      if (method === "events") await d.stop();
    });
    const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs });
    assert.equal(r.state, "still_queued");
    assert.equal(r.entry, undefined);
    assert.match(r.nextAction, /did not answer/);
  }
});

test("wait_for_turn: a daemon lost during the claim leaves no dead offer in the result", async (t) => {
  const { d, cA, cB, permitToken, requestId } = await heldAndQueued(t);
  await offerToB(cA, permitToken);
  const client = intercept(cB, async (method) => {
    if (method === "claim") await d.stop();
  });
  const r = await waitForTurn({ client, agentId: "waitB", requestId, timeoutMs: 0 });
  assert.equal(r.state, "still_queued");
  assert.equal(r.entry, undefined);
});

test("wait_for_turn: caller abort leaves no orphan — the request stays healthy and FIFO", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    await cA.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });
    const a = (await cA.request("acquire", ACQ("holdA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    await cB.connect();
    clients.push(cB);
    const b = (await cB.request("acquire", ACQ("waitB", "opB"))) as any;
    assert.equal(b.state, "queued");
    const requestId = b.entry.requestId as string;

    const ac = new AbortController();
    const wait = waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 60_000, signal: ac.signal });
    const early = await Promise.race([wait.then(() => "done"), expectPending(400)]);
    assert.equal(early, "pending");

    // The harness cancels the tool call mid-sleep.
    ac.abort();
    await assert.rejects(wait, (e) => e instanceof WaitAbortedError && e.name === "AbortError");

    // Nothing orphaned: the request is still queued, capacity untouched, no claim consumed.
    const pend = (await cB.request("pending", { agentId: "waitB" })) as any;
    assert.equal(pend.queue.length, 1, "the request keeps its queue slot after the abort");
    assert.equal(pend.queue[0].position, 1);
    assert.equal(pend.offers.length, 0);
    const st = (await cA.request("status", {})) as any;
    assert.equal(st.pools[0].used, 1, "no capacity was consumed by the wait or the abort");

    // The request is still perfectly usable: release, sleep again, get the turn.
    await cA.request("release", { permitToken: a.entry.permitToken });
    const r = await waitForTurn({ client: cB, agentId: "waitB", requestId, timeoutMs: 15_000 });
    assert.equal(r.state, "granted");
    assert.equal(r.autoClaimed, true);
    assert.ok(r.entry?.permitToken);
    await cB.request("release", { permitToken: r.entry!.permitToken });
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: the maxTurnWaitMs config caps the bound (validated, persisted)", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const cA = d.client();
    await cA.connect();
    clients.push(cA);
    await cA.request("configure", {
      expectedVersion: 1,
      changes: { offerTimeoutMs: 60_000, maxWaitMs: 0 },
      reason: "test timings",
      author: "test",
    });
    const a = (await cA.request("acquire", ACQ("holdA", "opA"))) as any;
    assert.equal(a.state, "granted");
    const cB = d.client();
    await cB.connect();
    clients.push(cB);
    const b = (await cB.request("acquire", ACQ("waitB", "opB"))) as any;
    assert.equal(b.state, "queued");

    // Out-of-range values are rejected by the configure validation.
    await assert.rejects(
      cA.request("configure", {
        expectedVersion: 2,
        changes: { maxTurnWaitMs: 500 },
        reason: "below the floor",
        author: "test",
      }),
      /maxTurnWaitMs/,
    );

    const cfg = (await cA.request("get_config", {})) as any;
    assert.equal(cfg.config.maxTurnWaitMs, 600_000, "default cap is 10 minutes");
    const conf = (await cA.request("configure", {
      expectedVersion: cfg.config.version,
      changes: { maxTurnWaitMs: 1_000 },
      reason: "short cap for the test",
      author: "test",
    })) as any;
    assert.equal(conf.config.maxTurnWaitMs, 1_000, "cap persisted via CAS configure");

    // A 10-minute ask is clamped to the 1-second machine cap and reported.
    const t0 = Date.now();
    const r = await waitForTurn({ client: cB, agentId: "waitB", timeoutMs: 600_000 });
    const elapsed = Date.now() - t0;
    assert.equal(r.state, "still_queued");
    assert.equal(r.effectiveWaitMs, 1_000, "the effective (clamped) bound is reported");
    assert.ok(elapsed < 20_000, `the wait respected the clamp (took ${elapsed}ms)`);
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: nothing to watch resolves not_found immediately", async (t) => {
  const d = await startDaemon(t);
  const clients: LLClient[] = [];
  try {
    const c = d.client();
    await c.connect();
    clients.push(c);
    const t0 = Date.now();
    const r = await waitForTurn({ client: c, agentId: "nobody", timeoutMs: 30_000 });
    assert.ok(Date.now() - t0 < 5_000, "no busy-wait when there is nothing to watch");
    assert.equal(r.state, "not_found");
    assert.match(r.nextAction ?? "", /acquire/i);
  } finally {
    for (const cl of clients) cl.close();
    await d.stop();
  }
});

test("wait_for_turn: a request of the same harness process under another agent id is waited for, claimed or reported cancelled", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const harness = "proc:10:5000";
  const holder = await c.request("acquire", ACQ("holder", "h"));
  const first = await c.request("acquire", ACQ("before-clear", "w1", { harness }));
  const second = await c.request("acquire", ACQ("before-clear", "w2", { harness }));
  const wait = (requestId?: string) => waitForTurn({ client: c, agentId: "after-clear", harness, requestId, timeoutMs: 8_000 });

  const cancelled = wait(second.entry.requestId);
  await delay(500);
  await c.request("cancel", { requestId: second.entry.requestId });
  assert.equal((await cancelled).state, "cancelled");

  const granted = wait();
  await delay(300);
  await c.request("release", { permitToken: holder.entry.permitToken });
  const r = await granted;
  assert.deepEqual([r.state, r.requestId, r.autoClaimed], ["granted", first.entry.requestId, true]);
});

/** `wait` for a request without naming its agent, on each surface, with how an agent is named there. */
const WAITS: Record<string, { named: (agentId: string) => string; connect: (t: TestContext, d: DaemonHandle) => Promise<(requestId: string) => Promise<any>> }> = {
  cli: {
    named: (agentId) => `--agent '${agentId}'`,
    connect: async (_t, d) => async (requestId) => {
      const { code, stdout, stderr } = await runCli(d, ["wait", "--id", requestId, "--timeout", "0"]);
      assert.equal(code, 69, stderr);
      const result = JSON.parse(stdout);
      const prefix = result.owner_agent_id === undefined ? "request is not found — " : "";
      assert.equal(stderr, `load-lock: wait: ${prefix}${result.next_action}\n`);
      return result;
    },
  },
  mcp: {
    named: (agentId) => `agent_id "${agentId}"`,
    connect: async (t, d) => {
      const c = await connectMcp(t, d, { LOAD_LOCK_NO_SPAWN: "1" });
      return async (request_id) =>
        JSON.parse(((await c.callTool({ name: "wait_for_turn", arguments: { request_id, timeout_ms: 0 } })).content as any)[0].text);
    },
  },
  opencode: {
    named: (agentId) => `agent_id "${agentId}"`,
    connect: async (t, d) => {
      const call = await openCodeTools(t, d);
      return (request_id) => call("wait_for_turn", { request_id, timeout_ms: 0 });
    },
  },
};

for (const [surface, { named, connect }] of Object.entries(WAITS)) {
  test(`${surface}: a wait on a live request of another agent names its owner, never its tokens (#56)`, async (t) => {
    const { d, cA, permitToken, requestId } = await heldAndQueued(t);
    const wait = await connect(t, d);
    const answers = async (state: string, tokens: string[] = []) => {
      const result = await wait(requestId);
      assert.equal(result.state, "not_found");
      assert.ok(result.next_action.includes(`is ${state} `), result.next_action);
      assert.ok(result.next_action.includes(named("waitB")), result.next_action);
      assert.match(result.detail, /"waitB"/);
      assert.equal(result.owner_agent_id, "waitB");
      const text = JSON.stringify(result);
      assert.doesNotMatch(text, /acquire/i);
      for (const token of tokens) assert.ok(!text.includes(token), text);
    };

    await answers("queued");
    const offerToken = await offerToB(cA, permitToken);
    await answers("offered", [offerToken]);
    await cA.request("decline", { offerToken });
    await answers("paused");
    await cA.request("rejoin", { requestId });
    const { offers } = await cA.request("pending", { agentId: "waitB" });
    const { entry } = await cA.request("claim", { offerToken: offers[0].offerToken });
    await answers("held", [entry.permitToken]);

    await cA.request("release", { permitToken: entry.permitToken });
    const gone = await wait(requestId);
    assert.equal(gone.state, "not_found");
    assert.equal(gone.next_action, "Request not found — it ended. acquire again, then wait_for_turn.");
    assert.equal(gone.detail, "the daemon does not list this request for this agent");
  });
}

test("wait_for_turn: the owner of a request is looked up in every pool, once the caller's list lacks it (#56)", async (t) => {
  const { cA, cB, requestId } = await heldAndQueued(t);
  await cA.request("configure", { expectedVersion: 2, changes: { pools: { other: { capacity: 1, create: true } } }, reason: "r", author: "test" });
  const elsewhere = await cA.request("acquire", ACQ("it's\nme", "op", { pool: "other" }));
  const asked: string[] = [];
  const client = intercept(cB, (method) => void asked.push(method));

  await waitForTurn({ client, agentId: "waitB", requestId: elsewhere.entry.requestId, timeoutMs: 0 }).then((r) => {
    assert.deepEqual([r.state, r.ownerAgentId], ["not_found", "it's\nme"]);
    assert.ok(r.nextAction.includes(String.raw`agent_id "it's\nme"`), r.nextAction);
  });
  assert.ok(asked.indexOf("pending") < asked.indexOf("status"), asked.join());

  asked.length = 0;
  await cA.request("cancel", { requestId });
  await waitForTurn({ client, agentId: "waitB", timeoutMs: 0 });
  assert.ok(!asked.includes("status"), asked.join());
});

test("wait_for_turn: an owner that cannot be looked up is not reported as a request that ended (#56)", async (t) => {
  const { cB, requestId } = await heldAndQueued(t);
  const client = intercept(cB, (method) => {
    if (method === "status") throw new Error("lost");
  });
  const r = await waitForTurn({ client, agentId: "other", requestId, timeoutMs: 0 });
  assert.equal(r.state, "still_queued");
  assert.match(r.nextAction, /did not answer/);
});
