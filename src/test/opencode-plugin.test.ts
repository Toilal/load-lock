/**
 * The OpenCode plugin's tools, run against a real daemon through the plugin
 * API surface OpenCode gives it.
 */
import { daemonsIn, delay, onCleanup, setEnv, startDaemon, startShortLeaseDaemon, startStoredPoolDaemon, STORED_POOL, STORED_POOL_BRIEF, tempDir, until } from "./testutil.js";
import { connectMcp, openCodeTools } from "./surfaces.js";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETUP_HINT } from "../policy/text.js";
import { acquireNextAction } from "../shared/next-action.js";

const guide = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "docs", "AGENT_GUIDE.md"), "utf8");

test("opencode: the skill is the full guide, and no file is written in the shared temp dir (#19)", async (t) => {
  const call = await openCodeTools(t, await startDaemon(t));
  assert.equal(call.skills.length, 1);
  const [skill] = call.skills;
  assert.equal(skill.content, guide);
  assert.ok(existsSync(skill.path), skill.path);
  assert.equal(await call.text("agent_guide"), guide);
  await call("status");
  assert.deepEqual(readdirSync(call.tmp), []);
});

test("mcp and opencode: the same tools, with the same parameters (#19)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  const { tools } = await (await connectMcp(t, d)).listTools();
  /** Names, types and required keys, at every depth, without what each generator adds. */
  const shape = (s: any): unknown => ({
    type: s.type,
    required: [...(s.required ?? [])].sort(),
    properties: Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, shape(v)])),
    values: s.additionalProperties?.type ? shape(s.additionalProperties) : null,
  });
  const surface = (list: { name: string; schema: unknown }[]) => Object.fromEntries(list.map(({ name, schema }) => [name, shape(schema)]).sort());
  const opencode = surface(call.registered.map((tool) => ({ name: tool.name, schema: tool.input })));
  assert.deepEqual(opencode, surface(tools.map((tool) => ({ name: tool.name, schema: tool.inputSchema }))));

  const required = (name: string) => (opencode[name] as any).required;
  assert.deepEqual(required("acquire"), ["op_key", "reason"]);
  assert.deepEqual(required("configure"), ["author", "changes", "expected_version", "reason"]);
  assert.deepEqual(required("decline"), ["offer_token"]);
  assert.deepEqual(required("agent_guide"), []);
});

test("opencode: a wrong input is refused with the names of the tool's own parameters (#19)", async (t) => {
  const call = await openCodeTools(t, await startDaemon(t));
  const refused = (name: string, input: unknown, message: string) => assert.rejects(call(name, input), { code: "invalid", message });
  await refused("acquire", { reason: "r" }, "acquire: op_key is required");
  await refused("acquire", { reason: "r", op_key: "" }, "acquire: op_key must not be empty");
  await refused("acquire", { reason: "r", op_key: "k", wait_ms: "5" }, "acquire: wait_ms must be an integer");
  await refused("attach_pid", { permit_token: "p", pid: 0 }, "attach_pid: pid must be at least 1");
  await refused(
    "configure",
    { expected_version: 1, reason: "r", author: "a", changes: { pools: { heavy: { capacity: "2" } } } },
    "configure: changes: pools: heavy: capacity must be an integer",
  );
  assert.deepEqual((await call("status")).pools[0].holders, []);
});

test("opencode: the injected context carries the setup hint (#19)", async (t) => {
  const call = await openCodeTools(t, await startDaemon(t));
  assert.ok((await call.context()).includes(SETUP_HINT));
});

test("opencode: the injected context names a pool only when its name has the form of new ones (#77)", async (t) => {
  const call = await openCodeTools(t, await startStoredPoolDaemon(t));
  const context = await call.context();
  assert.ok(context.includes(STORED_POOL_BRIEF), context);
  assert.ok(!context.includes(STORED_POOL), context);
});

test("opencode: without a daemon, the injected context has the client's own explanation (#37)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  setEnv({ LOAD_LOCK_NO_SPAWN: "1" }, t);
  await d.stop();
  const context = await call.context();
  assert.match(context, /not reachable right now: .*LOAD_LOCK_NO_SPAWN is set/);
  assert.doesNotMatch(context, /auto-starts/);
});

test("opencode: run_with_permit runs the job, sleeps through it and frees the permit (#19)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  const { state, permit_token, entry } = await call("acquire", { reason: "r", op_key: "job", label_prefix: "box" });
  assert.equal(state, "granted");
  assert.match(entry.agentLabel, /^box:opencode:/);
  const running = join(tempDir("ll-job-", t), "running");
  writeFileSync(running, "");
  const job = await call("run_with_permit", { permit_token, command: `pwd; for i in $(seq 1200); do [ -e '${running}' ] || exit 3; sleep 0.05; done` });
  assert.equal(job.state, "running");
  assert.equal((await call("status")).pools[0].holders.length, 1);
  rmSync(running);
  const done = await call("wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
  assert.deepEqual([done.state, done.exit_code, done.permit_released], ["finished", 3, true]);
  assert.ok(done.output_tail.includes(d.dir), "the command runs in the directory of the session");
  assert.deepEqual((await call("status")).pools[0].holders, []);
  assert.match((await call("run_with_permit", { permit_token, command: "true" })).error, /acquire again/);
});

test("opencode: the session that acquired under another agent_id is woken for its offer (#19)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const held = await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  const own = await call("acquire", { reason: "test", op_key: "k", agent_id: "worker-name" });
  await c.request("release", { permitToken: held.entry.permitToken });
  await until("the session is woken", () => call.wakeups.length > 0);
  const [message] = call.wakeups;
  assert.ok(message.includes(own.request_id), message);
  assert.match(message, /and the agent_id you gave to acquire/);
  assert.doesNotMatch(message, /worker-name/);
  const offer_token = message.match(/offer_token "([^"]+)"/)![1];
  assert.equal((await call("claim", { offer_token, agent_id: "worker-name" })).state, "granted");
});

test("opencode: of two sessions acting under one agent_id, the one whose request it is gets woken (#19)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const as = (session: string, name: string, input: object) => call.from(session, name, { ...input, agent_id: "worker" });
  const held = await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  const { request_id } = await as("ses_a", "acquire", { reason: "test", op_key: "a" });
  assert.equal((await as("ses_b", "acquire", { reason: "test", op_key: "b", subscribe_if_busy: false })).state, "denied");
  await as("ses_b", "acquire", { reason: "test", op_key: "c" });
  await c.request("release", { permitToken: held.entry.permitToken });
  await until("a session is woken", () => call.woken.length > 0);
  assert.equal(call.woken[0], "ses_a");

  const [offer] = (await c.request("pending", { agentId: "worker" })).offers;
  await c.request("decline", { offerToken: offer.offerToken });
  await until("the next request wakes its own session", () => call.woken.length > 1);
  assert.equal(call.woken[1], "ses_b");
  await as("ses_b", "cancel", { request_id: (await c.request("pending", { agentId: "worker" })).offers[0].requestId });
  await as("ses_c", "rejoin", { request_id });
  await until("the session that rejoined is woken", () => call.woken.length > 2);
  assert.equal(call.woken[2], "ses_c");
});

test("opencode: configure maps snake_case changes as MCP does", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  const configure = async (changes: unknown) => {
    const { config } = await call("get_config");
    return call("configure", { expected_version: config.version, changes, reason: "test", author: "test" });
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
  assert.equal(denied.next_action, acquireNextAction({ state: "denied", entry: null }));
  assert.doesNotMatch(JSON.stringify(denied), /rejoin/);
  assert.deepEqual((await call("status")).pools[0].queue, []);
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
  assert.equal(named.state, "granted", "acquired under an id the agent gives");
  await call("release", { permit_token: named.permit_token });

  const [mine] = (await call("pending")).offers;
  await c.request("decline", { offerToken: mine.offerToken });
  const rejoined = await call("rejoin", { request_id: own.request_id });
  assert.equal((await call("claim", { offer_token: rejoined.entry.offerToken })).state, "granted");
  const queued = await call("acquire", { reason: "test", op_key: "k2" });
  assert.equal((await call("cancel", { request_id: queued.request_id })).entry.state, "cancelled");
});

test("opencode: a permit is labelled with the agent that took it (#135)", async (t) => {
  const call = await openCodeTools(t, await startDaemon(t));
  const { execute } = call.registered.find((tool) => tool.name === "acquire")!;
  for (const [agent, label] of [
    ["build", "opencode:build"],
    [{ name: "plan" }, "opencode:plan"],
    [{ id: "review" }, "opencode:review"],
    [undefined, "opencode:agent"],
  ] as const) {
    const { content } = await execute({ reason: "test", op_key: label }, { sessionID: "ses_1", agent });
    const [holder] = (await call("status")).pools[0].holders;
    assert.equal(holder.agentLabel, label);
    await call("release", { permit_token: JSON.parse(content[0].text).permit_token });
  }
});

test("opencode: a heartbeat renews the untracked permits taken as other agents (#20)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const renews = async (agentId: string) => {
    const lease = async () => (await c.request("pending", { agentId })).held[0].leaseDeadline!;
    const before = await lease();
    // A heartbeat in the millisecond of the start leaves the deadline as it was.
    await until(`the lease of ${agentId} is renewed`, async () => {
      call.beat();
      return (await lease()) > before;
    }, 5_000, 20);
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
  await call("release", { permit_token: entry.permitToken });

  const acquired = await call("acquire", { op_key: "k", reason: "test", agent_id: "acquired" });
  await c.request("mark_started", { permitToken: acquired.permit_token });
  await renews("acquired");
});

test("opencode: heartbeats start no daemon, and go on once a tool has started one (#79)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const call = await openCodeTools(t, d);
  setEnv({ LOAD_LOCK_NO_SPAWN: "0" }, t);
  const { permit_token } = await call("acquire", { op_key: "k", reason: "test" });
  await call("mark_started", { permit_token });

  await d.stop();
  call.beat();
  await delay(1_500);
  assert.deepEqual(daemonsIn([d.dir]), []);

  await call("status");
  const lease = async () => (await c.request("status")).pools[0].holders[0].leaseDeadline!;
  const restarted = await lease();
  await delay(5);
  call.beat();
  await until("the heartbeats go on", async () => (await lease()) > restarted, 5_000, 20);
});

test("opencode: a model call and a deleted session start no daemon, a tool call does (#126)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  setEnv({ LOAD_LOCK_NO_SPAWN: "0" }, t);
  await call("acquire", { op_key: "k", reason: "test" });

  await d.stop();
  assert.match(await call.context(), /No load-lock daemon is running\. The next load-lock tool call starts one\./);
  call.emit({ type: "session.deleted", data: { sessionID: "ses_1" } });
  call.emit({ type: "session.deleted", data: { sessionID: "ses_never_used" } });
  await delay(1_500);
  assert.deepEqual(daemonsIn([d.dir]), []);

  await call("status");
  assert.equal(daemonsIn([d.dir]).length, 1);
  assert.match(await call.context(), /load-lock now: /);
});

test("opencode: a deleted session leaves no waiting request, and keeps its permit", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  await call("acquire", { reason: "test", op_key: "held" });
  await call("acquire", { reason: "test", op_key: "waiting" });
  await c.request("acquire", { agentId: "ses_2", opKey: "k", reason: "test" });

  call.emit({ type: "session.idle", data: { sessionID: "ses_1", idle: 1 } });
  call.emit({ type: "session.deleted", data: { sessionID: "ses_1" } });
  const queued = async () => (await c.request("status")).pools[0].queue.map((e: any) => e.agentId);
  await until("its queued request is cancelled", async () => (await queued()).length === 1);
  assert.deepEqual(await queued(), ["ses_2"]);
  assert.equal((await call("pending")).held.length, 1);
});

test("opencode: a deleted session leaves no request it made under another agent id, and those of others stay (#122)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const as = (session: string, op_key: string) => call.from(session, "acquire", { reason: "test", op_key, agent_id: "build" });
  const queued = async () => (await c.request("status")).pools[0].queue.map((e: any) => e.opKey);
  const end = (sessionID: string) => call.emit({ type: "session.deleted", data: { sessionID } });

  const held = await as("ses_1", "held");
  for (const op of ["alone", "alone", "joined", "joined", "elsewhere", "elsewhere", "rejoined"]) await as("ses_1", op);
  await as("ses_2", "joined");
  await as("ses_2", "own");
  await c.request("acquire", { agentId: "build", opKey: "elsewhere", reason: "test" });
  await c.request("acquire", { agentId: "build", opKey: "never seen here", reason: "test" });

  end("ses_1");
  await until("the request it alone made is cancelled", async () => !(await queued()).includes("alone"));
  await until("so is the last one", async () => !(await queued()).includes("rejoined"));
  assert.deepEqual(await queued(), ["joined", "elsewhere", "own", "never seen here"]);
  assert.equal((await c.request("status")).pools[0].holders[0].requestId, held.request_id, "a held permit is never released");

  end("ses_2");
  await until("the last session of a shared request cancels it", async () => (await queued()).length === 2);
  assert.deepEqual(await queued(), ["elsewhere", "never seen here"]);
});

test("opencode: the capacity goes past the offer of a deleted session, and a request rejoined by another session stays (#122)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const as = (session: string, name: string, input: object) => call.from(session, name, { ...input, agent_id: "build" });
  const offers = async () => (await c.request("status")).pools[0].offers.map((e: any) => e.opKey);
  const { permitToken } = (await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" })).entry;
  const { request_id } = await as("ses_1", "acquire", { reason: "test", op_key: "rejoined" });
  await as("ses_1", "acquire", { reason: "test", op_key: "first" });
  await as("ses_1", "acquire", { reason: "test", op_key: "second" });
  await c.request("release", { permitToken });
  const [offer] = (await c.request("pending", { agentId: "build" })).offers;
  await c.request("decline", { offerToken: offer.offerToken });
  await as("ses_2", "rejoin", { request_id });
  assert.deepEqual(await offers(), ["first"]);

  call.emit({ type: "session.deleted", data: { sessionID: "ses_1" } });
  await until("the next waiter gets the offer", async () => (await offers())[0] === "rejoined");
  await until("its session is woken", () => call.woken.at(-1) === "ses_2");
});

test("opencode: after a deletion, a request rejoined elsewhere or by the session whose id it has stays (#122)", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const queued = async () => (await c.request("status")).pools[0].queue.map((e: any) => e.opKey);
  const { permitToken } = (await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" })).entry;
  const acquire = (op_key: string, agent_id: string) => call.from("ses_child", "acquire", { reason: "test", op_key, agent_id });
  const elsewhere = await acquire("elsewhere", "build");
  const parents = await acquire("parent's", "ses_parent");
  await acquire("alone", "build");
  await c.request("acquire", { agentId: "last", opKey: "last", reason: "test" });
  await c.request("release", { permitToken });
  for (const agentId of ["build", "ses_parent"]) {
    await c.request("decline", { offerToken: (await c.request("pending", { agentId })).offers[0].offerToken });
  }
  await c.request("rejoin", { requestId: elsewhere.request_id, agentId: "build" });
  await call.from("ses_parent", "rejoin", { request_id: parents.request_id });

  call.emit({ type: "session.deleted", data: { sessionID: "ses_child" } });
  await until("the capacity goes to the next agent", async () => (await c.request("pending", { agentId: "last" })).offers.length === 1);
  assert.deepEqual(await queued(), ["elsewhere", "parent's"]);
});

test("opencode: after a daemon restart, the end of a session keeps a request that another process may wait for (#122)", async (t) => {
  const d = await startDaemon(t);
  const call = await openCodeTools(t, d);
  const as = (session: string, op_key: string) => call.from(session, "acquire", { reason: "test", op_key, agent_id: "build" });
  let c = d.client();
  await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  await as("ses_1", "x");
  await c.request("acquire", { agentId: "build", opKey: "x", reason: "test" });
  c.close();
  await d.stop();
  await d.respawn();
  c = d.client();
  onCleanup(t, () => c.close());
  for (let i = 0; i < 2; i++) await as("ses_1", "x");
  await as("ses_1", "new");
  call.emit({ type: "session.deleted", data: { sessionID: "ses_1" } });
  const queued = async () => (await c.request("status")).pools[0].queue.map((e: any) => e.opKey);
  await until("the request made since is cancelled", async () => !(await queued()).includes("new"));
  assert.deepEqual(await queued(), ["x"]);
});

test("opencode: the untracked permits of a deleted session end with their lease, those of another are renewed (#83)", async (t) => {
  const d = await startShortLeaseDaemon(t, 4);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const mark = async (session: string, agent_id?: string) => {
    const { permit_token } = await call.from(session, "acquire", { op_key: "k", reason: "test", agent_id });
    await call.from(session, "mark_started", { permit_token });
  };
  const holders = async () => (await c.request("status")).pools[0].holders;
  const agents = async () => (await holders()).map((h: any) => h.agentId).sort();

  await mark("ses_gone");
  await mark("ses_gone", "only-gone");
  await mark("ses_gone", "shared");
  await mark("ses_live");
  await call.from("ses_live", "acquire", { op_key: "k", reason: "test", agent_id: "shared" });
  const firstLeases = Math.max(...(await holders()).map((h: any) => h.leaseDeadline));

  call.emit({ type: "session.deleted", data: { sessionID: "ses_gone" } });
  assert.equal((await agents()).length, 4, "nothing is released at once");
  await until("only the permits still renewed are held", async () => {
    call.beat();
    return Date.now() > firstLeases && (await agents()).length <= 2;
  }, 30_000);
  assert.deepEqual(await agents(), ["ses_live", "shared"]);
});

test("opencode: a wakeup message carries no text of the request, only the ids the daemon gave it", async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = await openCodeTools(t, d);
  const held = await c.request("acquire", { agentId: "other", opKey: "h", reason: "test" });
  const own = await call("acquire", { reason: "reason-text", op_key: "op-key-text" });
  await c.request("release", { permitToken: held.entry.permitToken });
  await until("the session is woken", () => call.wakeups.length > 0);
  const [message] = call.wakeups;
  assert.ok(message.includes(own.request_id), message);
  assert.match(message, /offer_token "off_/);
  assert.doesNotMatch(message, /agent_id/);
  assert.doesNotMatch(message, /reason-text|op-key-text|heavy"/);
});
