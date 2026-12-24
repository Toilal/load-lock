/**
 * The OpenCode plugin's tools, run against a real daemon through the plugin
 * API surface OpenCode gives it.
 */
import { onCleanup, startDaemon, until } from "./testutil.js";
import { openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";

test("opencode: configure maps snake_case changes as MCP does", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  const configure = async (changes: unknown) => {
    const { config } = await call("get_config");
    return call("configure", { expected_version: config.version, changes, reason: "test" });
  };

  await configure({ offer_timeout_ms: 41_000, guidance: { heavy_work_heuristic: "builds" } });
  const { config, history } = await call("get_config");
  assert.equal(config.offerTimeoutMs, 41_000);
  assert.equal(config.guidance.heavyWorkHeuristic, "builds");
  assert.deepEqual(history.at(-1).changes, { offerTimeoutMs: 41_000, guidance: { heavyWorkHeuristic: "builds" } });

  assert.equal((await configure({ pools: { heavy: { capacity: 2 } } })).config.pools.heavy.capacity, 2);
  assert.equal((await configure({ offerTimeoutMs: 42_000 })).config.offerTimeoutMs, 42_000, "the daemon's names work too");

  const refused = (changes: unknown, message: RegExp) =>
    assert.rejects(configure(changes), (e: any) => e.code === "invalid" && message.test(e.message));
  await refused({ capacity: 2 }, /unknown key "capacity"; valid keys: pools/);
  await refused({ offer_timeout_ms: 1_000, offerTimeoutMs: 2_000 }, /give one/);
  await refused(undefined, /changes is required/);
  assert.equal((await call("get_config")).config.offerTimeoutMs, 42_000);
});

test("opencode: claim, cancel and rejoin act as the session", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const held = await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  const others = await c.request("acquire", { agentId: "other", opKey: "q", reason: "test" });
  const denied = { code: "denied" };
  await assert.rejects(call("cancel", { request_id: others.entry.requestId }), denied);
  await assert.rejects(call("rejoin", { request_id: others.entry.requestId }), denied);
  const own = await call("acquire", { reason: "test", op_key: "k" });
  await c.request("release", { permitToken: held.entry.permitToken });
  const [offer] = (await c.request("pending", { agentId: "other" })).offers;
  await assert.rejects(call("claim", { offer_token: offer.offerToken }), denied);
  const named = await call("claim", { offer_token: offer.offerToken, agent_id: "other" });
  assert.equal(named.state, "held", "acquired under an id the agent gives");
  await call("release", { permit_token: named.permit_token });

  const [mine] = (await call("pending")).offers;
  await c.request("decline", { offerToken: mine.offerToken });
  const rejoined = await call("rejoin", { request_id: own.request_id });
  assert.equal((await call("claim", { offer_token: rejoined.entry.offerToken })).state, "held");
  const queued = await call("acquire", { reason: "test", op_key: "k2" });
  assert.equal((await call("cancel", { request_id: queued.request_id })).entry.state, "cancelled");
});

test("opencode: a heartbeat renews the untracked permits taken as other agents (#20)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const renews = async (agentId: string) => {
    const lease = async () => (await c.request("pending", { agentId })).held[0].leaseDeadline!;
    const before = await lease();
    call.beat();
    await until(`the lease of ${agentId} is renewed`, async () => (await lease()) > before, 5_000, 20);
  };

  const { permit_token } = await call("acquire", { op_key: "o", reason: "test" });
  await call("mark_started", { permit_token });
  await renews("ses_1");
  const queued = await c.request("acquire", { agentId: "claimed", opKey: "k", reason: "test" });
  await call("release", { permit_token });
  const [offer] = (await c.request("pending", { agentId: queued.entry.agentId })).offers;
  const claimed = await call("claim", { offer_token: offer.offerToken, agent_id: "claimed" });
  await c.request("mark_started", { permitToken: claimed.permit_token });
  await renews("claimed");
  await call("release", { permit_token: claimed.permit_token });

  const { entry } = await c.request("acquire", { agentId: "marked", opKey: "k", reason: "test" });
  await call("mark_started", { permit_token: entry.permitToken });
  await renews("marked");
});
