/**
 * Hook contract tests: `load-lock hook <harness> <event>` invoked exactly the
 * way Claude Code / Codex invoke hooks (harness JSON on stdin), against a real
 * daemon with real offers outstanding.
 */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, delay, inOtherHarness, onCleanup, probe, runNode, startDaemon, startStoredPoolDaemon, STORED_POOL, STORED_POOL_BRIEF, tempDir, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Socket } from "node:net";
import { mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { connectMcp } from "./surfaces.js";
import { sessionIdentity } from "../shared/identity.js";

const POLICY_MARK = "# load-lock: machine-wide heavy-work budget";

function runHook(d: DaemonHandle, args: string[], input?: Record<string, unknown>, env?: Record<string, string>) {
  return runNode([cliMainPath, "hook", ...args], {
    env: { ...d.env, ...env },
    input: input === undefined ? "" : JSON.stringify(input),
  });
}

/** The agent of the MCP server and CLI of a harness that exports no session id: this process is the harness. */
const processAgent = sessionIdentity({ env: {}, startPid: process.pid, fallback: "no-harness-process" }).id;

/** The agent a session acquires under, as its hooks derive it. */
const agentOf = (harness: string, sessionId: string) => (harness === "claude-code" ? `claude-code:${sessionId}` : processAgent);

/** What a watcher of a Claude Code session holds its key under. */
const watcherKey = (sessionId: string) => (processAgent === "no-harness-process" ? sessionId : processAgent);

const stopInput = (harness: string, sessionId: string | undefined, cwd: string) =>
  harness === "cursor" ? { conversation_id: sessionId, workspace_roots: [cwd], loop_count: 0 } : { session_id: sessionId, cwd };

/** Set up: A holds, B queued with cwd; release A so B has an outstanding offer. */
async function outstandingOffer(d: DaemonHandle, cwd: string, agentId: string) {
  const c = d.client();
  await c.connect();
  await c.request("acquire", { agentId: "hook-holder", opKey: "h1", reason: "holding" });
  await c.request("acquire", { agentId, opKey: "w1", reason: "waiting", cwd });
  await c.request("release", { permitToken: (await c.request("pending", { agentId: "hook-holder" })).held[0].permitToken });
  const offers = (await c.request("offers_for_cwd", { cwd })) as any;
  c.close();
  return offers.offers[0];
}

test("hooks: session-start events print the policy brief + machine state", async (t) => {
  const d = await startDaemon(t);
  try {
    for (const ev of [
      ["claude-code", "session-start"],
      ["codex", "session-start"],
      ["codex", "subagent-start"],
    ]) {
      const r = await runHook(d, ev, { session_id: "s1", cwd: "/tmp", source: "startup" });
      assert.equal(r.code, 0, `${ev.join("/")} exits 0`);
      assert.ok(r.stdout.startsWith(POLICY_MARK), `${ev.join("/")} emits the policy brief as stdout context`);
      assert.ok(r.stdout.includes("effective core"), "includes machine awareness line");
      assert.equal(r.stderr, "");
    }
  } finally {
    await d.stop();
  }
});

test("hooks: claude-code stop with a matching offer -> decision block carrying the offer token", async (t) => {
  const d = await startDaemon(t);
  try {
    const cwd = tempDir("ll-hook-wt-", t);
    const offer = await outstandingOffer(d, cwd, "claude-code:s1");
    assert.ok(offer?.offerToken, "waiter has an outstanding offer");

    const r = await runHook(d, ["claude-code", "stop"], { session_id: "s1", cwd });
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, "block", "Stop hook continues the session");
    assert.ok(out.reason.includes(offer.offerToken), "reason tells the agent which offer_token to claim");
    assert.ok(out.reason.includes("claim"), "reason instructs claiming");
    assert.ok(out.reason.includes(`reserved for you (request ${offer.requestId}`));
    // issue #55: tool names differ per wiring (loose MCP vs plugin-bundled)
    assert.ok(out.reason.includes("load-lock claim tool"), "reason names the claim tool neutrally");
    assert.ok(!out.reason.includes("mcp__"), "reason hard-codes no MCP tool prefix");

    // stop_hook_active: never loop
    const quiet = await runHook(d, ["claude-code", "stop"], { session_id: "s1", cwd, stop_hook_active: true });
    assert.equal(quiet.code, 0);
    assert.equal(quiet.stdout, "", "already-continued stops are silent");

  } finally {
    await d.stop();
  }
});

test("hooks: codex stop behaves the same (decision block JSON)", async (t) => {
  const d = await startDaemon(t);
  try {
    const cwd = tempDir("ll-hook-wt-", t);
    const offer = await outstandingOffer(d, cwd, processAgent);
    assert.ok(offer?.offerToken);
    const r = await runHook(d, ["codex", "stop"], { session_id: "s1", cwd, stop_hook_active: false });
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, "block");
    assert.ok(out.reason.includes(offer.offerToken));
  } finally {
    await d.stop();
  }
});

test("hooks: cursor stop with a matching offer -> followup_message carrying the offer token", async (t) => {
  const d = await startDaemon(t);
  try {
    const cwd = tempDir("ll-hook-wt-", t);
    const offer = await outstandingOffer(d, cwd, processAgent);
    assert.ok(offer?.offerToken, "waiter has an outstanding offer");

    // Cursor hooks v1 input: workspace_roots (no cwd), loop_count, status.
    const r = await runHook(d, ["cursor", "stop"], {
      conversation_id: "c1",
      hook_event_name: "stop",
      workspace_roots: [cwd],
      loop_count: 0,
      status: "completed",
    });
    assert.equal(r.code, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(typeof out.followup_message, "string", "Cursor Stop continues via followup_message");
    assert.ok(out.followup_message.includes(offer.offerToken), "message tells the agent which offer_token to claim");
    assert.ok(out.followup_message.includes("claim"), "message instructs claiming");
    assert.ok(out.followup_message.includes(offer.requestId));
    assert.ok(!out.followup_message.includes("mcp__"), "message hard-codes no MCP tool prefix");
    assert.equal(out.decision, undefined, "Cursor does not use the Claude/Codex decision shape");

    // loop_count > 0: never chain followups (Cursor's loop guard)
    const quiet = await runHook(d, ["cursor", "stop"], {
      conversation_id: "c1",
      workspace_roots: [cwd],
      loop_count: 1,
      status: "completed",
    });
    assert.equal(quiet.code, 0);
    assert.equal(quiet.stdout, "", "already-continued stops are silent");

    // empty stdin (missing/blank payload) must not break the hook
    const blank = await runHook(d, ["cursor", "stop"]);
    assert.equal(blank.code, 0);
    assert.equal(blank.stdout, "");
  } finally {
    await d.stop();
  }
});

test("hooks: claude-code await-offer wakes (exit 2 + stderr, no token leak) on offer", async (t) => {
  const d = await startDaemon(t);
  try {
    const cwd = tempDir("ll-hook-wt-", t);
    const c = d.client();
    await c.connect();
    // holder + waiter, offer NOT yet delivered
    await c.request("acquire", { agentId: "hook-holder2", opKey: "h2", reason: "holding" });
    await c.request("acquire", { agentId: "claude-code:s1", opKey: "w2", reason: "waiting", cwd });

    const awaiting = runHook(d, ["claude-code", "await-offer"], { session_id: "s1", cwd }, { LOAD_LOCK_AWAIT_MS: "8000" });
    await delay(400);
    // release the holder -> offer created for the waiter in `cwd`
    const held = (await c.request("pending", { agentId: "hook-holder2" })) as any;
    await c.request("release", { permitToken: held.held[0].permitToken });
    const r = await awaiting;

    assert.equal(r.code, 2, "asyncRewake contract: exit code 2 wakes Claude");
    assert.ok(r.stderr.includes("claim"), "stderr explains how to claim");
    assert.ok(r.stderr.includes("load-lock claim tool"), "stderr names the claim tool neutrally");
    assert.ok(!r.stderr.includes("mcp__"), "stderr hard-codes no MCP tool prefix");
    assert.ok(!r.stderr.includes("off_"), "the offer token itself is NOT in stderr (session must claim via pending)");
    assert.equal(r.stdout, "");

    // timeout path: no offer in window -> exit 0, silent
    const [{ offerToken }] = (await c.request("pending", { agentId: "claude-code:s1" })).offers;
    await c.request("claim", { offerToken, agentId: "claude-code:s1" });
    await c.request("acquire", { agentId: "claude-code:s1", opKey: "w3", reason: "waiting", cwd });
    const idle = await runHook(d, ["claude-code", "await-offer"], { session_id: "s1", cwd }, { LOAD_LOCK_AWAIT_MS: "500" });
    assert.equal(idle.code, 0);
    assert.equal(idle.stderr, "");
  } finally {
    await d.stop();
  }
});

test("hooks: the session-start brief names a pool only when its name has the form of new ones", async (t) => {
  const d = await startStoredPoolDaemon(t);
  for (const harness of ["claude-code", "codex"]) {
    const { stdout } = await runHook(d, [harness, "session-start"], { session_id: "s1", cwd: "/tmp", source: "startup" });
    assert.ok(stdout.includes(STORED_POOL_BRIEF), stdout);
    assert.ok(!stdout.includes(STORED_POOL), stdout);
  }
});

test("hooks: a wakeup message carries no text of the request, only the ids the daemon gave it", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const cwd = tempDir("ll-hook-wt-", t);
  const { config } = await c.request("get_config", {});
  await c.request("configure", { expectedVersion: config.version, changes: { pools: { "pool-text": { capacity: 1, create: true } } }, reason: "test", author: "test" });
  const holder = await c.request("acquire", { pool: "pool-text", agentId: "holder", opKey: "h", reason: "holding" });
  const texts = { opKey: "op-key-text", reason: "reason-text", agentLabel: "label-text" };
  const { entry } = await c.request("acquire", { pool: "pool-text", agentId: "someone", cwd, ...texts });

  const watching = runHook(d, ["claude-code", "await-offer"], { cwd }, { LOAD_LOCK_AWAIT_MS: "8000" });
  await delay(1_000);
  await c.request("release", { permitToken: holder.entry.permitToken });
  const messages = [(await watching).stderr];
  for (const harness of ["claude-code", "codex", "cursor"]) {
    const { reason, followup_message } = JSON.parse((await runHook(d, [harness, "stop"], stopInput(harness, undefined, cwd))).stdout);
    messages.push(reason ?? followup_message);
  }
  for (const message of messages) {
    assert.ok(message.includes(entry.requestId), message);
    for (const text of ["pool-text", ...Object.values(texts)]) assert.ok(!message.includes(text), message);
  }
});

// ------------------------------------------------- whose offer it is (#11)

test("hooks: of two sessions sharing a cwd, only the one offered capacity is told by its Stop hook", async (t) => {
  const cwd = tempDir("ll-hook-wt-", t);
  for (const [harness, mine, other] of [
    ["claude-code", "mine", "other"],
    ["codex", "mine", undefined],
    ["cursor", "mine", undefined],
  ] as const) {
    if (other === undefined && processAgent === "no-harness-process") continue;
    const d = await startDaemon(t);
    const stop = (sessionId: string) => runHook(d, [harness, "stop"], stopInput(harness, sessionId, cwd));
    const agent = other === undefined ? "proc:1:1" : agentOf(harness, other);
    const others = await outstandingOffer(d, cwd, agent);
    assert.ok(others.offerToken);
    assert.equal((await stop(mine)).stdout, "", `${harness}: another session's offer is not delivered`);
    if (other) assert.ok((await stop(other)).stdout.includes(others.offerToken), `${harness}: its owner gets it`);

    const c = d.client();
    onCleanup(t, () => c.close());
    await c.request("acquire", { agentId: agentOf(harness, mine), opKey: "w2", reason: "waiting", cwd: join(cwd, "packages", "api") });
    await c.request("decline", { offerToken: others.offerToken });
    const [own] = (await c.request("pending", { agentId: agentOf(harness, mine) })).offers;
    assert.ok((await stop(mine)).stdout.includes(own.offerToken), `${harness}: its own offer is, whatever the cwd of the request`);
  }
});

test("hooks: of two sessions sharing a cwd, only the one offered capacity is woken by await-offer", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const cwd = tempDir("ll-hook-wt-", t);
  const holder = await c.request("acquire", { agentId: "holder", opKey: "h", reason: "holding" });
  await c.request("acquire", { agentId: "claude-code:mine", opKey: "w", reason: "waiting", cwd });
  const argv = [cliMainPath, "hook", "claude-code", "await-offer"];
  const watch = (session_id: string, args: string[]) =>
    runNode(args, { env: { ...d.env, LOAD_LOCK_AWAIT_MS: "8000" }, input: JSON.stringify({ session_id, cwd }) });
  const watching = Promise.all([watch("mine", argv), watch("other", inOtherHarness(argv))]);
  await delay(1_000);
  await c.request("release", { permitToken: holder.entry.permitToken });
  const [mine, other] = await watching;
  assert.equal(mine.code, 2);
  assert.match(mine.stderr, /reserved for your request/);
  assert.deepEqual([other.code, other.stderr], [0, ""]);
});

test("hooks: a session whose MCP server has another agent id is told of its offers", { skip: processAgent === "no-harness-process" && "no process to go by" }, async (t) => {
  const cwd = tempDir("ll-hook-wt-", t);
  for (const [harness, mcpEnv, hookEnv] of [
    ["claude-code", { CLAUDE_CODE_SESSION_ID: "before-clear" }, {}],
    ["claude-code", {}, {}],
    ["codex", {}, { LOAD_LOCK_AGENT: "me" }],
    ["codex", {}, { CLAUDE_CODE_SESSION_ID: "outer" }],
  ] as [string, Record<string, string>, Record<string, string>][]) {
    const what = `${harness}, MCP server ${JSON.stringify(mcpEnv)}, hook ${JSON.stringify(hookEnv)}`;
    const d = await startDaemon(t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const holder = await c.request("acquire", { agentId: "holder", opKey: "h", reason: "holding" });
    const mcp = await connectMcp(t, d, mcpEnv);
    await mcp.callTool({ name: "acquire", arguments: { reason: "build", op_key: "w" } });
    const { pools } = await c.request("status");
    const input = JSON.stringify(stopInput(harness, "now", process.cwd()));
    const env = { ...d.env, ...hookEnv };
    const watching = harness === "claude-code" && runHook(d, [harness, "await-offer"], { session_id: "now", cwd }, { LOAD_LOCK_AWAIT_MS: "8000" });
    await delay(1_000);
    await c.request("release", { permitToken: holder.entry.permitToken });
    if (watching) assert.equal((await watching).code, 2, what);

    const [offer] = (await c.request("pending", { agentId: pools[0].queue[0].agentId })).offers;
    const other = await runNode(inOtherHarness([cliMainPath, "hook", harness, "stop"]), { env, input });
    assert.deepEqual([other.code, other.stdout], [0, ""], `${what}: silent in another harness process`);
    const own = await runNode([cliMainPath, "hook", harness, "stop"], { env, input });
    assert.equal(own.stdout.includes(offer.offerToken), !watching, `${what}: told once`);
    const claimed = await mcp.callTool({ name: "claim", arguments: { offer_token: offer.offerToken } });
    assert.equal(claimed.isError, undefined, what);
  }
});

// ------------------------------------------------------------ session ends

const endSession = (d: DaemonHandle, session_id: string, env?: Record<string, string>) =>
  runHook(d, ["claude-code", "session-end"], { session_id, cwd: "/tmp", hook_event_name: "SessionEnd", reason: "other" }, env);

test("hooks: claude-code session-end cancels the queued, offered and paused requests of its session, and no permit", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = (agentId: string, opKey: string) => c.request("acquire", { agentId, opKey, reason: "test" });
  await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 2 } } }, reason: "test", author: "test" });
  const held = await acquire("claude-code:ends", "held");
  const other = await acquire("holder", "h");
  await acquire("claude-code:ends", "paused");
  await acquire("claude-code:ends", "offered");
  await acquire("claude-code:ends", "queued");
  await acquire("claude-code:stays", "queued");
  await c.request("release", { permitToken: other.entry.permitToken });
  const mine = () => c.request("pending", { agentId: "claude-code:ends" });
  await c.request("decline", { offerToken: (await mine()).offers[0].offerToken });
  const before = await mine();
  assert.deepEqual([before.offers, before.queue, before.paused, before.held].map((l) => l.length), [1, 1, 1, 1]);

  const r = await endSession(d, "ends", { LOAD_LOCK_AGENT: "shared" });
  assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""]);
  const after = await mine();
  assert.deepEqual([after.offers, after.queue, after.paused], [[], [], []]);
  assert.deepEqual(after.held.map((e: any) => e.requestId), [held.entry.requestId]);
  assert.equal((await c.request("pending", { agentId: "claude-code:stays" })).offers.length, 1, "the capacity went to the next session");
});

test("hooks: claude-code session-end cancels what the MCP server of its process waits for, and nothing under an id sessions may share", async (t) => {
  if (processAgent === "no-harness-process") return;
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.request("acquire", { agentId: "holder", opKey: "h", reason: "test" });
  const mcp = await connectMcp(t, d, { CLAUDE_CODE_SESSION_ID: "before-clear" });
  await mcp.callTool({ name: "acquire", arguments: { reason: "build", op_key: "w" } });
  await c.request("acquire", { agentId: "shared", opKey: "w", reason: "test" });
  await endSession(d, "now", { LOAD_LOCK_AGENT: "shared" });
  assert.deepEqual((await c.request("status")).pools[0].queue.map((e: any) => e.agentId), ["shared"]);
});

test("hooks: claude-code session-end leaves what another harness process waits for under the same session id", async (t) => {
  if (processAgent === "no-harness-process") return;
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = (opKey: string, harness?: string) => c.request("acquire", { agentId: "claude-code:s1", harness, opKey, reason: "test" });
  await c.request("acquire", { agentId: "holder", opKey: "h", reason: "test" });
  await acquire("here", processAgent);
  await acquire("elsewhere", "proc:1:1");
  await acquire("unknown");
  await endSession(d, "s1");
  assert.deepEqual((await c.request("status")).pools[0].queue.map((e: any) => e.opKey), ["elsewhere"]);
});

test("hooks: claude-code session-end gives up within its time when the daemon is slow to answer", async (t) => {
  const dir = tempDir("ll-hook-slow-", t);
  const env = daemonEnv(dir);
  const methods: string[] = [];
  let connectedFor = Infinity;
  const server = createServer((socket) => {
    const connectedAt = Date.now();
    socket.on("close", () => (connectedFor = Date.now() - connectedAt));
    onCleanup(t, () => socket.destroy());
    socket.on("data", (line) => {
      const { id, method } = JSON.parse(String(line).split("\n")[0]);
      methods.push(method);
      const requests = { offers: [], queue: [{ requestId: "r" }], paused: [], held: [] };
      if (method === "pending") setTimeout(() => socket.write(JSON.stringify({ id, ok: true, result: requests }) + "\n"), 900);
    });
  });
  await new Promise<void>((resolve) => server.listen(env.LOAD_LOCK_SOCKET, resolve));
  onCleanup(t, () => server.close());
  const r = await runNode([cliMainPath, "hook", "claude-code", "session-end"], { env, input: JSON.stringify({ session_id: "s1" }) });
  assert.deepEqual([r.code, r.stdout, r.stderr, methods], [0, "", "", ["pending", "cancel"]]);
  await until("its connection is closed", () => connectedFor < Infinity);
  assert.ok(connectedFor < 1_500, `one second for both answers, not for each: ${connectedFor} ms`);
});

test("hooks: claude-code session-end without a session id or a daemon does nothing, starts none, and exits 0", async (t) => {
  const d = await startDaemon(t);
  const noId = await runHook(d, ["claude-code", "session-end"], { cwd: "/tmp" });
  assert.deepEqual([noId.code, noId.stdout, noId.stderr], [0, "", ""]);
  await d.stop();
  const down = await endSession(d, "s1");
  assert.deepEqual([down.code, down.stdout, down.stderr], [0, "", ""]);
  assert.equal(await probe(d.sock), false);
});

const HOOKS = ["claude-code session-start", "codex session-start", "codex subagent-start", "claude-code stop", "codex stop", "cursor stop", "claude-code session-end", "claude-code await-offer", "claude-code tell-queued", "claude-code check-command", "codex check-command", "hermes check-command"];

test("hooks: with no daemon to reach, and whatever is on stdin, each exits 0 and says what the session needs, or nothing", async (t) => {
  const dir = tempDir("ll-hook-down-", t);
  const env = daemonEnv(dir);
  for (const hook of HOOKS) {
    const starts = /-start$/.test(hook);
    for (const input of [JSON.stringify({ session_id: "s1", conversation_id: "s1", cwd: dir, workspace_roots: [dir] }), "{ not JSON", "null", ""]) {
      const r = await runNode([cliMainPath, "hook", ...hook.split(" ")], { env: starts ? { ...env, LOAD_LOCK_NO_SPAWN: "1" } : env, input });
      assert.deepEqual([r.code, r.stderr], [0, ""], `${hook}, stdin: ${input}`);
      if (starts) {
        assert.ok(r.stdout.startsWith(POLICY_MARK), hook);
        assert.match(r.stdout, /load-lock daemon is not reachable right now: .*auto-spawn is disabled[^]*Each load-lock tool call tries again\./, hook);
      } else assert.equal(r.stdout, "", hook);
    }
  }
  assert.equal(await probe(env.LOAD_LOCK_SOCKET), false, "none of them started a daemon");
});

test("hooks: a call without a known harness and event exits 0 and prints nothing", async (t) => {
  const d = await startDaemon(t);
  for (const args of [[], ["claude-code"], ["claude-code", "no-such-event"], ["no-such-harness", "stop"], ["cursor", "session-start"]]) {
    const r = await runHook(d, args, { session_id: "s1" });
    assert.deepEqual([r.code, r.stdout, r.stderr], [0, "", ""], args.join(" "));
  }
});

test("hooks: codex and cursor, one process for several projects: only the offers of the hook's workspace are told", async (t) => {
  const base = tempDir("ll-hook-wt-", t);
  const repo = join(base, "repo");
  for (const harness of ["codex", "cursor"]) {
    const d = await startDaemon(t);
    const offer = await outstandingOffer(d, repo, processAgent);
    const stop = async (cwd: string) => (await runHook(d, [harness, "stop"], stopInput(harness, "s1", cwd))).stdout;
    for (const elsewhere of [join(base, "repo-b"), join(base, "..repo")]) assert.equal(await stop(elsewhere), "", `${harness}: ${elsewhere}`);
    if (processAgent !== "no-harness-process") assert.ok((await stop(join(repo, "packages", "api"))).includes(offer.offerToken), `${harness}: a folder of it`);
  }
  const d = await startDaemon(t);
  const offer = await outstandingOffer(d, repo, "claude-code:s1");
  const claude = await runHook(d, ["claude-code", "stop"], stopInput("claude-code", "s1", join(base, "repo-b")));
  assert.ok(claude.stdout.includes(offer.offerToken), "a Claude Code process has one session, wherever it works");
});

test("hooks: a session with two offers is told of the second at its next stop", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const { config } = await c.request("get_config");
  const capacity = (n: number, expectedVersion: number) =>
    c.request("configure", { expectedVersion, changes: { pools: { heavy: { capacity: n } } }, reason: "test", author: "test" });
  await c.request("acquire", { agentId: "holder", opKey: "h", reason: "holding" });
  for (const opKey of ["w1", "w2"]) await c.request("acquire", { agentId: "claude-code:s1", opKey, reason: "waiting", cwd });
  await capacity(3, config.version);
  const { offers } = await c.request("pending", { agentId: "claude-code:s1" });
  const told: string[] = [];
  for (let i = 0; i < 3; i++) told.push((await runHook(d, ["claude-code", "stop"], { session_id: "s1", cwd })).stdout);
  assert.equal(offers.length, 2);
  assert.ok(told[0].includes(offers[0].offerToken), told[0]);
  assert.ok(told[1].includes(offers[1].offerToken), told[1]);
  assert.equal(told[2], "", "each once");
});

test("hooks: without a session id, offers are matched by cwd", async (t) => {
  const cwd = tempDir("ll-hook-wt-", t);
  const elsewhere = tempDir("ll-hook-wt-", t);
  const d = await startDaemon(t);
  const offer = await outstandingOffer(d, cwd, "someone");
  for (const harness of ["claude-code", "codex", "cursor"]) {
    const stop = (where: string) => runHook(d, [harness, "stop"], stopInput(harness, undefined, where));
    const { stdout } = await stop(cwd);
    assert.ok(stdout.includes(offer.offerToken), harness);
    assert.match(stdout, /a request from this directory .*unless it is another agent's/, harness);
    assert.equal((await stop(elsewhere)).stdout, "", `${harness}: another cwd`);
  }

  const c = d.client();
  onCleanup(t, () => c.close());
  const watch = (where: string, ms: string) => runHook(d, ["claude-code", "await-offer"], { cwd: where }, { LOAD_LOCK_AWAIT_MS: ms });
  await c.request("acquire", { agentId: "another", opKey: "w", reason: "waiting", cwd });
  const watching = Promise.all([watch(cwd, "8000"), watch(elsewhere, "2500")]);
  await delay(1_000);
  await c.request("decline", { offerToken: offer.offerToken });
  const [here, there] = await watching;
  assert.equal(here.code, 2);
  assert.match(here.stderr, /from this directory/);
  assert.equal(there.code, 0);
});

/** A workspace, its path with the links resolved, and a link to it. */
function linkedWorkspace(t: CleanupScope) {
  const base = realpathSync(tempDir("ll-hook-wt-", t));
  const [real, link, other] = ["real", "link", "other"].map((name) => join(base, name));
  for (const dir of [real, other]) mkdirSync(dir);
  symlinkSync(real, link);
  return { real, link, other };
}

test("hooks: a workspace opened through a link has the offers of the resolved one, and no others (#203)", async (t) => {
  const { real, link, other } = linkedWorkspace(t);
  for (const harness of ["codex", "cursor"]) {
    const d = await startDaemon(t);
    const stop = async (id: string | undefined, cwd: string) => (await runHook(d, [harness, "stop"], stopInput(harness, id, cwd))).stdout;
    const offer = await outstandingOffer(d, real, processAgent);
    for (const id of processAgent === "no-harness-process" ? [undefined] : ["s1", undefined]) {
      assert.equal(await stop(id, other), "", `${harness}, session ${id}: another workspace`);
      assert.ok((await stop(id, link)).includes(offer.offerToken), `${harness}, session ${id}: the link`);
    }

    const d2 = await startDaemon(t);
    const recorded = await outstandingOffer(d2, link, processAgent);
    const { stdout } = await runHook(d2, [harness, "stop"], stopInput(harness, undefined, link));
    assert.ok(stdout.includes(recorded.offerToken), `${harness}: a request recorded through the link`);
  }
});

test("hooks: the offer of another session in a workspace opened through a link is not told (#203)", async (t) => {
  const { real, link } = linkedWorkspace(t);
  for (const harness of ["claude-code", "codex", "cursor"]) {
    const d = await startDaemon(t);
    await outstandingOffer(d, real, "proc:1:1");
    assert.equal((await runHook(d, [harness, "stop"], stopInput(harness, "s1", link))).stdout, "", harness);
  }
});

test("await-offer: without a session id, the watcher of a link is woken by an offer of its workspace (#203)", async (t) => {
  const { real, link, other } = linkedWorkspace(t);
  const d = await startDaemon(t);
  await outstandingOffer(d, real, "someone");
  const watch = (cwd: string, ms: string) => runHook(d, ["claude-code", "await-offer"], { cwd }, { LOAD_LOCK_AWAIT_MS: ms });
  const [here, there] = await Promise.all([watch(link, "8000"), watch(other, "2500")]);
  assert.deepEqual([here.code, there.code], [2, 0]);
  assert.match(here.stderr, /from this directory/);
});

test("hooks: of two offers recorded under two paths of a workspace, the first to expire is told (#203)", async (t) => {
  const { real, link } = linkedWorkspace(t);
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const older = await outstandingOffer(d, real, "someone");
  await delay(50);
  const { config } = await c.request("get_config");
  await c.request("acquire", { agentId: "another", opKey: "w2", reason: "waiting", cwd: link });
  await c.request("configure", { expectedVersion: config.version, changes: { pools: { heavy: { capacity: 2 } } }, reason: "test", author: "test" });
  const [newer] = (await c.request("offers_for_cwd", { cwd: link })).offers;
  assert.ok(newer.offerExpiresAt > older.offerExpiresAt);
  const { stdout } = await runHook(d, ["codex", "stop"], stopInput("codex", undefined, link));
  assert.ok(stdout.includes(older.offerToken), stdout);
});

test("hooks: a workspace that is gone is compared as given (#203)", async (t) => {
  const { real, link, other } = linkedWorkspace(t);
  rmSync(real, { recursive: true });
  for (const harness of ["codex", "cursor"]) {
    const d = await startDaemon(t);
    const offer = await outstandingOffer(d, real, processAgent);
    for (const id of [undefined, "s1"]) {
      const stop = (cwd: string) => runHook(d, [harness, "stop"], stopInput(harness, id, cwd));
      for (const elsewhere of [link, other]) {
        const { code, stdout } = await stop(elsewhere);
        assert.deepEqual([code, stdout], [0, ""], `${harness}, session ${id}: ${elsewhere}`);
      }
      const { code, stdout } = await stop(real);
      assert.equal(code, 0);
      if (id === undefined || processAgent !== "no-harness-process") assert.ok(stdout.includes(offer.offerToken), `${harness}, session ${id}`);
    }
  }
});

test("hooks: one started in a directory that was removed ends normally (#203)", async (t) => {
  const gone = join(tempDir("ll-hook-wt-", t), "gone");
  const workspace = tempDir("ll-hook-wt-", t);
  const d = await startDaemon(t);
  const offer = await outstandingOffer(d, workspace, processAgent);
  const run = (args: string[], input: object) => {
    mkdirSync(gone);
    const script = `process.chdir(${JSON.stringify(gone)}); fs.rmdirSync(${JSON.stringify(gone)}); import(${JSON.stringify(pathToFileURL(cliMainPath).href)});`;
    return runNode(["-e", script, "--", cliMainPath, "hook", ...args], { env: { ...d.env, LOAD_LOCK_AWAIT_MS: "30000" }, input: JSON.stringify(input), timeoutMs: 10_000 });
  };
  const cursor = await run(["cursor", "stop"], { workspace_roots: [workspace], loop_count: 0 });
  assert.equal(cursor.code, 0, cursor.stderr);
  assert.ok(cursor.stdout.includes(offer.offerToken));
  for (const args of [["claude-code", "stop"], ["codex", "stop"], ["cursor", "stop"], ["claude-code", "await-offer"], ["claude-code", "session-end"], ["hermes", "heavy-commands"]]) {
    const { code, stdout, stderr } = await run(args, {});
    assert.deepEqual([code, stdout, stderr], [0, "", ""], args.join(" "));
  }
  const start = await run(["codex", "session-start"], {});
  assert.equal(start.code, 0, start.stderr);
  assert.ok(start.stdout.startsWith(POLICY_MARK));
});

// ------------------------------------------------------------ dedupe (#54)
// Duplicate wiring (loose hooks + plugin, two plugins) fires every hook
// twice with the same stdin. The daemon's hook_once lets exactly one act.

test("session-start: without a daemon, the policy comes with the client's own explanation (#37)", async (t) => {
  const env = { ...daemonEnv(tempDir("ll-hook-none-", t)), LOAD_LOCK_NO_SPAWN: "1" };
  const { code, stdout } = await runHook({ env } as unknown as DaemonHandle, ["claude-code", "session-start"], { session_id: "s" });
  assert.equal(code, 0);
  assert.ok(stdout.startsWith(POLICY_MARK));
  assert.match(stdout, /not reachable right now: .*LOAD_LOCK_NO_SPAWN is set/);
  assert.doesNotMatch(stdout, /will auto-start/);
});

test("dedupe: duplicate session-start hooks inject the policy once per firing", async (t) => {
  const d = await startDaemon(t);
  try {
    for (const ev of [
      ["claude-code", "session-start"],
      ["codex", "session-start"],
      ["codex", "subagent-start"],
    ]) {
      const input = { session_id: `dup-${ev.join("-")}`, cwd: "/tmp", source: "startup" };
      const rs = await Promise.all([runHook(d, ev, input), runHook(d, ev, input)]);
      assert.deepEqual(rs.map((r) => r.code), [0, 0]);
      assert.equal(rs.filter((r) => r.stdout.startsWith(POLICY_MARK)).length, 1, `${ev.join("/")}: exactly one injection`);
      assert.equal(rs.filter((r) => r.stdout === "").length, 1, "the duplicate is silent");

      // a later compaction is a new occurrence -> injected again
      const again = await runHook(d, ev, { ...input, source: "compact" });
      assert.ok(again.stdout.startsWith(POLICY_MARK), "compact re-injects");
      // other sessions are independent
      const other = await runHook(d, ev, { ...input, session_id: `${input.session_id}-other` });
      assert.ok(other.stdout.startsWith(POLICY_MARK));
    }
    // no session id -> no dedupe possible, both act (today's behaviour)
    const rs = await Promise.all([
      runHook(d, ["claude-code", "session-start"], { cwd: "/tmp" }),
      runHook(d, ["claude-code", "session-start"], { cwd: "/tmp" }),
    ]);
    assert.ok(rs.every((r) => r.stdout.startsWith(POLICY_MARK)));
  } finally {
    await d.stop();
  }
});

test("dedupe: duplicate stop hooks deliver one continuation (claude-code, codex, cursor)", async (t) => {
  for (const [harness, input, field] of [
    ["claude-code", (cwd: string) => ({ session_id: "dup-s", cwd }), "reason"],
    ["codex", (cwd: string) => ({ session_id: "dup-s", cwd, stop_hook_active: false }), "reason"],
    ["cursor", (cwd: string) => ({ conversation_id: "dup-c", workspace_roots: [cwd], loop_count: 0 }), "followup_message"],
  ] as const) {
    const d = await startDaemon(t);
    try {
      const cwd = tempDir("ll-hook-wt-", t);
      const offer = await outstandingOffer(d, cwd, agentOf(harness, "dup-s"));
      const rs = await Promise.all([runHook(d, [harness, "stop"], input(cwd)), runHook(d, [harness, "stop"], input(cwd))]);
      assert.deepEqual(rs.map((r) => r.code), [0, 0]);
      const delivered = rs.filter((r) => r.stdout !== "");
      assert.equal(delivered.length, 1, `${harness}: exactly one continuation`);
      assert.ok(JSON.parse(delivered[0].stdout)[field].includes(offer.offerToken));
    } finally {
      await d.stop();
    }
  }
});

test("dedupe: duplicate await-offer watchers -> one live watcher; key freed when it exits", async (t) => {
  const d = await startDaemon(t);
  try {
    const cwd = tempDir("ll-hook-wt-", t);
    const c = d.client();
    await c.connect();
    await c.request("acquire", { agentId: "dup-holder", opKey: "h", reason: "holding" });
    await c.request("acquire", { agentId: "claude-code:dup-w", opKey: "w", reason: "waiting", cwd });

    const env = { LOAD_LOCK_AWAIT_MS: "8000" };
    const a = runHook(d, ["claude-code", "await-offer"], { session_id: "dup-w", cwd }, env);
    const b = runHook(d, ["claude-code", "await-offer"], { session_id: "dup-w", cwd }, env);
    // the loser exits at once, silently, while the winner keeps watching
    const loser = await Promise.race([a, b]);
    assert.equal(loser.code, 0);
    assert.equal(loser.stderr, "");

    const held = (await c.request("pending", { agentId: "dup-holder" })) as any;
    await c.request("release", { permitToken: held.held[0].permitToken });
    const rs = await Promise.all([a, b]);
    assert.deepEqual(rs.map((r) => r.code).sort(), [0, 2], "exactly one watcher woke the session");

    // the winner exited -> its connection closed -> the key is free again
    const next = await runHook(d, ["claude-code", "await-offer"], { session_id: "dup-w", cwd }, { LOAD_LOCK_AWAIT_MS: "600" });
    assert.equal(next.code, 0, "the offer still there was told");
    await until("the watchers' hold is released", async () => {
      const r = (await c.request("hook_once", { harness: "claude-code", sessionId: watcherKey("dup-w"), event: "await-offer", hold: true })) as any;
      return r.first === true;
    });
    c.close();
  } finally {
    await d.stop();
  }
});

test("dedupe: hook_once TTL keys expire; params are validated", async (t) => {
  const d = await startDaemon(t);
  try {
    const c = d.client();
    await c.connect();
    const k = { harness: "codex", sessionId: "ttl", event: "stop", occurrence: "o1", ttlMs: 1000 };
    assert.equal(((await c.request("hook_once", k)) as any).first, true);
    assert.equal(((await c.request("hook_once", k)) as any).first, false);
    assert.equal(((await c.request("hook_once", { ...k, occurrence: "o2" })) as any).first, true, "occurrence is part of the key");
    await delay(1100);
    assert.equal(((await c.request("hook_once", k)) as any).first, true, "expired keys can be claimed again");
    await assert.rejects(c.request("hook_once", { harness: "codex", event: "stop" }), /sessionId/);
    c.close();
  } finally {
    await d.stop();
  }
});

/**
 * A daemon predating hook_once: answers `unknown method` for it, serves one
 * pending offer and pushes one `offered` event to watchers.
 */
async function oldDaemon(cwd: string, t: CleanupScope) {
  const dir = tempDir("ll-old-daemon-", t);
  const sock = join(dir, "daemon.sock");
  const entry = { requestId: "req_old", pool: "heavy", opKey: "w", reason: "waiting", cwd, offerToken: "off_old", offerExpiresAt: Date.now() + 30_000 };
  const seen: string[] = [];
  const server = createServer((s: Socket) => {
    let buf = "";
    s.on("error", () => s.destroy());
    s.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const msg = JSON.parse(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
        seen.push(msg.method);
        const reply = (o: unknown) => s.write(JSON.stringify(o) + "\n");
        if (msg.method === "pending") reply({ id: msg.id, ok: true, result: { offers: [entry], queue: [], paused: [], held: [] } });
        else if (msg.method === "watch") {
          reply({ id: msg.id, ok: true, result: { ok: true } });
          setTimeout(() => reply({ event: true, type: "offered", entry, offerToken: entry.offerToken }), 300);
        } else reply({ id: msg.id, ok: false, error: { code: "invalid", message: `unknown method "${msg.method}"` } });
      }
    });
  });
  await new Promise<void>((r) => server.listen(sock, r));
  onCleanup(t, () => server.close());
  const env = { ...daemonEnv(dir), LOAD_LOCK_NO_SPAWN: "1" };
  return {
    handle: { env } as unknown as DaemonHandle,
    seen,
  };
}

test("dedupe fallback: a daemon without hook_once -> every hook acts as before", async (t) => {
  const cwd = tempDir("ll-hook-wt-", t);
  const old = await oldDaemon(cwd, t);
  const d = old.handle;
  const two = (args: string[], input: Record<string, unknown>, env?: Record<string, string>) =>
    Promise.all([runHook(d, args, input, env), runHook(d, args, input, env)]);

  for (const r of await two(["claude-code", "session-start"], { session_id: "old", cwd, source: "startup" })) {
    assert.ok(r.stdout.startsWith(POLICY_MARK), "both inject (no dedupe available)");
  }
  for (const h of ["claude-code", "codex"]) {
    for (const r of await two([h, "stop"], { session_id: "old", cwd })) {
      assert.equal(JSON.parse(r.stdout).decision, "block", `${h} stop still delivers`);
    }
  }
  for (const r of await two(["cursor", "stop"], { conversation_id: "old", workspace_roots: [cwd], loop_count: 0 })) {
    assert.ok(JSON.parse(r.stdout).followup_message.includes("off_old"));
  }
  for (const r of await two(["claude-code", "await-offer"], { session_id: "old", cwd }, { LOAD_LOCK_AWAIT_MS: "5000" })) {
    assert.equal(r.code, 2, "both watchers still wake");
  }
  assert.ok(old.seen.includes("hook_once"), "the hooks did try the new method");
});
