/**
 * The OpenCode plugin's tools, run against a real daemon through the plugin
 * API surface OpenCode gives it.
 */
import { onCleanup, setEnv, startDaemon, tempDir } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../adapters/opencode/plugin.js";

type Execute = (input: unknown, context: unknown) => Promise<{ content: { text: string }[] }>;

test("opencode: configure maps snake_case changes as MCP does", async (t) => {
  const d = await startDaemon(t);
  setEnv({ LOAD_LOCK_STATE_DIR: d.dir, LOAD_LOCK_SOCKET: d.sock, LOAD_LOCK_NO_SPAWN: "1", TMPDIR: tempDir("ll-oc-", t) }, t);

  const tools = new Map<string, Execute>();
  const ctx = {
    location: { directory: d.dir },
    tool: {
      transform: (edit: (editor: unknown) => void) =>
        edit({ namespace: () => {}, add: (tool: { name: string; execute: Execute }) => tools.set(tool.name, tool.execute) }),
    },
    session: { hook: async () => {}, synthetic: async () => {} },
    skill: { transform: () => {} },
  };
  const dispose = await (plugin as any).setup(ctx);
  onCleanup(t, () => dispose());

  const call = async (name: string, input: unknown = {}) =>
    JSON.parse((await tools.get(name)!(input, { sessionID: "ses_1" })).content[0].text);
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
