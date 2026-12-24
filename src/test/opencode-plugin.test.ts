/**
 * The OpenCode plugin's tools, run against a real daemon through the plugin
 * API surface OpenCode gives it.
 */
import { startDaemon } from "./testutil.js";
import { openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { acquireNextAction } from "../shared/next-action.js";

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

test("opencode: acquire with subscribe_if_busy: false on a busy pool is denied, without advice to rejoin", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  await call("acquire", { reason: "build", op_key: "hold" });
  const denied = await call("acquire", { reason: "tests", op_key: "K", subscribe_if_busy: false });
  assert.equal(denied.state, "denied");
  assert.equal(denied.next_action, acquireNextAction("denied"));
  assert.doesNotMatch(JSON.stringify(denied), /rejoin/);
  assert.deepEqual((await call("status")).pools[0].queue, []);
});
