/** An agent's outstanding offers in the results of its tools, through each adapter (#18). */
import { type CleanupScope, type DaemonHandle, onCleanup, runCli, spawnSleep, startDaemon, until } from "./testutil.js";
import { type CallTool, connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import type { EndCause, EntrySnapshot } from "../shared/protocol.js";
import { releaseNote } from "../shared/next-action.js";
import { withOffers } from "../shared/offers.js";
import { TOOLS } from "../tools/table.js";

interface Surface {
  call: CallTool;
  /** The tools that answer with a JSON result. */
  tools: string[];
}

const jsonTools = (tools: { name: string }[]) => tools.map((tool) => tool.name).filter((name) => name !== "agent_guide");

const SURFACES: Record<string, (t: CleanupScope, d: DaemonHandle) => Promise<Surface>> = {
  mcp: async (t, d) => {
    const c = await connectMcp(t, d, { LOAD_LOCK_NO_SPAWN: "1" });
    return {
      call: async (name, input = {}) => JSON.parse(((await c.callTool({ name, arguments: input as Record<string, unknown> })).content as any)[0].text),
      tools: jsonTools((await c.listTools()).tools),
    };
  },
  opencode: async (t, d) => {
    const call = await openCodeTools(t, d);
    return { call, tools: jsonTools(call.registered) };
  },
};

const opKeys = (result: any): string[] => (result.offers ?? []).map((o: any) => o.opKey).sort();

for (const [name, connect] of Object.entries(SURFACES)) {
  test(`${name}: releasing a permit shows the offer made to the agent's own next request (#18)`, async (t) => {
    const { call } = await connect(t, await startDaemon(t));
    const held = await call("acquire", { reason: "r", op_key: "first" });
    const queued = await call("acquire", { reason: "r", op_key: "next" });
    assert.equal(queued.state, "queued");
    assert.ok(!("offers" in queued), "no list without an offer");
    assert.ok(!("offers" in (await call("status"))));

    const released = await call("release", { permit_token: held.permit_token });
    assert.deepEqual(opKeys(released), ["next"]);
    assert.equal((await call("claim", { offer_token: released.offers[0].offerToken })).request_id, queued.request_id);
  });

  test(`${name}: release records its outcome and its reason (#36)`, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const { call } = await connect(t, d);
    const { permit_token } = await call("acquire", { reason: "r", op_key: "op" });
    await call("release", { permit_token, outcome: "failure", reason: "3 tests failed" });
    const released = (await c.request("events")).events.find((e: any) => e.type === "released");
    assert.deepEqual([released.outcome, released.detail], ["failure", "3 tests failed"]);
  });

  test(`${name}: releasing a permit taken back at the start deadline says so (#17)`, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    await c.request("configure", { expectedVersion: 1, changes: { startTimeoutMs: 1_000 }, reason: "r", author: "test" });
    const { call } = await connect(t, d);
    const { permit_token } = await call("acquire", { reason: "r", op_key: "late" });
    await until("the permit is taken back", async () => (await c.request("status")).pools[0].holders.length === 0);

    const late = await call("release", { permit_token });
    assert.deepEqual([late.released_now, late.end_cause], [false, "start_deadline"]);
    assert.match(late.note, /already been taken back: it was not started within the start deadline.*may have overlapped/);
    const cli = JSON.parse((await runCli(d, ["release", "--permit", permit_token])).stdout);
    assert.deepEqual([cli.releasedNow, cli.entry.endCause, cli.note], [false, "start_deadline", late.note]);
  });

  test(`${name}: an agent whose work runs is not told to start it again (#17)`, async (t) => {
    const { call } = await connect(t, await startDaemon(t));
    const acquire = () => call("acquire", { reason: "r", op_key: "op" });
    const { permit_token, next_action } = await acquire();
    assert.match(next_action, /Start the heavy work now via run_with_permit/);
    assert.match((await call("wait_for_turn", { request_id: (await acquire()).request_id })).next_action, /Start the heavy work now/);
    await call("mark_started", { permit_token });
    const again = await acquire();
    assert.match(again.next_action, /do not start it again.*Release/);
    assert.equal((await call("wait_for_turn", { request_id: again.request_id })).next_action, again.next_action);

    await call("release", { permit_token });
    const tracked = await acquire();
    await call("attach_pid", { permit_token: tracked.permit_token, pid: spawnSleep(60, t).pid });
    assert.match((await acquire()).next_action, /do not start it again.*wait_for_completion/);
  });

  test(`${name}: every tool result shows an outstanding offer (#18)`, async (t) => {
    const d = await startDaemon(t);
    const { call, tools } = await connect(t, d);
    const untested = new Set(tools);
    const show = async (tool: string, input: unknown = {}, message = tool): Promise<any> => {
      untested.delete(tool);
      const result = await call(tool, input);
      assert.ok(opKeys(result).includes("standing"), `${message}: ${JSON.stringify(result)}`);
      return result;
    };

    const first = await call("acquire", { reason: "r", op_key: "first" });
    const requests: Record<string, string> = {};
    for (const op of ["standing", "job", "tracked", "marked", "turn", "dropped"]) {
      requests[op] = (await call("acquire", { reason: "r", op_key: op })).request_id;
    }
    await call("release", { permit_token: first.permit_token });
    const { config } = await show("get_config");
    await show("configure", {
      expected_version: config.version,
      changes: { pools: { heavy: { capacity: 6 } } },
      reason: "r",
      author: "test",
    });
    const { offers } = await show("pending");
    assert.equal(offers.length, 6);
    const offerOf = (op: string) => ({ offer_token: offers.find((o: any) => o.requestId === requests[op]).offerToken });

    await show("decline", offerOf("dropped"));
    await show("rejoin", { request_id: requests.dropped });
    await show("cancel", { request_id: requests.dropped });
    await show("acquire", { reason: "r", op_key: "turn" });
    await show("wait_for_turn", { request_id: requests.turn, timeout_ms: 0 });
    for (const tool of ["status", "inspect_machine"]) {
      assert.ok(!("pending" in (await show(tool))), `${tool} gives the offers only`);
    }

    const marked = await show("claim", offerOf("marked"));
    await show("mark_started", { permit_token: marked.permit_token });
    await show("release", { permit_token: marked.permit_token });
    const tracked = await show("claim", offerOf("tracked"));
    await show("attach_pid", { permit_token: tracked.permit_token, pid: spawnSleep(60, t).pid });
    await show("wait_for_completion", { request_id: requests.tracked, timeout_ms: 0 }, "wait_for_completion on a request");
    await show("wait_for_completion", {}, "wait_for_completion on nothing");

    await show("run_with_permit", { permit_token: "prm_unknown", command: "true" }, "run_with_permit refused");
    const { permit_token } = await show("claim", offerOf("job"));
    const { job_id } = await show("run_with_permit", { permit_token, command: "sleep 60" });
    await show("job_status", { job_id });
    await show("job_status", { job_id: "job_unknown" }, "job_status of an unknown job");
    await show("job_stop", { job_id });
    await show("wait_for_completion", { job_id, timeout_ms: 10_000 }, "wait_for_completion on a job");
    const again = await show("acquire", { reason: "r", op_key: "again" });
    await show("run_with_permit", { permit_token: again.permit_token, command: "true", wait: true }, "run_with_permit wait");

    assert.deepEqual([...untested], []);
  });

  test(`${name}: acting on another agent's permit shows the caller's offers, acting as that agent shows its own (#18, #11)`, async (t) => {
    const d = await startDaemon(t);
    const { call } = await connect(t, d);
    const other = d.client();
    t.after(() => other.close());
    const acquire = async (opKey: string) => (await other.request("acquire", { agentId: "other", opKey, reason: "r" })).entry;
    const held = await acquire("theirs-held");
    await call("acquire", { reason: "r", op_key: "mine" });
    await acquire("theirs-offered");
    const spare = await acquire("theirs-spare");

    assert.deepEqual(opKeys(await call("release", { permit_token: held.permitToken })), ["mine"]);
    const { config } = await call("get_config");
    await call("configure", { expected_version: config.version, changes: { pools: { heavy: { capacity: 3 } } }, reason: "r", author: "test" });
    assert.equal((await other.request("pending", { agentId: "other" })).offers.length, 2);
    await assert.rejects(call("cancel", { request_id: spare.requestId }));
    assert.deepEqual(opKeys(await call("cancel", { request_id: spare.requestId, agent_id: "other" })), ["theirs-offered"]);
  });

  test(`${name}: every tool given the agent_id of acquire shows the offers of that agent (#19)`, async (t) => {
    const d = await startDaemon(t);
    const { call, tools } = await connect(t, d);
    const as = (tool: string, input = {}) => call(tool, { ...input, agent_id: "worker" });
    const held = await as("acquire", { reason: "r", op_key: "held" });
    await as("acquire", { reason: "r", op_key: "standing" });
    await as("acquire", { reason: "r", op_key: "dropped" });
    await as("release", { permit_token: held.permit_token });
    const { config } = await call("get_config");
    const grown = await as("configure", { expected_version: config.version, changes: { pools: { heavy: { capacity: 3 } } }, reason: "r", author: "test" });
    assert.deepEqual(opKeys(grown), ["dropped", "standing"]);
    const dropped = grown.offers.find((o: any) => o.opKey === "dropped");

    assert.deepEqual(opKeys(await as("decline", { offer_token: dropped.offerToken })), ["standing"]);
    const start = async (opKey: string) => {
      const { permit_token } = await as("acquire", { reason: "r", op_key: opKey });
      return permit_token;
    };
    const marked = await start("marked");
    const inputs: Record<string, object> = {
      mark_started: { permit_token: marked },
      release: { permit_token: marked },
      run_with_permit: { permit_token: "prm_unknown", command: "true" },
      job_status: { job_id: "job_unknown" },
      job_stop: { job_id: "job_unknown" },
    };
    for (const [tool, input] of Object.entries({ status: {}, inspect_machine: {}, get_config: {}, ...inputs })) {
      assert.ok(tools.includes(tool));
      assert.deepEqual(opKeys(await as(tool, input)), ["standing"], tool);
      if (tool !== "mark_started" && tool !== "release") assert.ok(!("offers" in (await call(tool, input))), `${tool} without agent_id`);
    }
    const tracked = await as("attach_pid", { permit_token: await start("tracked"), pid: spawnSleep(60, t).pid });
    assert.deepEqual(opKeys(tracked), ["standing"]);
  });

  test(`${name}: mark_started says when the lease of the permit is not renewed (#19)`, async (t) => {
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const { call } = await connect(t, d);
    const mark = async (acquired: object, marked: object) => {
      const { permit_token, entry } = await call("acquire", { reason: "r", op_key: "op", ...acquired });
      const { note } = await call("mark_started", { permit_token, ...marked });
      await call("release", { permit_token });
      return { note, entry };
    };
    const own = await mark({}, {});
    assert.equal(own.note, undefined);
    assert.equal((await mark({ agent_id: own.entry.agentId }, {})).note, undefined, "named as the session itself");
    for (const marked of [{}, { agent_id: "worker" }]) {
      assert.match((await mark({ agent_id: "worker" }, marked)).note, /not renewed.*leaseDeadline/);
    }
  });

  test(`${name}: job tools answer without the offers when the daemon is unreachable (#18)`, async (t) => {
    const d = await startDaemon(t);
    const { call } = await connect(t, d);
    const { permit_token } = await call("acquire", { reason: "r", op_key: "job" });
    const { job_id } = await call("run_with_permit", { permit_token, command: "sleep 60" });
    await d.stop();
    assert.equal((await call("job_status", { job_id })).running, true);
    assert.equal((await call("job_stop", { job_id })).stopping, true);
  });
}

test("mark_started succeeds when the daemon does not say whose permit it is (#19)", async () => {
  const entry = { requestId: "req_1", agentId: "worker" };
  const client = { request: async (method: string) => (method === "mark_started" ? { entry } : Promise.reject(new Error("daemon connection closed"))) };
  const markStarted = TOOLS.find((tool) => tool.name === "mark_started")!;
  const host = { client: client as any, agentId: "A", cwd: "/", jobs: new Map(), outlivingGroups: () => [] };
  assert.deepEqual(await markStarted.run({ permit_token: "prm_1" }, host), { entry });
});

test("a tool result does not wait long for a daemon that does not answer (#18)", async () => {
  const result = { running: true };
  assert.deepEqual(await withOffers({ request: () => new Promise(() => {}) }, "A", result), result);
});

test("a daemon that does not say how a permit ended: the release is only idempotent (#17)", () => {
  assert.equal(releaseNote({ releasedNow: false, entry: {} as any }), "Already released (idempotent).");
});

test("the note of a late release advises by how the permit ended (#17)", () => {
  const note = (endCause: EndCause) => releaseNote({ releasedNow: false, entry: { endCause } as EntrySnapshot });
  assert.match(note("start_deadline"), /Next time.*mark_started right before/);
  assert.match(note("lease_expired"), /Next time.*run_with_permit or attach_pid/);
  assert.doesNotMatch(note("lease_expired"), /mark_started/);
  assert.match(note("admin"), /force-released/);
  assert.doesNotMatch(note("admin"), /Next time/);
  for (const ended of ["released", "job_ended"] as const) assert.equal(note(ended), "Already released (idempotent).");
});
