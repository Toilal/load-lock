import { daemonsIn, delay, onCleanup, startDaemon, startShortLeaseDaemon, until } from "./testutil.js";
import { hermesTools, noPython } from "./hermes-tools.js";
import type { EntrySnapshot } from "../shared/protocol.js";
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { NO_DAEMON_BRIEF } from "../shared/client.js";

/** The sessions of the Hermes plugin, and the heartbeat that renews their permits. */

/** Whether a lease moves within `ms`. */
const leaseMoves = async (lease: () => Promise<number | undefined>, ms = 1_500): Promise<boolean> => {
  const before = await lease();
  await delay(ms);
  return (await lease()) !== before;
};
/** They spend their time waiting for a lease to end, each with a daemon of its own. */
describe("hermes plugin: leases that end", { concurrency: true }, () => {
  test("hermes plugin: the end of a turn neither ends the renewal of a permit nor cancels a request, the end of the session does (#76)", { skip: noPython }, async (t) => {
    const d = await startShortLeaseDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const call = hermesTools(d, t);
    const s1 = { session_id: "s1" };
    const pool = async () => (await c.request("status")).pools[0];
    const holder = async (): Promise<EntrySnapshot | undefined> => (await pool()).holders[0];
    const queue = async () => (await pool()).queue.map((e: EntrySnapshot) => e.requestId);

    const { permit_token, request_id } = await call("h_acquire", { reason: "test", op_key: "k", agent_id: "worker" }, s1);
    await call("h_mark_started", { permit_token }, s1);
    const next = await call("h_acquire", { reason: "test", op_key: "next" }, s1);
    await call("start_heartbeat", {});
    await call("end_turn", s1);
    assert.deepEqual(await queue(), [next.request_id], "the request keeps its place");
    await delay(1_000); // a beat of the turn may be under way
    const lease = (await holder())!.leaseDeadline!;
    await until("the lease of the turn is over", () => Date.now() > lease + 1_000, 30_000);
    assert.equal((await holder())?.requestId, request_id);
    assert.deepEqual(await queue(), [next.request_id]);

    assert.deepEqual((await call("end_session", s1)).cancelled, [next.request_id]);
    assert.equal((await holder())?.requestId, request_id, "a held permit is never released");
    await until("the permit is reclaimed", async () => (await holder()) === undefined, 30_000);
  });

  test("hermes plugin: the permit of a session that is never finalized is reclaimed after its last call (#76)", { skip: noPython }, async (t) => {
    const d = await startShortLeaseDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const call = hermesTools(d, t);
    const holders = async (): Promise<EntrySnapshot[]> => (await c.request("status")).pools[0].holders;

    const { permit_token } = await call("h_acquire", { reason: "test", op_key: "k" }, { session_id: "cron" });
    await call("h_mark_started", { permit_token }, { session_id: "cron" });
    const lease = (await holders())[0].leaseDeadline!;
    await call("start_heartbeat", {});
    await until("the lease is renewed", async () => (await holders())[0].leaseDeadline! > lease);
    await call("start_heartbeat", { held_window_s: 0 });
    await until("the permit is reclaimed", async () => (await holders()).length === 0, 30_000);
  });

  test("hermes plugin: an untracked permit outlives its lease until its release or the end of the session (#20)", { skip: noPython }, async (t) => {
    const d = await startShortLeaseDaemon(t, 3);
    const c = d.client();
    onCleanup(t, () => c.close());
    const tool = hermesTools(d, t);
    const call = (name: string, args: unknown) => tool(name, args, { session_id: "s1" });
    const holders = async (): Promise<EntrySnapshot[]> => (await c.request("status")).pools[0].holders;
    const leaseOf = async (agentId: string) => (await holders()).find((h) => h.agentId === agentId)?.leaseDeadline;
    const markedBy = async (mark: (permit: string) => Promise<unknown>, agentId?: string) => {
      const { permit_token, entry } = await call("h_acquire", { reason: "test", op_key: "k", agent_id: agentId });
      await mark(permit_token);
      return { permit_token, agentId: entry.agent_id as string };
    };
    const inPlugin = (permit_token: string) => call("h_mark_started", { permit_token });

    await tool("start_heartbeat", {});
    const own = await markedBy(inPlugin);
    const worker = await markedBy(inPlugin, "worker");
    await markedBy((permitToken) => c.request("mark_started", { permitToken }), "elsewhere");
    await until("the lease nobody renews ends", async () => (await leaseOf("elsewhere")) === undefined, 30_000);
    assert.deepEqual((await holders()).map((h) => h.agentId).sort(), [own.agentId, "worker"].sort());

    await call("h_release", { permit_token: worker.permit_token });
    await markedBy((permitToken) => c.request("mark_started", { permitToken }), "worker");
    const stops = (agentId: string) =>
      until(`the lease of ${agentId} is renewed no more`, async () => !(await leaseMoves(() => leaseOf(agentId))), 8_000, 0);
    await stops("worker");
    await tool("end_session", { session_id: "s1" });
    await stops(own.agentId);
  });
});

test("hermes plugin: a finalized session leaves no request it made under another agent id, and those of others stay (#122)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const as = (session_id: string, op_key: string) => call("h_acquire", { reason: "test", op_key, agent_id: "build" }, { session_id });
  const queued = async () => (await c.request("status")).pools[0].queue.map((e: EntrySnapshot) => e.opKey);

  const held = await as("s1", "held");
  const alone = await as("s1", "alone");
  for (const op of ["alone", "joined", "joined", "elsewhere", "elsewhere"]) await as("s1", op);
  const joined = await as("s2", "joined");
  await as("s2", "own");
  await c.request("acquire", { agentId: "build", opKey: "elsewhere", reason: "test" });
  await c.request("acquire", { agentId: "build", opKey: "never seen here", reason: "test" });

  assert.deepEqual((await call("end_session", { session_id: "s1" })).cancelled, [alone.request_id]);
  assert.deepEqual(await queued(), ["joined", "elsewhere", "own", "never seen here"]);
  assert.equal((await c.request("status")).pools[0].holders[0].requestId, held.request_id, "a held permit is never released");
  assert.ok((await call("end_session", { session_id: "s2" })).cancelled.includes(joined.request_id), "the last session cancels it");
  assert.deepEqual(await queued(), ["elsewhere", "never seen here"]);
});

test("hermes plugin: the end of a turn, and the start, a compaction or the end of a session start no daemon, a tool does (#126, #156)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const tool = hermesTools(d, t, "0");
  assert.equal((await tool("h_acquire", { reason: "test", op_key: "k" }, { session_id: "s1" })).ok, true);
  await d.stop();
  await tool("end_turn", { session_id: "s1" });
  await tool("end_session", { session_id: "s1" });
  await tool("end_session", { session_id: "never-used" });
  const brief = async (turn: string) => (await tool(turn, { session_id: "s2" })).context as string;
  assert.ok((await brief("first_turn")).endsWith(NO_DAEMON_BRIEF), "the start of a session (#156)");
  await tool("compact", { old_session_id: "s2", session_id: "s2" });
  assert.ok((await brief("next_turn")).endsWith(NO_DAEMON_BRIEF), "after a compaction (#156)");
  assert.deepEqual(daemonsIn([d.dir]), []);
  assert.equal((await tool("h_status", {})).ok, true);
  assert.equal(daemonsIn([d.dir]).length, 1);
});

test("hermes plugin: a permit follows its session through a compaction, to the end of the session (#20)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const lease = async () => (await c.request("status")).pools[0].holders[0]?.leaseDeadline;

  await call("start_heartbeat", {});
  const { permit_token } = await call("h_acquire", { reason: "test", op_key: "k" }, { session_id: "A" });
  await call("h_mark_started", { permit_token }, { session_id: "A" });
  const { request_id } = await call("h_acquire", { reason: "test", op_key: "next" }, { session_id: "A" });
  await call("compact", { old_session_id: "A", session_id: "B" });
  await delay(1_000); // a beat from before the compaction may be under way
  const compacted = await lease();
  await until("the lease is renewed after the compaction", async () => (await lease())! > compacted!);

  const B = { session_id: "B" };
  assert.deepEqual((await call("h_pending", {}, B)).queue.map((e: any) => e.request_id), [request_id]);
  assert.equal((await call("h_wait_for_turn", { timeout_ms: 0 }, B)).state, "still_queued");
  assert.equal((await call("h_acquire", { reason: "test", op_key: "next" }, B)).request_id, request_id, "the same request");
  assert.equal((await call("h_cancel", { request_id }, B)).entry.state, "cancelled");
  const again = await call("h_acquire", { reason: "test", op_key: "next" }, B);
  assert.deepEqual((await call("end_session", B)).cancelled, [again.request_id]);
  await until("the lease is renewed no more after the session", async () => !(await leaseMoves(lease)), 8_000, 0);
});

test("hermes plugin: a permit marked as started before a restart of Hermes is renewed once its session calls again (#166)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const s1 = { session_id: "s1" };
  const holder = async (): Promise<EntrySnapshot | undefined> => (await c.request("status")).pools[0].holders[0];

  const before = hermesTools(d, t);
  const { permit_token } = await before("h_acquire", { reason: "test", op_key: "k" }, s1);
  await before("h_mark_started", { permit_token }, s1);
  before.hermes.kill("SIGKILL");

  const resumed = hermesTools(d, t);
  await resumed("start_heartbeat", {}); // renews only the permits marked as started
  const lease = (await holder())!.leaseDeadline!;
  await resumed("h_status", {}, s1);
  await until("the lease is renewed", async () => (await holder())!.leaseDeadline! > lease);
  await resumed("h_release", { permit_token }, s1);
  assert.equal(await holder(), undefined);
});
