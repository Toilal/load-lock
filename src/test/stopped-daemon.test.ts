/**
 * A daemon that is stopped stays so while sessions open and compact (#156), and
 * is up from the first tool call on, with the wakeups. Hermes: hermes-sessions.test.ts.
 */
import { type CleanupScope, cliMainPath, daemonEnv, daemonsIn, delay, onCleanup, runNode, tempDir, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { LLClient, NO_DAEMON_BRIEF } from "../shared/client.js";

/** A state dir that no daemon has served yet. */
function noDaemon(t: CleanupScope) {
  const dir = tempDir("ll-stopped-", t);
  const sock = join(dir, "daemon.sock");
  return {
    dir,
    sock,
    env: daemonEnv(dir),
    /** What another agent asks, of a daemon that runs. */
    other: () => {
      const c = new LLClient({ socket: sock, stateDir: dir, spawnDaemon: false });
      onCleanup(t, () => c.close());
      return c;
    },
    /** Longer than a client or a hook takes to start a daemon. */
    async staysStopped() {
      await delay(1_500);
      assert.deepEqual(daemonsIn([dir]), []);
      assert.equal(existsSync(join(dir, "daemon.log")), false);
    },
  };
}

type Env = Record<string, string>;
const hook = (env: Env, name: string, input: Record<string, unknown>) =>
  runNode([cliMainPath, "hook", ...name.split(" ")], { env, input: JSON.stringify({ session_id: "s1", ...input }) });

const callMcp = async (c: Awaited<ReturnType<typeof connectMcp>>, name: string, args: Record<string, unknown> = {}) =>
  JSON.parse(((await c.callTool({ name, arguments: args })).content as { text: string }[])[0].text);

test("hooks: the start of a session and a compaction start no daemon, and say what does (#156)", async (t) => {
  const s = noDaemon(t);
  const firings = ["claude-code session-start", "codex session-start", "codex subagent-start"].flatMap((name) => ["startup", "compact"].map((source) => ({ name, source })));
  await Promise.all(
    firings.map(async ({ name, source }) => {
      const { code, stdout, stderr } = await hook(s.env, name, { source, cwd: s.dir });
      assert.deepEqual([code, stderr], [0, ""], `${name} ${source}`);
      assert.ok(stdout.startsWith("# load-lock: machine-wide heavy-work budget"), name);
      assert.ok(stdout.endsWith(`\n\n${NO_DAEMON_BRIEF}\n`), stdout);
    }),
  );
  await s.staysStopped();
});

test("claude-code: a session opened without a daemon starts one with its first tool call, and is woken for its offer (#156)", async (t) => {
  const s = noDaemon(t);
  const watch = (hook_event_name: string) => hook({ ...s.env, LOAD_LOCK_AWAIT_MS: "20000" }, "claude-code await-offer", { hook_event_name, cwd: s.dir });
  const [mcp, atStart] = await Promise.all([connectMcp(t, s, { CLAUDE_CODE_SESSION_ID: "s1" }), watch("SessionStart")]);
  assert.deepEqual([atStart.code, atStart.stderr], [0, ""]);
  assert.ok((await mcp.listTools()).tools.length > 0);
  await s.staysStopped();

  const held = await callMcp(mcp, "acquire", { reason: "test", op_key: "held" });
  assert.equal(held.state, "granted");
  assert.equal(daemonsIn([s.dir]).length, 1);
  const waiting = await callMcp(mcp, "acquire", { reason: "test", op_key: "waiting" });
  assert.equal(waiting.state, "queued");
  const watcher = watch("PostToolUse");
  await s.other().request("release", { permitToken: held.permit_token });
  const { code, stderr } = await watcher;
  assert.equal(code, 2, stderr);
  assert.ok(stderr.includes(waiting.request_id), stderr);
});

test("mcp: a server started without a daemon tells of the offers from its first tool call on (#156)", async (t) => {
  const s = noDaemon(t);
  const mcp = await connectMcp(t, s);
  await s.staysStopped();

  const held = await callMcp(mcp, "acquire", { reason: "test", op_key: "held" });
  for (const op_key of ["first", "second"]) assert.equal((await callMcp(mcp, "acquire", { reason: "test", op_key })).state, "queued");
  const turn = callMcp(mcp, "wait_for_turn", { timeout_ms: 20_000 });
  await s.other().request("release", { permitToken: held.permit_token });
  const { state, permit_token } = await turn;
  assert.equal(state, "granted");
  await s.other().request("release", { permitToken: permit_token });
  assert.deepEqual((await callMcp(mcp, "status")).offers.map((offer: { opKey: string }) => offer.opKey), ["second"]);
});

test("opencode: a plugin loaded without a daemon starts one with the first tool call, and wakes the session from then on (#156)", async (t) => {
  const s = noDaemon(t);
  const call = await openCodeTools(t, s, "0");
  for (const when of ["the first model call", "one after a compaction"]) assert.ok((await call.context()).includes(NO_DAEMON_BRIEF), when);
  await delay(500); // the next attempt to subscribe is then 1.75 s away
  await s.staysStopped();

  const held = await call("acquire", { reason: "test", op_key: "held" });
  assert.equal(held.state, "granted");
  assert.equal(daemonsIn([s.dir]).length, 1);
  const waiting = await call("acquire", { reason: "test", op_key: "waiting" });
  await s.other().request("release", { permitToken: held.permit_token });
  await until("the session is woken", () => call.wakeups.length > 0, 8_000);
  assert.ok(call.wakeups[0].includes(waiting.request_id), call.wakeups[0]);
});
