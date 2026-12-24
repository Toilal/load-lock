/**
 * Hook contract tests: `load-lock hook <harness> <event>` invoked exactly the
 * way Claude Code / Codex invoke hooks (harness JSON on stdin), against a real
 * daemon with real offers outstanding.
 */
import { type CleanupScope, cliMainPath, daemonEnv, type DaemonHandle, delay, inOtherHarness, onCleanup, runNode, startDaemon, tempDir, until } from "./testutil.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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

const stopInput = (harness: string, sessionId: string | undefined, cwd: string) =>
  harness === "cursor" ? { conversation_id: sessionId, workspace_roots: [cwd], loop_count: 0 } : { session_id: sessionId, cwd };

/** Set up: A holds, B queued with cwd; release A so B has an outstanding offer. */
async function outstandingOffer(d: DaemonHandle, cwd: string, agentId: string) {
  const c = d.client();
  await c.connect();
  await c.request("acquire", { agentId: "hook-holder", opKey: "h1", reason: "holding" });
  await c.request("acquire", { agentId, opKey: "w1", reason: "waiting", cwd });
  const rel = (await c.request("release", { permitToken: (await c.request("pending", { agentId: "hook-holder" })).held[0].permitToken })) as any;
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

test("hooks: a wakeup message carries no text of the request, only the ids the daemon gave it", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const cwd = tempDir("ll-hook-wt-", t);
  const { config } = await c.request("get_config", {});
  await c.request("configure", { expectedVersion: config.version, changes: { pools: { "pool-text": { capacity: 1 } } }, reason: "test", author: "test" });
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
  const watch = (session_id: string, ms: string) => runHook(d, ["claude-code", "await-offer"], { session_id, cwd }, { LOAD_LOCK_AWAIT_MS: ms });
  const watching = Promise.all([watch("mine", "8000"), watch("other", "2500")]);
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
    assert.ok(own.stdout.includes(offer.offerToken), what);
    const claimed = await mcp.callTool({ name: "claim", arguments: { offer_token: offer.offerToken } });
    assert.equal(claimed.isError, undefined, what);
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

// ------------------------------------------------- the watcher's life (#10)

const HOOKS_JSON = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "claude-code", "hooks", "hooks.json");

/** Runs the hooks wired on a Claude Code event, all at once as Claude Code does, by the name of each. */
function fire(d: DaemonHandle, event: string, input: Record<string, unknown>, env?: Record<string, string>) {
  const groups: { hooks: { command: string }[] }[] = JSON.parse(readFileSync(HOOKS_JSON, "utf8")).hooks[event];
  const subs = groups.flatMap((g) => g.hooks.map((h) => h.command.split(" ").pop()!));
  return Object.fromEntries(subs.map((sub) => [sub, runHook(d, ["claude-code", sub], { hook_event_name: event, ...input }, env)]));
}

/** Session `s1` queued behind a holder; `offer` frees the permit, `watching` resolves once a watcher holds the key of the session. */
async function queuedSession(t: CleanupScope, d: DaemonHandle, cwd: string) {
  const c = d.client();
  onCleanup(t, () => c.close());
  const agentId = "claude-code:s1";
  const queue = async (opKey: string) => {
    const holder = await c.request("acquire", { agentId: "holder", opKey, reason: "holding" });
    const { state, entry } = await c.request("acquire", { agentId, opKey, reason: "waiting", cwd });
    assert.equal(state, "queued");
    return { requestId: entry.requestId as string, offer: () => c.request("release", { permitToken: holder.entry.permitToken }) };
  };
  const watching = () =>
    until("a watcher is live", async () => {
      const probe = d.client();
      try {
        return !(await probe.request("hook_once", { harness: "claude-code", sessionId: "s1", event: "await-offer", hold: true })).first;
      } finally {
        probe.close();
      }
    });
  const claimAndRelease = async () => {
    const [offer] = (await c.request("pending", { agentId })).offers;
    const { entry } = await c.request("claim", { offerToken: offer.offerToken, agentId });
    await c.request("release", { permitToken: entry.permitToken });
  };
  return { c, agentId, queue, watching, claimAndRelease };
}

test("await-offer: a session is woken again by its second offer, queued long after its start", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const input = { session_id: "s1", cwd };
  const s = await queuedSession(t, d, cwd);
  assert.equal((await fire(d, "SessionStart", { ...input, source: "startup" }, { LOAD_LOCK_AWAIT_MS: "500" })["await-offer"]).code, 0, "nothing queued at the start");

  for (const [opKey, stop_hook_active] of [["w1", false], ["w2", true]] as const) {
    const { offer, requestId } = await s.queue(opKey);
    const hooks = fire(d, "Stop", { ...input, stop_hook_active }, { LOAD_LOCK_AWAIT_MS: "10000" });
    assert.equal((await hooks.stop).stdout, "");
    assert.ok(hooks["await-offer"], "Stop arms a watcher");
    await s.watching();
    await offer();
    const { code, stderr } = await hooks["await-offer"];
    assert.equal(code, 2, opKey);
    assert.ok(stderr.includes(requestId), stderr);
    await s.claimAndRelease();
  }
});

test("await-offer: on Stop, a session with nothing queued or offered keeps no watcher", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const s = await queuedSession(t, d, cwd);
  const stop = () => {
    const from = Date.now();
    return fire(d, "Stop", { session_id: "s1", cwd })["await-offer"].then((r) => ({ ...r, ms: Date.now() - from }));
  };
  const idle = await stop();
  assert.deepEqual([idle.code, idle.stderr], [0, ""]);
  assert.ok(idle.ms < 5_000, `${idle.ms} ms`);

  const { requestId } = await s.queue("w");
  const waiting = stop();
  await s.watching();
  await s.c.request("cancel", { requestId, agentId: s.agentId });
  assert.equal((await waiting).code, 0, "ends with what the session waited for");
});

test("await-offer: an offer made before the watch is told once, by the Stop hook first", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const s = await queuedSession(t, d, cwd);
  await (await s.queue("w")).offer();
  const input = { session_id: "s1", cwd };
  const env = { LOAD_LOCK_AWAIT_MS: "4000" };

  const atStop = { ...input, hook_event_name: "Stop", stop_hook_active: false };
  const watcher = runHook(d, ["claude-code", "await-offer"], atStop, env);
  await s.watching();
  await delay(500);
  assert.match((await runHook(d, ["claude-code", "stop"], atStop)).stdout, /"block"/, "even when it is the slower of the two");
  assert.deepEqual([(await watcher).code, (await watcher).stderr], [0, ""], "told by the Stop hook");

  const [{ offerToken }] = (await s.c.request("pending", { agentId: s.agentId })).offers;
  await s.c.request("decline", { offerToken });
  await (await s.queue("w2")).offer();
  const second = fire(d, "Stop", { ...input, stop_hook_active: true }, env);
  assert.equal((await second.stop).stdout, "", "silent in a session it already continued");
  assert.equal((await second["await-offer"]).code, 2);
  assert.equal((await fire(d, "Stop", { ...input, stop_hook_active: true }, env)["await-offer"]).code, 0, "not told again");
});

test("await-offer: a watcher outlives a restart of the daemon, and wakes its session", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const s = await queuedSession(t, d, cwd);
  const { offer } = await s.queue("w");
  const watcher = fire(d, "Stop", { session_id: "s1", cwd }, { LOAD_LOCK_AWAIT_MS: "20000" })["await-offer"];
  await s.watching();
  await d.stop();
  await d.respawn();
  await offer();
  assert.equal((await watcher).code, 2);
});

test("await-offer: a daemon that cannot be reached, or no session id at Stop, ends it at once and silently", async (t) => {
  const d = await startDaemon(t);
  const cwd = tempDir("ll-hook-wt-", t);
  const unidentified = await fire(d, "Stop", { cwd })["await-offer"];
  assert.deepEqual([unidentified.code, unidentified.stderr], [0, ""]);
  await d.stop();
  const down = await fire(d, "Stop", { session_id: "s1", cwd })["await-offer"];
  assert.deepEqual([down.code, down.stderr], [0, ""]);
});

// ------------------------------------------------------------ dedupe (#54)
// Duplicate wiring (loose hooks + plugin, two plugins) fires every hook
// twice with the same stdin. The daemon's hook_once lets exactly one act.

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
    const next = await runHook(d, ["claude-code", "await-offer"], { session_id: "dup-w", cwd }, env);
    assert.equal(next.code, 2, "a later watcher tells of the offer still there");
    await until("the watchers' hold is released", async () => {
      const r = (await c.request("hook_once", { harness: "claude-code", sessionId: "dup-w", event: "await-offer", hold: true })) as any;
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
