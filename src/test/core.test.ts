/**
 * Unit tests for the pure state machine (no I/O, injectable clock).
 * Compile + run: npm test  (node --test dist/test/)
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Machine, defaultConfig } from "../core/state.js";
import { type ConfigChange, ProtocolError } from "../shared/protocol.js";

function mk(config = defaultConfig()) {
  let t = 1_000_000; // fixed base for deterministic math
  const clock = () => t;
  return {
    m: new Machine(clock, { ...config }),
    advance: (ms: number) => {
      t += ms;
    },
    now: () => t,
  };
}

const A = "agentA", B = "agentB", C = "agentC";

/** Current state of a request (snapshots returned by acquire() are frozen). */
const stateOf = (m: Machine, id: string) => m.entryById(id).state;
/** Current offer token of an agent's offered request. */
const offerOf = (m: Machine, agentId: string) => {
  const o = m.pending(agentId).offers[0];
  assert.ok(o, `${agentId} should have an outstanding offer`);
  return o.offerToken!;
};

function grant(m: Machine, agent = A, op = "op1", extra: Record<string, unknown> = {}) {
  const r = m.acquire({ agentId: agent, opKey: op, reason: "test", pool: "heavy", ...extra });
  assert.equal(r.state, "granted", `expected grant for ${agent}`);
  return r.entry!;
}

test("immediate grant then FIFO queueing with positions", () => {
  const { m } = mk();
  const a = grant(m);
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c" });
  assert.equal(b.state, "queued");
  assert.equal(c.state, "queued");
  assert.equal(b.entry!.position, 1);
  assert.equal(c.entry!.position, 2);
  assert.equal(m.used("heavy"), 1);
  // owner sees the permit token; the public snapshot never does
  assert.ok(a.permitToken!.startsWith("prm_"));
  const st = m.status();
  assert.equal(st.pools[0].holders[0].state, "held");
  assert.equal((st.pools[0].holders[0] as any).permitToken, undefined);
  assert.equal(a.requestId, st.pools[0].holders[0].requestId);
});

test("idempotent acquire returns the same live request (tokens included)", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  const again = m.acquire({ agentId: A, opKey: "op1", reason: "again" });
  assert.equal(again.state, "granted");
  assert.equal(again.entry!.requestId, a.requestId);
  assert.equal(again.entry!.permitToken, a.permitToken);
  // distinct op keys are distinct requests
  const other = m.acquire({ agentId: A, opKey: "op2", reason: "other" });
  assert.equal(other.state, "queued");
});

test("subscribeIfBusy: false is denied on a busy pool, granted on a free one", () => {
  const { m } = mk();
  const ask = (agentId: string) => m.acquire({ agentId, opKey: "op", reason: "test", subscribeIfBusy: false });
  assert.equal(ask(A).state, "granted");
  assert.deepEqual(ask(B), { state: "denied", entry: null });
  const { offers, queue, paused, held } = m.pending(B);
  assert.deepEqual([offers, queue, paused, held], [[], [], [], []], "nothing is left of a denied request");
});

test("strict FIFO offers on release; claim converts offer to permit", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c" });
  const bId = b.entry!.requestId, cId = c.entry!.requestId;
  m.release(a.permitToken!);
  // B (head of queue) is offered, C stays queued
  assert.equal(stateOf(m, bId), "offered");
  assert.equal(stateOf(m, cId), "queued");
  // outstanding offers consume capacity
  assert.equal(m.used("heavy"), 1);
  const bTok = offerOf(m, B);
  assert.ok(bTok.startsWith("off_"));
  const claimed = m.claim(bTok);
  assert.equal(claimed.entry.state, "held");
  assert.ok(claimed.entry.permitToken!.startsWith("prm_"));
  // duplicate claim of a consumed offer token is rejected
  assert.throws(() => m.claim(bTok), (e: unknown) => e instanceof ProtocolError && e.code === "stale_token");
});

test("offer expiry pauses the request and passes capacity to the next waiter", () => {
  const { m, advance } = mk();
  const a = grant(m, A, "op1");
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c" });
  const bId = b.entry!.requestId, cId = c.entry!.requestId;
  m.release(a.permitToken!);
  assert.equal(stateOf(m, bId), "offered");
  const bTok = offerOf(m, B);
  advance(30_001);
  m.tick(m.now());
  assert.equal(stateOf(m, bId), "paused");
  assert.equal(stateOf(m, cId), "offered"); // capacity passed on
  // claiming the expired offer is deterministically rejected
  assert.throws(() => m.claim(bTok), (e: unknown) => e instanceof ProtocolError && e.code === "offer_expired");
  assert.equal(stateOf(m, bId), "paused"); // never auto-recycled
  // claim C's fresh offer, release -> free capacity
  m.release(m.claim(offerOf(m, C)).entry.permitToken!);
  // rejoin goes to the tail of the FIFO (here: it's the only waiter)
  const rejoined = m.rejoin({ requestId: bId });
  assert.equal(rejoined.state, "offered");
  assert.ok(rejoined.offerToken);
});

/** B's request, paused by a decline. */
function paused() {
  const machine = mk();
  const a = grant(machine.m);
  const { requestId } = machine.m.acquire({ agentId: B, opKey: "op1", reason: "b" }).entry!;
  machine.m.release(a.permitToken!);
  machine.m.decline(offerOf(machine.m, B));
  return { ...machine, requestId };
}

test("a request paused for an hour is cancelled, saying why, and its op key can be acquired afresh", () => {
  const { m, advance, requestId } = paused();
  advance(60 * 60_000 - 1);
  m.tick(m.now());
  assert.equal(m.acquire({ agentId: B, opKey: "op1", reason: "b" }).state, "paused");

  advance(1);
  m.tick(m.now());
  assert.deepEqual(m.status().pools[0].paused, []);
  const event = m.lastEventForRequest(requestId, 0)!;
  assert.deepEqual([event.type, event.detail], ["cancelled", "paused for 60 min without rejoining"]);
  const again = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  assert.equal(again.state, "granted");
  assert.notEqual(again.entry!.requestId, requestId);

  assert.throws(() => m.rejoin({ requestId }), { code: "wrong_state" });
  advance(60 * 60_000 + 1);
  m.tick(m.now());
  assert.throws(() => m.rejoin({ requestId }), { code: "not_found" });
});

test("journal: a paused request stays paused across restarts, takes no capacity, and expires an hour after its pause", () => {
  const { m, advance, now, requestId } = paused();
  advance(40 * 60_000);
  const later = mk();
  later.advance(now() - later.now());
  later.m.restore(m.journalEntries(), () => null);
  assert.equal(stateOf(later.m, requestId), "paused");
  assert.equal(later.m.used("heavy"), 0);
  assert.equal(later.m.acquire({ agentId: B, opKey: "op1", reason: "b" }).entry!.requestId, requestId);

  const rejoining = mk().m;
  rejoining.restore(later.m.journalEntries(), () => null);
  assert.equal(rejoining.rejoin({ requestId, agentId: B }).state, "offered");

  later.advance(20 * 60_000);
  later.m.tick(later.m.now());
  assert.equal(stateOf(later.m, requestId), "cancelled");
});

test("explicit decline frees the reserved capacity", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const bId = b.entry!.requestId;
  m.release(a.permitToken!);
  m.decline(offerOf(m, B));
  assert.equal(stateOf(m, bId), "paused");
  const again = m.acquire({ agentId: A, opKey: "op2", reason: "again" });
  assert.equal(again.state, "granted");
});

test("start deadline reclaims a claimed-but-never-started permit", () => {
  const { m, advance } = mk();
  const a = grant(m, A, "op1");
  advance(120_001);
  m.tick(m.now());
  assert.equal(stateOf(m, a.requestId), "released");
  // capacity freed: a fresh request grants directly
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  assert.equal(b.state, "granted");
  // late explicit release of the reclaimed permit is idempotent, not an error
  m.release(a.permitToken!);
});

test("start_job is atomic against reclamation (race: tick first)", () => {
  const { m, advance } = mk();
  const a = grant(m, A, "op1");
  advance(120_001);
  m.tick(m.now()); // reclaims the never-started permit
  assert.throws(
    () => m.startJob(a.permitToken!, 12345, 12345),
    { code: "stale_token" },
  );
});

test("start_job transitions to tracked; mark_started to untracked lease", () => {
  const cfg = defaultConfig();
  cfg.pools = { heavy: { capacity: 2 } };
  const { m, advance } = mk(cfg);
  const a = grant(m, A, "op1");
  m.startJob(a.permitToken!, 4242, 4242, "100");
  assert.equal(m.entryById(a.requestId).phase, "running_tracked");
  // tracked permits have no automatic deadline at all
  advance(10 * 60_000);
  m.tick(m.now());
  assert.equal(stateOf(m, a.requestId), "held", "running tracked job is never revoked on duration");

  const b = grant(m, B, "op1");
  m.markStarted(b.permitToken!);
  assert.equal(m.entryById(b.requestId).phase, "running_untracked");
  advance(14 * 60_000);
  m.heartbeat(B); // adapter heartbeat renews the lease
  advance(14 * 60_000);
  m.tick(m.now());
  assert.equal(stateOf(m, b.requestId), "held", "heartbeat renews the untracked lease");
  advance(16 * 60_000);
  m.tick(m.now());
  assert.equal(stateOf(m, b.requestId), "released", "lease expires without heartbeats");
});

test("a permit keeps how it ended, and a late release returns it", () => {
  const cfg = defaultConfig();
  cfg.pools = { heavy: { capacity: 5 } };
  const { m, advance } = mk(cfg);
  const ops = ["released", "job_ended", "admin", "start_deadline", "lease_expired"] as const;
  const [released, job, forced, , untracked] = ops.map((op) => grant(m, A, op));
  const tokens = ops.map((op) => m.acquire({ agentId: A, opKey: op, reason: "test" }).entry!.permitToken!);
  assert.equal(m.release(released.permitToken!).entry.endCause, "released");
  m.startJob(job.permitToken!, 4242, 4242);
  m.autoRelease(job.requestId, "gone");
  m.adminRelease(forced.requestId);
  m.markStarted(untracked.permitToken!);
  advance(defaultConfig().untrackedLeaseMs);
  m.tick(m.now());
  for (const [i, op] of ops.entries()) {
    const late = m.release(tokens[i]);
    assert.deepEqual([late.releasedNow, late.entry.endCause], [false, op]);
  }
  assert.equal(m.eventsSince(0).findLast((e) => e.type === "reclaimed")?.entry?.endCause, "lease_expired");
  advance(2 * 60 * 60_000);
  m.tick(m.now());
  assert.throws(() => m.release(tokens[3]), /unknown permit token.*taken back.*may have overlapped/);
});

test("release is idempotent; cancel paths behave", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  // cancel a queued request
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  assert.equal(b.state, "queued");
  const c = m.cancel({ requestId: b.entry!.requestId });
  assert.equal(c.entry.state, "cancelled");
  // cancelling a held permit without admin fails
  assert.throws(() => m.cancel({ requestId: a.requestId }), { code: "wrong_state" });
  // release: idempotent
  const r1 = m.release(a.permitToken!);
  assert.equal(r1.releasedNow, true);
  const r2 = m.release(a.permitToken!);
  assert.equal(r2.releasedNow, false);
  assert.equal(r2.entry.state, "released");
  // admin force-release works and frees capacity
  const d = grant(m, C, "op1");
  m.adminRelease(d.requestId);
  assert.equal(stateOf(m, d.requestId), "released");
});

test("claim, cancel and rejoin are refused to an agent that names itself and is not the owner", () => {
  const { m } = mk();
  const denied = (e: unknown) => e instanceof ProtocolError && e.code === "denied";
  const a = grant(m, A);
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" }).entry!;
  assert.throws(() => m.cancel({ requestId: a.requestId, agentId: B }), denied);
  assert.throws(() => m.cancel({ requestId: b.requestId, agentId: A, admin: false }), denied);
  assert.equal(stateOf(m, b.requestId), "queued");

  m.release(a.permitToken!);
  const offer = offerOf(m, B);
  assert.throws(() => m.claim(offer, { agentId: A }), denied);
  assert.equal(offerOf(m, B), offer, "the offer stays its owner's");
  const held = m.claim(offer, { agentId: B }).entry;
  assert.equal(held.state, "held");
  m.release(held.permitToken!);

  const blocker = grant(m, A, "op2");
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c" }).entry!;
  m.release(blocker.permitToken!);
  m.decline(offerOf(m, C));
  assert.throws(() => m.rejoin({ requestId: c.requestId, agentId: A }), denied);
  assert.equal(stateOf(m, c.requestId), "paused");
  assert.equal(m.rejoin({ requestId: c.requestId, agentId: C }).state, "offered");
});

test("requests acquired from one harness process belong to the session it runs, whatever their agent id", () => {
  const { m, advance } = mk();
  const harness = "proc:10:5000";
  const denied = (e: unknown) => e instanceof ProtocolError && e.code === "denied";
  const a = grant(m, A);
  const b = m.acquire({ agentId: B, harness, opKey: "op1", reason: "b" }).entry!;
  const c = m.acquire({ agentId: harness, opKey: "op1", reason: "from a copy that sends no harness" }).entry!;
  assert.deepEqual(m.pending(C, harness).queue.map((e) => e.requestId), [b.requestId, c.requestId]);
  assert.deepEqual(m.pending(C).queue, []);
  assert.deepEqual(m.pending(C, "proc:10:6000").queue, [], "the pid was reused");

  const restarted = mk().m;
  restarted.restore(m.journalEntries(), () => null);
  assert.deepEqual(restarted.pending(C, harness).queue.map((e) => e.requestId), [b.requestId, c.requestId], "kept across a restart");

  m.release(a.permitToken!);
  assert.throws(() => m.claim(offerOf(m, B), { agentId: C, harness: "proc:11:5000" }), denied);
  m.decline(offerOf(m, B));
  assert.equal(m.rejoin({ requestId: b.requestId, agentId: C, harness }).state, "queued");
  assert.equal(m.cancel({ requestId: b.requestId, agentId: C, harness }).entry.state, "cancelled");
  const held = m.claim(offerOf(m, harness), { agentId: C, harness }).entry;
  m.markStarted(held.permitToken!);
  const { leaseDeadline } = m.pending(harness).held[0];
  advance(60_000);
  m.heartbeat(C);
  assert.equal(m.pending(harness).held[0].leaseDeadline, leaseDeadline);
  m.heartbeat(C, harness);
  assert.equal(m.pending(harness).held[0].leaseDeadline, leaseDeadline! + 60_000, "kept alive by the session that claimed it");
});

test("claim, cancel and rejoin without an agent id are not checked: copies up to 1.7.4 send none", () => {
  const { m } = mk();
  const a = grant(m, A);
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" }).entry!;
  m.release(a.permitToken!);
  m.decline(offerOf(m, B));
  assert.equal(m.rejoin({ requestId: b.requestId }).state, "offered");
  assert.equal(m.claim(offerOf(m, B)).entry.state, "held");
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c" }).entry!;
  assert.equal(m.cancel({ requestId: c.requestId }).entry.state, "cancelled");
});

test("cancel with admin acts on any agent's request, and force-releases a held permit", () => {
  const { m } = mk();
  const a = grant(m, A);
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" }).entry!;
  assert.equal(m.cancel({ requestId: b.requestId, agentId: C, admin: true }).entry.state, "cancelled");
  assert.equal(m.cancel({ requestId: a.requestId, agentId: C, admin: true }).entry.state, "released");
  assert.equal(m.lastEventForRequest(a.requestId, 0)?.type, "reclaimed");
});

test("weighted requests: the FIFO head blocks lighter requests behind it", () => {
  const cfg = defaultConfig();
  cfg.pools = { heavy: { capacity: 3 } };
  const { m } = mk(cfg);
  const a = grant(m, A, "op1", { weight: 2 });
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b", weight: 2 });
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c", weight: 2 });
  const bId = b.entry!.requestId, cId = c.entry!.requestId;
  assert.equal(b.state, "queued");
  assert.equal(c.state, "queued"); // weight-2 head cannot be bypassed
  m.release(a.permitToken!);
  assert.equal(stateOf(m, bId), "offered", "the heavy head is admitted first");
  assert.equal(stateOf(m, cId), "queued", "the next heavy request still does not fit");
  assert.equal(m.used("heavy"), 2);
});

/** A machine whose pools have these capacities. */
function withPools(capacities: Record<string, number>) {
  const pools = Object.fromEntries(Object.entries(capacities).map(([name, capacity]) => [name, { capacity }]));
  return mk({ ...defaultConfig(), pools });
}

const ask = (m: Machine, agentId: string, extra: Record<string, unknown> = {}) => m.acquire({ agentId, opKey: "op", reason: "test", ...extra });
const configure = (m: Machine, changes: ConfigChange) => m.configure({ expectedVersion: m.config.version, changes, reason: "r", author: "t" });
const queueOf = (m: Machine) => m.status("heavy").pools[0].queue.map((e) => e.agentId);

/** The machine a daemon started now would restore from the journal of this one. */
function restarted({ m, now }: ReturnType<typeof mk>) {
  const next = mk(m.config);
  next.advance(now() - next.now());
  next.m.restore(JSON.parse(JSON.stringify(m.journalEntries())), () => null);
  return next;
}

test("a weight above the pool's capacity is refused, even when nothing is queued", () => {
  const { m } = withPools({ heavy: 2 });
  assert.throws(() => ask(m, A, { weight: 3 }), { code: "invalid", message: 'weight 3 can never be admitted: pool "heavy" has a capacity of 2; ask for a weight of 2 at most' });
  assert.equal(ask(m, A, { weight: 2 }).state, "granted");
});

test("a pool of capacity 0 queues requests of weight 1 and refuses heavier ones", () => {
  const { m } = withPools({ heavy: 0 });
  assert.equal(ask(m, A).state, "queued");
  assert.throws(() => ask(m, B, { weight: 2 }), { code: "invalid", message: /has a capacity of 0; ask for a weight of 1 at most/ });
  configure(m, { pools: { heavy: { capacity: 1 } } });
  assert.equal(m.pending(A).offers.length, 1);
});

test("a paused request rejoins only while the capacity can admit it (#40)", () => {
  const { m } = withPools({ heavy: 4 });
  const holder = grant(m, A, "hold", { weight: 4 });
  const { requestId } = ask(m, B, { weight: 3 }).entry!;
  m.release(holder.permitToken!);
  m.decline(offerOf(m, B));

  configure(m, { pools: { heavy: { capacity: 2 } } });
  assert.throws(() => m.rejoin({ requestId, agentId: B }), { code: "invalid", message: /has a capacity of 2; raise the capacity, or cancel this request and acquire again with a weight of 2 at most/ });
  assert.equal(m.pending(B).paused[0].requestId, requestId, "it stays paused");
  assert.equal(ask(m, C, { weight: 1 }).state, "granted", "the pool goes on");

  configure(m, { pools: { heavy: { capacity: 4 } } });
  assert.equal(m.rejoin({ requestId, agentId: B }).state, "offered");
});

test("a request of weight 1 rejoins a paused pool, of capacity 0 (#40)", () => {
  const { m } = withPools({ heavy: 1 });
  const holder = grant(m, A, "hold");
  const { requestId } = ask(m, B).entry!;
  m.release(holder.permitToken!);
  m.decline(offerOf(m, B));
  configure(m, { pools: { heavy: { capacity: 0 } } });
  assert.equal(m.rejoin({ requestId, agentId: B }).state, "queued");
});

test("a queued request that a capacity decrease makes too heavy stays queued, and its agent finds it again", () => {
  const { m } = withPools({ heavy: 3 });
  const held = grant(m, A);
  const { requestId } = ask(m, B, { weight: 3 }).entry!;
  configure(m, { pools: { heavy: { capacity: 2 } } });
  m.release(held.permitToken!);
  assert.deepEqual(m.status().pools[0].queue.map((e) => [e.requestId, e.weight]), [[requestId, 3]]);
  assert.equal(ask(m, B, { weight: 3 }).entry!.requestId, requestId);
});

test("a request that fits queues behind a head that does not", () => {
  const { m } = withPools({ heavy: 3 });
  ask(m, A, { weight: 2 });
  assert.equal(ask(m, B, { weight: 2 }).state, "queued");
  assert.equal(ask(m, "D", { subscribeIfBusy: false }).state, "denied");
  assert.equal(ask(m, C).state, "queued");
  assert.deepEqual(queueOf(m), [B, C]);
  assert.equal(m.used("heavy"), 2);
});

test("acquire for an op key that has a live request in another pool is refused, naming that pool", () => {
  const { m } = withPools({ heavy: 1, gpu: 1 });
  const { requestId } = ask(m, A, { pool: "gpu" }).entry!;
  for (const extra of [{}, { pool: "heavy" }]) assert.throws(() => ask(m, A, extra), { code: "invalid", message: new RegExp(`${requestId} in pool "gpu"`) });
  assert.equal(ask(m, A, { pool: "gpu" }).entry!.requestId, requestId);
});

for (const elapsed of [0, 1_000, -1_000]) {
  test(`journal: a request that rejoined stays behind those queued before it, ${elapsed} ms apart`, () => {
    const machine = mk();
    const { m, advance } = machine;
    const first = grant(m, "first");
    ask(m, A);
    advance(elapsed);
    m.release(first.permitToken!);
    ask(m, B);
    advance(elapsed);
    const offer = offerOf(m, A);
    m.decline(offer);
    ask(m, C);
    advance(elapsed);
    m.rejoin({ requestId: m.pending(A).paused[0].requestId });
    assert.deepEqual(queueOf(m), [C, A]);
    const next = restarted(machine);
    assert.deepEqual([next.m.pending(B).offers.length, queueOf(next.m)], [1, [C, A]]);
    next.advance(elapsed);
    ask(next.m, "last");
    assert.deepEqual(queueOf(restarted(next).m), [C, A, "last"]);
  });
}

test("a claimed permit keeps its start deadline over a configure and a restart, and diagnose tells the same", () => {
  const machine = mk();
  const { m, advance, now } = machine;
  const { requestId, startDeadline } = grant(m);
  assert.equal(startDeadline, now() + 120_000);
  configure(m, { startTimeoutMs: 600_000 });
  advance(20_000);
  const next = restarted(machine);
  for (const at of [m, next.m]) {
    const [{ entry, diagnostics }] = at.diagnose(() => null);
    assert.equal(entry.startDeadline, startDeadline);
    assert.match(diagnostics.note, /must start within 100s/);
  }
  next.advance(100_000);
  next.m.tick(next.now());
  assert.equal(stateOf(next.m, requestId), "released");
});

test("journal: a claimed permit without a start deadline, as daemons up to 1.7.4 write, gets the configured timeout", () => {
  const { m, now } = mk();
  grant(m);
  const [{ startDeadline: _, ...entry }] = m.journalEntries();
  const next = mk({ ...defaultConfig(), startTimeoutMs: 60_000 });
  next.m.restore([entry], () => null);
  assert.equal(next.m.heldEntries()[0].startDeadline, now() + 60_000);
});

test("a snapshot carries the lifecycle fields of its state only", () => {
  const { m } = withPools({ heavy: 2 });
  const lifecycle = ["phase", "heldFor", "lastSeen", "pid", "pgid", "pidStartTime", "startDeadline", "leaseDeadline"] as const;
  const fieldsOf = (id: string) => {
    const snapshot = JSON.parse(JSON.stringify(m.ownerSnapshotById(id)));
    return lifecycle.filter((name) => name in snapshot);
  };
  const tracked = grant(m, A);
  const untracked = grant(m, B);
  assert.deepEqual(fieldsOf(tracked.requestId), ["phase", "heldFor", "startDeadline"]);
  m.startJob(tracked.permitToken!, 11, 12, "13");
  m.markStarted(untracked.permitToken!);
  assert.deepEqual(fieldsOf(tracked.requestId), ["phase", "heldFor", "pid", "pgid", "pidStartTime"]);
  assert.deepEqual(fieldsOf(untracked.requestId), ["phase", "heldFor", "lastSeen", "leaseDeadline"]);
  for (const { requestId, permitToken } of [tracked, untracked]) {
    m.release(permitToken!);
    assert.deepEqual(fieldsOf(requestId), []);
  }
});

test("claim and decline of an offer that ended say how, and what became of the request", () => {
  /** A's request, offered. */
  const offered = () => {
    const machine = mk();
    const holder = grant(machine.m, "holder");
    const { requestId } = ask(machine.m, A).entry!;
    machine.m.release(holder.permitToken!);
    return { ...machine, requestId, token: offerOf(machine.m, A) };
  };
  const both = (m: Machine, token: string, code: string, message: RegExp, cause?: string) => {
    const details = cause && { cause };
    assert.throws(() => m.claim(token), { code, message, details });
    assert.throws(() => m.decline(token), { code, message, details });
  };

  const cancelled = offered();
  cancelled.m.cancel({ requestId: cancelled.requestId });
  both(cancelled.m, cancelled.token, "wrong_state", /the request was cancelled; acquire again/, "cancelled");

  const declined = offered();
  declined.m.decline(declined.token);
  both(declined.m, declined.token, "offer_expired", /the offer was declined; the request is now paused — rejoin/, "declined");

  const expired = offered();
  expired.advance(30_000);
  expired.m.tick(expired.now());
  both(expired.m, expired.token, "offer_expired", /claim window elapsed; the request is now paused — rejoin/, "expired");
  expired.m.rejoin({ requestId: expired.requestId });
  both(expired.m, expired.token, "offer_expired", /claim window elapsed; the request is now offered/, "expired");
  expired.m.cancel({ requestId: expired.requestId });
  both(expired.m, expired.token, "wrong_state", /the request was cancelled/, "cancelled");

  both(expired.m, "off_unknown", "stale_token", /unknown offer token/);
});

test("configure creates a pool only when asked to, and removes one without live requests", () => {
  const { m } = mk();
  const created = configure(m, { pools: { gpu: { capacity: 1, create: true } } });
  assert.deepEqual(created.config.pools, { heavy: { capacity: 1 }, gpu: { capacity: 1 } });
  const { permitToken, requestId } = grant(m, A, "op", { pool: "gpu" });
  ask(m, B, { pool: "gpu" });

  const before = m.getConfig();
  assert.throws(() => configure(m, { pools: { gpu: { remove: true } } }), { code: "invalid", message: /it has 2 live requests/ });
  assert.deepEqual(m.getConfig(), before);
  m.cancel({ requestId: m.pending(B).queue[0].requestId });
  m.release(permitToken!);
  assert.deepEqual(configure(m, { pools: { gpu: { remove: true } } }).config.pools, { heavy: { capacity: 1 } });
  assert.throws(() => ask(m, A, { pool: "gpu" }), /unknown pool "gpu"; the pools are: heavy$/);
  assert.equal(m.release(permitToken!).entry.requestId, requestId, "a late release is still answered");
});

test("configure accepts letters, digits, '.', '_' and '-' in the name of a new pool, 64 characters at most", () => {
  const { m } = mk();
  for (const name of ["GPU-0_a.b", "a".repeat(64)]) {
    assert.deepEqual(configure(m, { pools: { [name]: { capacity: 1, create: true } } }).config.pools[name], { capacity: 1 });
  }
});

test("a stored pool named outside the form of new ones is used, resized and removed", () => {
  const { m } = withPools({ heavy: 1, "my pool": 1 });
  const { permitToken } = grant(m, A, "op", { pool: "my pool" });
  assert.equal(ask(m, B, { pool: "my pool" }).state, "queued");
  configure(m, { pools: { "my pool": { capacity: 2 } } });
  assert.equal(configure(m, { pools: { "my pool": { capacity: 3, create: true } } }).config.pools["my pool"].capacity, 3);
  m.release(permitToken!);
  m.cancel({ requestId: m.pending(B).offers[0].requestId });
  assert.deepEqual(configure(m, { pools: { "my pool": { remove: true } } }).config.pools, { heavy: { capacity: 1 } });
});

test("after a capacity decrease nothing is admitted until usage is below the new capacity", () => {
  const { m } = withPools({ heavy: 3 });
  const held = [A, B, C].map((agent) => grant(m, agent));
  ask(m, "first");
  configure(m, { pools: { heavy: { capacity: 1 } } });
  assert.equal(ask(m, "second").state, "queued");
  assert.equal(ask(m, "D", { subscribeIfBusy: false }).state, "denied");
  for (const used of [2, 1]) {
    m.release(held.pop()!.permitToken!);
    assert.deepEqual([m.used("heavy"), m.allOffers(), queueOf(m)], [used, [], ["first", "second"]]);
  }
  m.release(held.pop()!.permitToken!);
  assert.deepEqual([m.used("heavy"), m.allOffers().map((e) => e.agentId), queueOf(m)], [1, ["first"], ["second"]]);
});

test("each pool has its own capacity and queue", () => {
  const { m } = withPools({ heavy: 1, gpu: 1 });
  const heavy = grant(m, A);
  const gpu = grant(m, A, "gpu", { pool: "gpu" });
  ask(m, B);
  ask(m, C, { pool: "gpu" });
  m.release(gpu.permitToken!);
  assert.deepEqual(m.allOffers().map((e) => [e.agentId, e.pool]), [[C, "gpu"]]);
  m.release(heavy.permitToken!);
  assert.deepEqual(m.status().pools.map(({ pool, used, offers }) => [pool, used, offers.map((e) => e.agentId)]), [["heavy", 1, [B]], ["gpu", 1, [C]]]);
  assert.deepEqual(m.status("gpu").pools.map((p) => p.pool), ["gpu"]);
});

test("claiming an offer past its window pauses the request and serves the next one, before any tick", () => {
  const { m, advance } = mk();
  const held = grant(m, A);
  const { requestId } = ask(m, B).entry!;
  ask(m, C);
  m.release(held.permitToken!);
  const offer = offerOf(m, B);
  advance(defaultConfig().offerTimeoutMs);
  assert.throws(() => m.claim(offer), { code: "offer_expired" });
  assert.equal(stateOf(m, requestId), "paused");
  assert.ok(offerOf(m, C));
});

test("cancelling an offered request serves the next one", () => {
  const { m } = mk();
  const held = grant(m, A);
  const { requestId } = ask(m, B).entry!;
  ask(m, C);
  m.release(held.permitToken!);
  assert.equal(stateOf(m, requestId), "offered");
  m.cancel({ requestId, agentId: B });
  assert.ok(offerOf(m, C));
});

test("acquire: a missing field or an unsound weight is refused", () => {
  const { m } = withPools({ heavy: 3 });
  for (const [params, message] of [
    [{ agentId: "" }, /agentId is required/],
    [{ opKey: "" }, /opKey is required/],
    [{ reason: "" }, /reason is required/],
    [{ weight: 0 }, /weight must be a positive integer/],
    [{ weight: -1 }, /weight must be a positive integer/],
    [{ weight: 1.5 }, /weight must be a positive integer/],
  ] as const) {
    assert.throws(() => ask(m, A, params), { code: "invalid", message }, JSON.stringify(params));
  }
  assert.equal(m.used("heavy"), 0);
});

for (const [name, min, max] of [
  ["offerTimeoutMs", 1_000, 600_000],
  ["maxWaitMs", 0, 600_000],
  ["maxTurnWaitMs", 1_000, 3_600_000],
  ["startTimeoutMs", 1_000, 3_600_000],
  ["untrackedLeaseMs", 60_000, 86_400_000],
] as const) {
  test(`configure: ${name} goes from ${min} to ${max}`, () => {
    const { m } = mk();
    for (const value of [min, max]) assert.equal(configure(m, { [name]: value }).config[name], value);
    for (const value of [min - 1, max + 1]) assert.throws(() => configure(m, { [name]: value }), { code: "invalid" }, String(value));
    assert.equal(m.config[name], max);
  });
}

/** Numbers from 0 to 1, the same ones for a seed (mulberry32). */
function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 2 ** 32;
  };
}

for (const seed of [1, 2, 3]) {
  test(`whatever the operations, capacity is respected and each queue is served in order (seed ${seed})`, () => {
    const random = seeded(seed);
    const below = (n: number) => Math.floor(random() * n);
    const pick = <T>(list: T[]): T | undefined => list[below(list.length)];
    const { m, advance, now } = withPools({ heavy: 3, gpu: 1 });
    const poolsNow = () => m.status().pools;
    const idsOf = (list: { requestId: string }[]) => list.map((e) => e.requestId);
    const all = (list: "holders" | "offers" | "queue" | "paused") => idsOf(poolsNow().flatMap((p) => p[list]));
    const rejoinable = () => poolsNow().flatMap((p) => idsOf(p.paused.filter((e) => e.weight <= Math.max(1, p.capacity))));
    const counts = { offered: 0, over: 0 };

    const steps: Record<string, () => string | undefined> = {
      acquire: () => {
        const pool = pick(["heavy", "gpu"])!;
        const weight = 1 + below(Math.max(1, m.config.pools[pool].capacity));
        const { state, entry } = m.acquire({ agentId: `agent${below(6)}`, opKey: `${pool}${below(4)}`, reason: "r", pool, weight });
        return state === "queued" ? entry.requestId : undefined;
      },
      release: () => void m.cancel({ requestId: pick(all("holders"))!, admin: true }),
      claim: () => void m.claimByRequestId(pick(all("offers"))!),
      decline: () => void m.decline(pick(m.allOffers())!.offerToken!),
      cancel: () => void m.cancel({ requestId: pick([...all("queue"), ...all("offers"), ...all("paused")])! }),
      rejoin: () => m.rejoin({ requestId: pick(rejoinable())! }).requestId,
      configure: () => void configure(m, { pools: { [pick(["heavy", "gpu"])!]: { capacity: below(5) } } }),
      tick: () => {
        advance(below(40_000));
        m.tick(now());
        return undefined;
      },
    };
    const needs: Record<string, () => boolean> = {
      release: () => all("holders").length > 0,
      claim: () => all("offers").length > 0,
      decline: () => all("offers").length > 0,
      cancel: () => all("queue").length + all("offers").length + all("paused").length > 0,
      rejoin: () => rejoinable().length > 0,
    };

    for (let i = 0; i < 3_000; i++) {
      const possible = Object.keys(steps).filter((name) => needs[name]?.() ?? true);
      const name = pick(possible)!;
      const before = poolsNow();
      const joined = steps[name]();
      for (const [j, { pool, capacity, used, holders, offers, queue }] of poolsNow().entries()) {
        const at = `step ${i}, ${name}, pool ${pool}`;
        const past = before[j];
        const weight = [...holders, ...offers].reduce((sum, e) => sum + e.weight, 0);
        assert.equal(used, weight, `${at}: used is what is held and offered`);
        assert.ok(used <= Math.max(capacity, past.used), `${at}: nothing is admitted above the capacity`);
        if (queue.length > 0) assert.ok(used + queue[0].weight > capacity, `${at}: a head that fits is offered`);
        const wasQueued = idsOf(past.queue);
        const waited = wasQueued.concat(joined && m.entryById(joined).pool === pool && !wasQueued.includes(joined) ? [joined] : []);
        const still = waited.filter((id) => stateOf(m, id) !== "cancelled");
        const served = still.filter((id) => stateOf(m, id) === "offered");
        assert.deepEqual([...served, ...idsOf(queue)], still, `${at}: the head of the queue is served first`);
        counts.offered += served.length;
        counts.over += used > capacity ? 1 : 0;
      }
    }
    assert.ok(counts.offered > 100 && counts.over > 100, `the run reached offers and lowered capacities: ${JSON.stringify(counts)}`);
  });
}

test("guidance per agent: an entry can be removed, and the 50 last updated are kept", () => {
  const { m, advance } = mk();
  const ids = () => Object.keys(m.config.guidance.agents!);
  for (let i = 0; i < 50; i++) {
    configure(m, { guidance: { agent: { id: `a${i}`, note: "n" } } });
    advance(1);
  }
  configure(m, { guidance: { agent: { id: "a0", parallelism: "2" } } });
  assert.equal(ids().length, 50);
  configure(m, { guidance: { agent: { id: "new", note: "n" } } });
  assert.equal(ids().length, 50);
  assert.ok(!ids().includes("a1"), "the oldest entry went");
  assert.equal(m.config.guidance.agents!.a0.note, "n");
  configure(m, { guidance: { agent: { id: "a0", remove: true } } });
  assert.equal(ids().length, 49);
  assert.ok(!ids().includes("a0"));
});

const badChanges: [string, unknown, RegExp][] = [
  ["a string duration", { offerTimeoutMs: "30000" }, /offerTimeoutMs must be an integer/],
  ["NaN", { startTimeoutMs: NaN }, /startTimeoutMs must be an integer/],
  ["null", { untrackedLeaseMs: null }, /untrackedLeaseMs must be an integer/],
  ["a fraction", { maxTurnWaitMs: 1000.5 }, /maxTurnWaitMs must be an integer/],
  ["a duration out of range", { maxWaitMs: -1 }, /maxWaitMs must be an integer within \[0, 600000\]/],
  ["a lease shorter than two heartbeats", { untrackedLeaseMs: 59_999 }, /untrackedLeaseMs must be an integer within \[60000, 86400000\]/],
  ["a valid change beside a bad one", { maxWaitMs: 10, offerTimeoutMs: "30000" }, /offerTimeoutMs/],
  ["an unknown key", { offer_timeout_ms: 30_000 }, /unknown key "offer_timeout_ms"; valid keys: pools, offerTimeoutMs, maxWaitMs, maxTurnWaitMs, startTimeoutMs, untrackedLeaseMs, sampleFootprint, lowerPriority, heavyCommands, guidance/],
  ["a setting that is not a boolean", { sampleFootprint: "on" }, /sampleFootprint must be a boolean/],
  ["an unknown key beside a valid change", { maxWaitMs: 10, capacity: 2 }, /unknown key "capacity"/],
  ["no change", {}, /changes is empty; valid keys: pools, offerTimeoutMs/],
  ["changes that are not an object", [], /changes must be an object/],
  ["no pool", { pools: {} }, /names no pool/],
  ["a pool that is not an object", { pools: { heavy: 2 } }, /pool "heavy" must be an object/],
  ["a string capacity", { pools: { heavy: { capacity: "2" } } }, /capacity must be a non-negative integer/],
  ["an unknown pool key", { pools: { heavy: { capacity: 2, size: 3 } } }, /unknown key "size"; valid keys: capacity/],
  ["a pool that does not exist", { pools: { hevy: { capacity: 2 } } }, /unknown pool "hevy"; the pools are: heavy\. .*create: true/],
  ["the removal of a pool that does not exist", { pools: { hevy: { remove: true } } }, /unknown pool "hevy"; the pools are: heavy$/],
  ["the removal of the last pool", { pools: { heavy: { remove: true } } }, /last pool cannot be removed/],
  ["a removal with a capacity", { pools: { heavy: { capacity: 1, remove: true } } }, /remove goes with neither capacity, mode nor create/],
  ["a new pool whose name has a space", { pools: { "my pool": { capacity: 1, create: true } } }, /letters, digits, "\."/],
  ["the same without create", { pools: { "my pool": { capacity: 1 } } }, /letters, digits, "\."/],
  ["a new pool whose name is not ASCII", { pools: { "pôle": { capacity: 1, create: true } } }, /letters, digits, "\."/],
  ["a new pool whose name ends with a line feed", { pools: { "gpu\n": { capacity: 1, create: true } } }, /letters, digits, "\."/],
  ["a new pool whose name has 65 characters", { pools: { ["a".repeat(65)]: { capacity: 1, create: true } } }, /64 characters at most/],
  ["a pool with an empty name", { pools: { "": { capacity: 1, create: true } } }, /letters, digits, "\."/],
  ["the removal of a pool with an empty name", { pools: { "": { remove: true } } }, /unknown pool ""; the pools are: heavy$/],
  ["a new pool without a capacity", { pools: { gpu: { create: true } } }, /capacity must be a non-negative integer/],
  ["a create that is not a boolean", { pools: { gpu: { capacity: 1, create: "yes" } } }, /create must be a boolean/],
  ["the removal of guidance that does not exist", { guidance: { agent: { id: "a", remove: true } } }, /no guidance for agent "a"/],
  ["the removal of guidance for an id that names an Object.prototype member", { guidance: { agent: { id: "constructor", remove: true } } }, /no guidance for agent "constructor"/],
  ["a removal of guidance that also says something", { guidance: { agent: { id: "a", note: "x", remove: true } } }, /remove goes with neither/],
  ["a pool named __proto__", { pools: JSON.parse('{"__proto__":{"capacity":2}}') }, /^pool name cannot be "__proto__"$/],
  ["empty guidance", { guidance: {} }, /guidance is empty; valid keys: heavyWorkHeuristic, notes, agent/],
  ["guidance that is not text", { guidance: { notes: 5 } }, /guidance\.notes must be a string/],
  ["agent guidance without an id", { guidance: { agent: { note: "x" } } }, /guidance\.agent\.id must be a non-empty string/],
  ["agent guidance that says nothing", { guidance: { agent: { id: "a" } } }, /give parallelism or note/],
];
for (const [what, changes, message] of badChanges) {
  test(`configure: ${what} is refused and changes nothing`, () => {
    const { m } = mk();
    const before = m.getConfig();
    assert.throws(
      () => m.configure({ expectedVersion: 1, changes: changes as ConfigChange, reason: "r", author: "t" }),
      (e: any) => e instanceof ProtocolError && e.code === "invalid" && message.test(e.message),
    );
    assert.deepEqual(m.getConfig(), before);
  });
}

test("configure: the snake_case copies an older MCP server sends are left out", () => {
  const { m } = mk();
  const changes = {
    offer_timeout_ms: 41_000,
    offerTimeoutMs: 41_000,
    guidance: { heavy_work_heuristic: "builds", heavyWorkHeuristic: "builds" },
  };
  const { config, history } = m.configure({ expectedVersion: 1, changes, reason: "r", author: "t" });
  assert.equal(config.offerTimeoutMs, 41_000);
  assert.deepEqual(history.at(-1)!.changes, { offerTimeoutMs: 41_000, guidance: { heavyWorkHeuristic: "builds" } });
  const differing = { offer_timeout_ms: 42_000, offerTimeoutMs: 43_000 };
  assert.throws(() => m.configure({ expectedVersion: 2, changes: differing, reason: "r", author: "t" }), /unknown key "offer_timeout_ms"/);
});

test("a pool named like an Object.prototype member is unknown", () => {
  const { m } = mk();
  for (const pool of ["constructor", "toString", "__proto__"]) {
    assert.throws(() => m.acquire({ agentId: A, opKey: "op1", reason: "r", pool }), /unknown pool/, pool);
    assert.throws(() => m.status(pool), /unknown pool/, pool);
  }
  assert.equal(grant(m).pool, "heavy");
});

test("configure: CAS versioning, capacity up admits, down never revokes", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const bId = b.entry!.requestId;
  assert.equal(b.state, "queued");
  // stale expected_version -> conflict
  assert.throws(
    () => m.configure({ expectedVersion: 99, changes: { maxWaitMs: 0 }, reason: "stale", author: "t" }),
    (e: unknown) => e instanceof ProtocolError && e.code === "version_conflict",
  );
  // capacity increase: queued request is admitted immediately
  const r = m.configure({ expectedVersion: 1, changes: { pools: { heavy: { capacity: 2 } } }, reason: "more", author: "t" });
  assert.equal(r.config.version, 2);
  assert.equal(stateOf(m, bId), "offered");
  // capacity decrease: holders keep their permits
  m.configure({ expectedVersion: 2, changes: { pools: { heavy: { capacity: 1 } } }, reason: "less", author: "t" });
  assert.equal(stateOf(m, a.requestId), "held");
  // history persisted with author + reason
  const hist = m.getConfig().history;
  assert.equal(hist.length, 2);
  assert.equal(hist[1].author, "t");
  assert.equal(hist[1].reason, "less");
});

test("events: increasing ids, owner filtering, token stripping", () => {
  const { m } = mk();
  const a = grant(m, A, "op1");
  m.acquire({ agentId: B, opKey: "op1", reason: "b" });
  const before = m.latestEventId();
  m.release(a.permitToken!);
  const evsB = m.eventsSince(before, B);
  const offerB = evsB.find((e) => e.type === "offered");
  assert.ok(offerB, "owner sees its own offered event");
  const evsC = m.eventsSince(before, C);
  assert.equal(evsC.find((e) => e.type === "offered"), undefined, "other agents do not see B's offered event");
  const all = m.eventsSince(before, "*");
  const offeredAll = all.filter((e) => e.type === "offered");
  assert.ok(offeredAll.every((e) => (e.entry as any).offerToken === undefined), "public event snapshots strip tokens");
  assert.ok(all.every((e) => e.id > before && e.ts > 0), "increasing ids");
  // claim tokens are attached by the daemon layer (owner-filtered pulls and
  // watch pushes) — covered by the daemon integration tests.
});

test("journal: tracked-alive kept, tracked-dead released, claimed keeps deadline, untracked fresh lease", () => {
  const cfg = defaultConfig();
  cfg.pools = { heavy: { capacity: 4 } };
  const { m } = mk(cfg);
  const a = grant(m, A, "alive");
  m.startJob(a.permitToken!, 111, 111, "start-111");
  const b = grant(m, B, "dead");
  m.startJob(b.permitToken!, 222, 222, "start-222");
  const c = grant(m, C, "claimed"); // never started
  const d = grant(m, A, "untracked");
  m.markStarted(d.permitToken!);
  const journal = m.journalEntries();
  assert.equal(journal.length, 4);

  const m2 = new Machine(() => m.now(), { ...defaultConfig() });
  const res = m2.restore(journal, (e) => {
    if (e.pid === 111) return true; // alive
    if (e.pid === 222) return false; // dead
    return null; // unknown
  });
  assert.equal(res.kept, 3);
  assert.equal(res.releasedDead, 1);
  const ended = m2.eventsSince(0).filter((e) => e.type === "auto_released");
  assert.deepEqual(ended.map((e) => [e.entry?.requestId, e.entry?.state, e.entry?.endCause]), [[b.requestId, "released", "job_ended"]]);
  // the restored permit keeps its token: a late explicit release works
  const rel = m2.release(a.permitToken!);
  assert.equal(rel.releasedNow, true);
  // restored claimed permit keeps the original start deadline
  const before = m.now();
  m2.tick(before + 1);
  assert.equal(m2.entryById(c.requestId).state, "held");
  m2.tick(before + 200_000);
  assert.equal(m2.entryById(c.requestId).state, "released", "restored claimed permit still reclaims at its deadline");
  // restored untracked permit got a fresh lease window
  assert.equal(m2.entryById(d.requestId).phase, "running_untracked");
  assert.ok((m2.entryById(d.requestId) as any).leaseDeadline > before);
});

test("diagnose reports holder info and flags long holds without revoking", () => {
  const { m, advance } = mk();
  const a = grant(m, A, "op1");
  m.startJob(a.permitToken!, 333, 333, "start-333");
  advance(31 * 60_000);
  const diags = m.diagnose((e) => (e.pid === 333 ? true : null));
  assert.equal(diags.length, 1);
  assert.equal(diags[0].diagnostics.tracked, true);
  assert.equal(diags[0].diagnostics.processAlive, true);
  assert.equal(diags[0].diagnostics.longHold, true);
  assert.equal(stateOf(m, a.requestId), "held", "long hold alone never revokes a running job");
  assert.ok(diags[0].diagnostics.note.includes("pid 333"));
});

test("diagnose says which automatic cleanup applies to each kind of holder", () => {
  const { m, advance } = withPools({ heavy: 4 });
  const [dead, unknown, untracked] = [A, B, C].map((agent) => grant(m, agent));
  m.startJob(dead.permitToken!, 1);
  m.startJob(unknown.permitToken!, 2);
  m.markStarted(untracked.permitToken!);
  advance(60_000);
  const diags = m.diagnose((e) => (e.pid === 1 ? false : null));
  assert.deepEqual(
    diags.map(({ diagnostics: { tracked, processAlive, longHold, phaseAgeMs } }) => [tracked, processAlive, longHold, phaseAgeMs]),
    [[true, false, false, 60_000], [true, null, false, 60_000], [false, null, false, 60_000]],
  );
  const notes = [/appears dead; daemon will release on next sweep/, /liveness unknown on this platform/, /heartbeat lease 840s remaining/];
  for (const [i, note] of notes.entries()) assert.match(diags[i].diagnostics.note, note);

  const told = grant(m, A, "told");
  m.startJob(told.permitToken!, 3, 3, undefined, undefined, true, true);
  const noteOfTold = () => m.diagnose(() => false).find(({ entry }) => entry.requestId === told.requestId)!.diagnostics.note;
  assert.match(noteOfTold(), /will release on the sweep after next, unless its runner does before/);
  m.autoRelease(told.requestId, "gone");
  assert.match(noteOfTold(), /will release on next sweep/);
});

// ------------------------------------------------------- labelPrefix (issue #29)

test("labelPrefix composes the holder label; agentId fallback when unlabeled", () => {
  const { m } = mk();
  const a = grant(m, A, "op1", { agentLabel: "issue-42 build", labelPrefix: "omac" });
  assert.equal(a.agentLabel, "omac:issue-42 build");
  // queued entry composes too, falling back to agentId without a label
  const b = m.acquire({ agentId: B, opKey: "op1", reason: "b", labelPrefix: "omac" });
  assert.equal(b.state, "queued");
  assert.equal(b.entry!.agentLabel, "omac:" + B);
  // status (dashboard data source) shows the composed labels
  const st = m.status();
  assert.equal(st.pools[0].holders[0].agentLabel, "omac:issue-42 build");
  assert.equal(st.pools[0].queue[0].agentLabel, "omac:" + B);
  // events and journal carry the composed label (restart reconciliation)
  assert.equal(m.eventsSince(0)[1].entry!.agentLabel, "omac:issue-42 build");
  assert.equal(m.journalEntries()[0].agentLabel, "omac:issue-42 build");
  // no prefix: unchanged behavior
  const c = m.acquire({ agentId: C, opKey: "op1", reason: "c", agentLabel: "plain" });
  assert.equal(c.entry!.agentLabel, "plain");
});

test("labelPrefix is trimmed and must be non-empty when present", () => {
  const { m } = mk();
  const a = grant(m, A, "op1", { agentLabel: "build", labelPrefix: " omac " });
  assert.equal(a.agentLabel, "omac:build");
  assert.throws(
    () => m.acquire({ agentId: A, opKey: "op2", reason: "r", labelPrefix: "  " }),
    (e: unknown) => e instanceof ProtocolError && e.code === "invalid",
  );
  assert.throws(
    () => m.acquire({ agentId: A, opKey: "op3", reason: "r", labelPrefix: "" }),
    (e: unknown) => e instanceof ProtocolError && e.code === "invalid",
  );
});

// ---------------------------------------------------------------- event pulls

/** A machine whose newest event has the id `latest`. */
function withEvents(latest: number, agentId = A) {
  const { m, now } = mk();
  for (let i = 0; m.latestEventId() < latest; i++) {
    const { permitToken } = grant(m, agentId, `op${i}`);
    if (m.latestEventId() < latest) m.release(permitToken!);
  }
  assert.equal(m.latestEventId(), latest);
  return { m, epoch: now() };
}
const ids = (r: { events: { id: number }[] }) => r.events.map((e) => e.id);
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("pullEvents: a cursor of another epoch gets every event of this one", () => {
  const { m, epoch } = withEvents(9);
  const other = m.pullEvents({ sinceEventId: 5, epoch: epoch - 1 });
  assert.deepEqual(ids(other), range(1, 9));
  assert.equal(other.epoch, epoch);
  assert.equal(other.latestEventId, 9);
  assert.equal(other.truncated, undefined);
  assert.deepEqual(ids(m.pullEvents({ sinceEventId: 5, epoch })), range(6, 9));
  assert.deepEqual(ids(m.pullEvents({ sinceEventId: 5 })), range(6, 9));
});

test("pullEvents: the limit keeps the newest events, 500 at most, and says what it skipped", () => {
  const { m } = withEvents(600);
  for (const [params, first] of [
    [{}, 101],
    [{ limit: 10_000 }, 101],
    [{ limit: 3 }, 598],
    [{ limit: 3, sinceEventId: 596 }, 598],
  ] as const) {
    const r = m.pullEvents(params);
    assert.deepEqual(ids(r), range(first, 600), JSON.stringify(params));
    assert.equal(r.truncated, true, JSON.stringify(params));
  }
  for (const sinceEventId of [100, 597, 600, Number.MAX_SAFE_INTEGER]) {
    assert.equal(m.pullEvents({ sinceEventId }).truncated, undefined, String(sinceEventId));
  }
  const none = m.pullEvents({ sinceEventId: 599, limit: 0 });
  assert.deepEqual([none.events, none.truncated, none.latestEventId], [[], true, 600]);
});

test("pullEvents: events that left the ring are reported, whoever they were for", () => {
  const { m } = withEvents(2_100);
  assert.equal(m.pullEvents({ sinceEventId: 99, agentId: B }).truncated, true);
  assert.equal(m.pullEvents({ sinceEventId: 100, agentId: B }).truncated, undefined);
});
