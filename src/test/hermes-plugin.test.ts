import { cliMainPath, daemonsIn, delay, onCleanup, runCli, spawnSleep, startDaemon, trackChild, until } from "./testutil.js";
import { DRIVER, hermesTools, noPython, pluginDir, processAlive } from "./hermes-tools.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOOLS } from "../tools/table.js";
import { acquireNextAction } from "../shared/next-action.js";

/**
 * Checks of the Hermes plugin (plugins/hermes).
 *
 * The plugin is Python + JSON + browser JS: its handlers run here where
 * python3 is installed, and the layout checks keep the parts that MUST agree
 * from drifting: the manifest's declared tools, the registered handlers, the
 * tool schemas, the dashboard manifest, and the launcher version pins
 * (verified against package.json via scripts/check-pins.mjs).
 * The jobs it runs are tested in hermes-jobs.test.ts, its sessions in
 * hermes-sessions.test.ts.
 */

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(join(pluginDir, rel), "utf8");

function yamlStringList(text: string, key: string): string[] {
  const m = text.match(new RegExp(`^${key}:[ \\t]*\\n((?:[ \\t]+- [^\\n]*\\n?)+)`, "m"));
  if (!m) throw new Error(`no list field "${key}" in plugin.yaml`);
  return m[1]
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2).trim().replace(/^["']|["']$/g, ""));
}

test("hermes plugin: manifest tools == registered handlers == schemas == provides_tools", () => {
  const manifest = read("plugin.yaml");
  const tools = read("tools.py");
  const schemas = read("schemas.py");

  const declared = yamlStringList(manifest, "provides_tools");
  const handlers = [...tools.matchAll(/^ {4}"(load_lock_[a-z_]+)": \(/gm)].map((m) => m[1]);
  const schemaKeys = [...schemas.matchAll(/^ {4}"(load_lock_[a-z_]+)": \{/gm)].map((m) => m[1]);

  assert.ok(declared.length >= 15, `provides_tools suspiciously small: ${declared.length}`);
  assert.deepEqual([...declared].sort(), [...handlers].sort(), "plugin.yaml provides_tools != tools.py HANDLERS keys");
  assert.deepEqual([...declared].sort(), [...schemaKeys].sort(), "plugin.yaml provides_tools != schemas.py SCHEMAS keys");
});

test("hermes plugin: the tools take the parameters of the shared table (#19)", { skip: noPython }, () => {
  const { stdout } = spawnSync("python3", ["-B", "-c", "import json, sys; sys.path.insert(0, sys.argv[1]); import schemas; print(json.dumps(schemas.SCHEMAS))", pluginDir], { encoding: "utf8" });
  const schemas: Record<string, any> = JSON.parse(stdout);
  const params = (input: any) => ({
    // Hermes takes agent_id only where the CLI has --agent.
    names: Object.keys(input.properties).filter((name) => name !== "agent_id").sort(),
    required: [...input.required].sort(),
  });
  assert.deepEqual(
    Object.fromEntries(Object.entries(schemas).map(([name, { parameters }]) => [name, params(parameters)])),
    Object.fromEntries(TOOLS.map((tool) => [`load_lock_${tool.name}`, params(tool.input)])),
  );
  const heavyCommands = (input: any) => input.properties.changes.properties.heavy_commands.description;
  const shared = heavyCommands(TOOLS.find((tool) => tool.name === "configure")!.input);
  assert.equal(heavyCommands(schemas.load_lock_configure.parameters), shared);
  assert.match(shared, /in Claude Code, Codex, OpenCode and Hermes/);
});

test("wait_for_turn says the same of granted everywhere: follow next_action, and never start again work that runs (#147)", { skip: noPython }, () => {
  const { stdout } = spawnSync("python3", ["-B", "-c", "import json, sys; sys.path.insert(0, sys.argv[1]); import schemas; print(json.dumps(schemas.WAIT_FOR_TURN_DESC))", pluginDir], { encoding: "utf8" });
  const hermes: string = JSON.parse(stdout);
  const granted = (description: string) => description.split("\n").find((line) => line.startsWith("- granted:"));
  const shared = granted(TOOLS.find((tool) => tool.name === "wait_for_turn")!.description);
  assert.match(shared!, /follow next_action.*never start again work that already runs/);
  assert.equal(granted(hermes), shared);
  assert.match(hermes, /exit_code 69 with state "granted".*do not start it again, follow next_action/);
});

test("hermes plugin: configure without the version it was read at is refused (#19)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const call = hermesTools(d, t);
  const input = { changes: { max_wait_ms: 1_000 }, reason: "r", author: "test" };
  for (const version of [{}, { expected_version: -1 }]) {
    const refused = await call("h_configure", { ...input, ...version });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /expected_version/);
  }
  assert.equal((await call("h_configure", { ...input, expected_version: 1 })).ok, true);
  const stale = await call("h_configure", { ...input, expected_version: 1 });
  assert.equal(stale.ok, false, JSON.stringify(stale));
});

test("hermes plugin: hooks and skill are declared and present", () => {
  const manifest = read("plugin.yaml");
  const declaredHooks = yamlStringList(manifest, "provides_hooks");
  assert.deepEqual(
    declaredHooks.sort(),
    ["on_session_finalize", "post_compaction", "pre_llm_call", "pre_tool_call", "transform_tool_result"],
    "unexpected provides_hooks",
  );
  const tools = read("tools.py");
  assert.match(tools, /\bdef pre_llm_call\(/, "pre_llm_call handler missing");
  assert.match(tools, /\bdef post_compaction\(/, "post_compaction handler missing");
  assert.match(tools, /\bdef on_session_finalize\(/, "on_session_finalize handler missing");
  assert.match(tools, /\bdef pre_tool_call\(/, "pre_tool_call handler missing");
  assert.match(read("__init__.py"), /register_skill\(/, "skill registration missing");
});

test("hermes plugin: child processes never inherit Hermes's environment", () => {
  // Hermes's process env carries provider API keys its terminal tool strips;
  // every spawn must pass an allowlisted env (runtime.child_env), never a copy.
  for (const rel of ["tools.py", "runtime.py", "dashboard/plugin_api.py"]) {
    const src = read(rel);
    assert.doesNotMatch(src, /dict\(os\.environ\)|os\.environ\.copy\(\)|env=os\.environ\b/, `${rel} copies os.environ into a child`);
    for (const call of src.matchAll(/subprocess\.(?:run|Popen)\(([\s\S]*?)\n\s*\)/g)) {
      assert.match(call[1], /\benv=/, `${rel}: subprocess call without an explicit env=`);
    }
  }
  assert.match(read("runtime.py"), /\bdef child_env\(/, "runtime.child_env missing");
  assert.match(read("plugin.yaml"), /^ {2}env_passthrough:/m, "env_passthrough setting missing from config_schema");
});

test("hermes plugin: run_with_permit refuses a non-local terminal backend", () => {
  const tools = read("tools.py");
  assert.match(read("runtime.py"), /\bdef terminal_backend\(/, "runtime.terminal_backend missing");
  assert.match(tools, /runtime\.terminal_backend\(\)/, "h_run_with_permit must check the terminal backend");
  assert.match(tools, /if backend != "local":/, "non-local backends must be refused");
});

test("hermes plugin: run_with_permit recognizes what `load-lock run` says", () => {
  const tools = read("tools.py");
  const cli = ["shared/run-job.ts", "cli/main.ts"].map((rel) => readFileSync(join(here, "..", "..", "src", rel), "utf8")).join("\n");
  for (const text of ["cannot start command", "permit no longer startable", "permit already in use", "permit not associated", "run: cannot write --status-file"]) {
    assert.ok(tools.includes(`"${text}"`), `tools.py does not look for "${text}"`);
    assert.ok(cli.includes(text), `load-lock run does not say "${text}"`);
  }
});

test("hermes plugin: acquire advises to rejoin a paused request only", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const acquire = (more = {}) => call("h_acquire", { agent_id: "me", op_key: "K", reason: "test", ...more });
  const outcome = (r: any) => [r.ok, r.exit_code, r.state];

  const held = await c.request("acquire", { agentId: "holder", opKey: "hold", reason: "hold" });
  const denied = await acquire({ subscribe_if_busy: false });
  assert.deepEqual(outcome(denied), [true, 68, "denied"]);
  assert.equal(denied.next_action, acquireNextAction({ state: "denied", entry: null }).replace("call acquire", "call load_lock_acquire"));
  assert.doesNotMatch(JSON.stringify(denied), /rejoin/);

  assert.deepEqual(outcome(await acquire()), [true, 68, "queued"]);
  await c.request("release", { permitToken: held.entry.permitToken });
  const { offers } = await c.request("pending", { agentId: "me" });
  await c.request("decline", { offerToken: offers[0].offerToken });
  const paused = await acquire();
  assert.deepEqual(outcome(paused), [true, 68, "paused"]);
  assert.match(paused.next_action, /load_lock_rejoin/);

  const own = await call("h_acquire", { agent_id: "holder", op_key: "own", reason: "test" });
  assert.match(own.next_action, /via load_lock_run_with_permit/);
  await c.request("mark_started", { permitToken: own.permit_token });
  const running = await call("h_acquire", { agent_id: "holder", op_key: "own", reason: "test" });
  assert.deepEqual([...outcome(running), running.permit_token, running.stderr], [true, 69, "granted", own.permit_token, undefined]);
  assert.match(running.next_action, /do not start it again.*Release/);
  await c.request("release", { permitToken: own.permit_token });
  const next = await call("h_acquire", { agent_id: "holder", op_key: "own", reason: "test" });
  await c.request("attach_pid", { permitToken: next.permit_token, pid: spawnSleep(60, t).pid });
  const tracked = await call("h_acquire", { agent_id: "holder", op_key: "own", reason: "test" });
  assert.deepEqual(outcome(tracked), [true, 69, "granted"]);
  assert.match(tracked.next_action, /do not start it again.*load_lock_wait_for_completion/);

  const failed = await acquire({ pool: "missing" });
  assert.deepEqual(outcome(failed), [false, 65, undefined]);
  assert.equal(failed.next_action, undefined);
});

test("hermes plugin: acquire passes the weight to a CLI that takes one (#40)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.request("configure", { expectedVersion: 1, changes: { pools: { heavy: { capacity: 3 } } }, reason: "r", author: "test" });
  const call = hermesTools(d, t);
  const acquire = async (op_key: string, more = {}) => {
    const { ok, state, weight, weight_note, stderr } = await call("h_acquire", { op_key, reason: "test", ...more });
    return { ok, state, weight, weight_note, stderr };
  };
  const none = { weight_note: undefined, stderr: undefined };
  assert.deepEqual(await acquire("a", { weight: 2 }), { ok: true, state: "granted", weight: 2, ...none });
  assert.deepEqual(await acquire("b"), { ok: true, state: "granted", weight: 1, ...none });
  for (const weight of [4, 0, "many"]) {
    const refused = await acquire("c", { weight });
    assert.deepEqual([refused.ok, refused.state], [false, undefined]);
    assert.match(refused.stderr, /weight/);
  }
});

test("hermes plugin: wait_for_turn answers a paused request with what to do next (#21)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const held = await c.request("acquire", { agentId: "holder", opKey: "hold", reason: "hold" });
  const { request_id } = await call("h_acquire", { agent_id: "me", op_key: "K", reason: "test" });
  const wait = () => call("h_wait_for_turn", { agent_id: "me", request_id, timeout_ms: 0 });

  const queued = await wait();
  assert.deepEqual([queued.ok, queued.state, queued.queue_position, queued.queue_length], [true, "still_queued", 1, 1]);
  assert.deepEqual(queued.holders.map((h: any) => h.agent_id), ["holder"]);
  assert.match(queued.next_action, /load_lock_wait_for_turn/);

  const other = await call("h_wait_for_turn", { agent_id: "other", request_id, timeout_ms: 0 });
  assert.deepEqual([other.ok, other.exit_code, other.state], [true, 69, "not_found"]);
  assert.match(other.next_action, /wait for it with agent_id "me"\.$/);

  await c.request("release", { permitToken: held.entry.permitToken });
  const { offers } = await c.request("pending", { agentId: "me" });
  await c.request("decline", { offerToken: offers[0].offerToken });
  const paused = await wait();
  assert.deepEqual([paused.ok, paused.exit_code, paused.state], [true, 69, "paused"]);
  assert.match(paused.next_action, /load_lock_rejoin\(request_id\)/);

  await call("h_rejoin", { agent_id: "me", request_id });
  const granted = await wait();
  assert.deepEqual([granted.ok, granted.state, granted.auto_claimed], [true, "granted", true]);
  assert.ok(granted.permit_token);

  await c.request("mark_started", { permitToken: granted.permit_token });
  const running = await wait();
  assert.deepEqual([running.ok, running.exit_code, running.state, running.permit_token, running.stderr], [true, 69, "granted", granted.permit_token, undefined]);
  assert.match(running.next_action, /do not start it again/);
});

test("hermes plugin: /load-lock pending lists what the session queued (#21)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  await c.request("acquire", { agentId: "holder", opKey: "hold", reason: "hold" });
  const { request_id } = await call("h_acquire", { agent_id: "hermes:s1", op_key: "K", reason: "test" });
  const listed = await call("slash", { raw_args: "pending", session_id: "s1" });
  assert.deepEqual(listed.queue.map((e: any) => e.request_id), [request_id]);
});

test("hermes plugin: the note of a late release names the tools of Hermes", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.request("configure", { expectedVersion: 1, changes: { startTimeoutMs: 1_000 }, reason: "r", author: "test" });
  const { entry } = await c.request("acquire", { agentId: "hermes", opKey: "late", reason: "test" });
  await until("the permit is taken back", async () => (await c.request("status")).pools[0].holders.length === 0);
  const late = await hermesTools(d, t)("h_release", { permit_token: entry.permitToken });
  assert.deepEqual([late.ok, late.released_now, late.entry.end_cause], [true, false, "start_deadline"]);
  assert.match(late.note, /taken back.*via load_lock_run_with_permit.*load_lock_attach_pid.*load_lock_mark_started/);
});

test("hermes plugin: configure creates and removes a pool", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const call = hermesTools(d, t);
  const configure = async (gpu: unknown) => {
    const { config } = await call("h_get_config", {});
    return call("h_configure", { expected_version: config.version, reason: "r", author: "t", changes: { pools: { gpu } } });
  };
  assert.match(JSON.stringify(await configure({ capacity: 2 })), /unknown pool/);
  assert.deepEqual((await configure({ capacity: 2, create: true })).config.pools, { heavy: { capacity: 1 }, gpu: { capacity: 2 } });
  assert.match((await configure({ capacity: "two", remove: true })).error, /capacity must be an integer/);
  assert.deepEqual((await configure({ remove: true })).config.pools, { heavy: { capacity: 1 } });
});

test("hermes plugin: claim, cancel and rejoin act as the agent that acquired", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const held = await c.request("acquire", { agentId: "holder", opKey: "h", reason: "test" });
  const call = hermesTools(d, t);

  const { request_id } = await call("h_acquire", { reason: "test", op_key: "k", agent_id: "worker" });
  await c.request("release", { permitToken: held.entry.permitToken });
  const [offer] = (await c.request("pending", { agentId: "worker" })).offers;
  const refused = await call("h_claim", { offer_token: offer.offerToken });
  assert.match(JSON.stringify(refused), /belongs to another agent/);
  assert.equal(refused.next_action, undefined, "a refused claim starts nothing");
  await c.request("decline", { offerToken: offer.offerToken });
  const rejoined = await call("h_rejoin", { request_id, agent_id: "worker" });
  assert.equal(rejoined.state, "offered", JSON.stringify(rejoined));
  const claimed = await call("h_claim", { offer_token: rejoined.offer_token, agent_id: "worker" });
  assert.ok(claimed.permit_token);
  assert.equal(claimed.state, "granted");

  const own = await call("h_acquire", { reason: "test", op_key: "own" });
  assert.equal((await call("h_cancel", { request_id: own.request_id })).entry.state, "cancelled");
  const left = await call("h_acquire", { reason: "test", op_key: "left" }, { session_id: "A" });
  assert.equal(await call("end_session", { session_id: null }), null, "Hermes had no session");
  assert.deepEqual((await call("end_session", { session_id: "A" })).cancelled, [left.request_id]);
  assert.deepEqual((await c.request("status")).pools[0].queue, []);
});

test("hermes plugin: release records its outcome and reason; wait_for_completion shows the offers of agent_id (#36)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const { permit_token, request_id } = await call("h_acquire", { reason: "test", op_key: "k" });
  await c.request("acquire", { agentId: "worker", opKey: "next", reason: "test" });
  await call("h_release", { permit_token, outcome: "failure", reason: "--bail: 3 tests failed" });
  const released = (await c.request("events")).events.find((e: any) => e.type === "released");
  assert.deepEqual([released.outcome, released.detail], ["failure", "--bail: 3 tests failed"]);

  const ended = await call("h_wait_for_completion", { request_id, timeout_ms: 0, agent_id: "worker" });
  assert.equal(ended.state, "finished", JSON.stringify(ended));
  assert.deepEqual(ended.offers.map((o: any) => o.op_key), ["next"]);
  assert.equal((await call("h_wait_for_completion", { request_id, timeout_ms: 0 })).offers, undefined);
  const unnamed = await call("h_wait_for_completion", { agent_id: "worker" });
  assert.deepEqual([unnamed.state, unnamed.offers], ["job_unknown", undefined], "nothing to wait for: the CLI is not run");
});

test("hermes plugin: a value that starts with two hyphens reaches the daemon as it is (#111)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const { permit_token } = await call("h_acquire", { reason: "--fast", op_key: "--key", label_prefix: "--label", agent_id: "--me" });
  const [holder] = (await c.request("status")).pools[0].holders;
  assert.deepEqual([holder.reason, holder.opKey, holder.agentId], ["--fast", "--key", "--me"]);
  assert.match(holder.agentLabel, /^--label/);
  assert.deepEqual((await call("h_pending", { agent_id: "--me" })).held.map((e: any) => e.op_key), ["--key"]);
  assert.equal((await call("h_run_with_permit", { permit_token, command: "true", wait: true, wait_timeout_ms: 20_000 })).permit_released, true);

  const { version } = (await c.request("get_config")).config;
  const odd = await call("h_configure", { expected_version: version, reason: "r", author: "a", changes: { sample_footprint: "true", max_wait_ms: 1 } });
  assert.deepEqual([odd.ok, odd.error], [false, "sample_footprint must be a boolean"]);
  const changes = { sample_footprint: true, lower_priority: false, heavy_commands: "off", guidance: { heavy_work_heuristic: "--all" } };
  assert.equal((await call("h_configure", { expected_version: version, reason: "--why", author: "--author", changes })).ok, true);
  const { config } = await c.request("get_config");
  assert.deepEqual([config.guidance.heavyWorkHeuristic, config.sampleFootprint, config.lowerPriority, config.heavyCommands], ["--all", true, false, "off"]);
  const changed = (await c.request("events")).events.find((e: any) => e.type === "config_changed");
  assert.equal(changed.detail, "by --author: --why");

  assert.match((await call("h_status", { pool: "--gpu" })).stderr, /unknown pool.*--gpu/);
});

test("hermes plugin: text that is not ASCII reaches the daemon and the command as written, whatever the locale (#159)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools({ ...d, env: { ...d.env, LC_ALL: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", PYTHONIOENCODING: "utf-8" } }, t);
  const cwd = join(realpathSync(d.dir), "été");
  mkdirSync(cwd);
  const { permit_token } = await call("h_acquire", { reason: "pôle 🔒", op_key: "clé", agent_id: "élan" });
  const [holder] = (await c.request("status")).pools[0].holders;
  assert.deepEqual([holder.reason, holder.opKey, holder.agentId], ["pôle 🔒", "clé", "élan"]);
  const ran = await call("h_run_with_permit", { permit_token, command: "pwd; echo 'ça va'", cwd, wait: true, wait_timeout_ms: 20_000 });
  assert.deepEqual([ran.exit_code, ran.output_tail], [0, `${cwd}\nça va\n`], JSON.stringify(ran));
  assert.match((await call("h_status", { pool: "pôle" })).stderr, /unknown pool.*pôle/);
});

test("hermes plugin: the permit token stays out of the arguments of the CLI", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  // A CLI that notes its arguments; with OLD_CLI set, its help is that of a version without LOAD_LOCK_PERMIT.
  const log = join(d.dir, "argv");
  const cli = join(d.dir, "cli.mjs");
  writeFileSync(
    cli,
    `import { appendFileSync } from "node:fs";
     const args = process.argv.slice(2);
     appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
     if (process.env.LOAD_LOCK_TEST_OLD_CLI && args[0] === "help") console.log("load-lock " + args[1]);
     else await import(${JSON.stringify(pathToFileURL(cliMainPath).href)});`,
  );
  const phase = async () => (await c.request("status")).pools[0].holders[0]?.phase;
  const runWith = async (extra: Record<string, string>) => {
    writeFileSync(log, "");
    const acquire = async () => (await c.request("acquire", { agentId: "hermes", opKey: "op", reason: "test" })).entry.permitToken;
    const permit = await acquire();
    const env = { ...d.env, LOAD_LOCK_NO_SPAWN: "1", ...extra };
    const python = trackChild(spawn("python3", ["-B", "-c", DRIVER, pluginDir, process.execPath, cli], { env, stdio: ["pipe", "pipe", "inherit"] }), t);
    const lines = createInterface({ input: python.stdout! })[Symbol.asyncIterator]();
    const call = async (name: string, args: unknown) => {
      python.stdin!.write(JSON.stringify([name, args]) + "\n");
      return JSON.parse((await lines.next()).value as string);
    };
    const { exit_code, permit_released } = await call("h_run_with_permit", { permit_token: permit, command: "exit 3", wait: true, wait_timeout_ms: 20_000 });
    assert.deepEqual([exit_code, permit_released], [3, true]);

    const tracked = await acquire();
    assert.equal((await call("h_attach_pid", { permit_token: tracked, pid: process.pid })).ok, true);
    assert.equal(await phase(), "running_tracked");
    assert.equal((await call("h_release", { permit_token: tracked, outcome: "success" })).ok, true);
    assert.equal(await phase(), undefined);
    const untracked = await acquire();
    assert.equal((await call("h_mark_started", { permit_token: untracked })).ok, true);
    assert.equal(await phase(), "running_untracked");
    assert.equal((await call("h_release", { permit_token: untracked })).ok, true);
    assert.equal(await phase(), undefined);
    return { permit, tracked, untracked, args: readFileSync(log, "utf8") };
  };

  const current = await runWith({});
  assert.match(current.args, /^\["run","--status-file","[^"]+","--capture","--","exit 3"\]$/m);
  for (const name of ["attach-pid", "mark-started", "release"]) assert.ok(current.args.includes(`["${name}"`), name);
  for (const token of [current.permit, current.tracked, current.untracked]) assert.ok(!current.args.includes(token), current.args);

  const old = await runWith({ LOAD_LOCK_TEST_OLD_CLI: "1" });
  for (const args of [
    ["run", `--permit=${old.permit}`, "--", "exit 3"],
    ["attach-pid", `--permit=${old.tracked}`, "--pid", String(process.pid), "--json"],
    ["release", `--permit=${old.tracked}`, "--outcome=success", "--json"],
    ["mark-started", `--permit=${old.untracked}`, "--json"],
  ]) {
    assert.ok(old.args.includes(JSON.stringify(args)), old.args);
  }
});

/** The dashboard's backend as `api`, without Hermes. */
const API_DRIVER = `
import json, os, sys, types
path, node, cli = sys.argv[1:4]
fastapi = types.ModuleType("fastapi")
class APIRouter:
    def get(self, *a, **k): return lambda f: f
fastapi.APIRouter = APIRouter; sys.modules["fastapi"] = fastapi
api = types.ModuleType("plugin_api"); api.__file__ = path
exec(compile(open(path).read(), path, "exec"), api.__dict__)
api._runtime().resolve_runtime = lambda *a, **k: ([node, cli], "test")
api._runtime().child_env = lambda: dict(os.environ)
`;

const PUSH_DRIVER = `${API_DRIVER}
api._broadcast = lambda id, type: print(type, flush=True)
api._push_loop()
`;

/** Answers each route named on stdin, while the tail that pushes the changes runs. */
const ROUTES_DRIVER = `${API_DRIVER}
api._PUSH_BACKOFF_MAX = 0.1
for line in sys.stdin:
    print(json.dumps(getattr(api, line.strip())()), flush=True)
`;

test("hermes plugin: the dashboard starts no daemon, shows it as down, and recovers (#126)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const env = { ...d.env, LOAD_LOCK_NO_SPAWN: "0" };
  const routes = (noSpawn: string) => {
    const python = trackChild(
      spawn("python3", ["-B", "-c", ROUTES_DRIVER, join(pluginDir, "dashboard", "plugin_api.py"), process.execPath, cliMainPath], {
        env: { ...d.env, LOAD_LOCK_NO_SPAWN: noSpawn },
        stdio: ["pipe", "pipe", "inherit"],
      }),
      t,
    );
    const lines = createInterface({ input: python.stdout! })[Symbol.asyncIterator]();
    return async (route: string) => {
      python.stdin!.write(route + "\n");
      return JSON.parse((await lines.next()).value as string);
    };
  };
  const get = routes("0");
  assert.equal((await get("snapshot")).ok, true);

  await d.stop();
  for (const route of ["snapshot", "machine", "events"]) {
    const { ok, error } = await get(route);
    assert.equal(ok, false, route);
    assert.match(error, /^the daemon is not running: .*next load-lock tool call.*load-lock service start/, route);
  }
  await delay(1_500);
  assert.deepEqual(daemonsIn([d.dir]), []);
  assert.match((await routes("1")("snapshot")).error, /LOAD_LOCK_NO_SPAWN is set/, "a client-only Hermes keeps the explanation of the CLI");

  assert.equal((await runCli({ env }, ["status"])).code, 0);
  assert.equal((await get("snapshot")).ok, true);
});

test("hermes plugin: the dashboard pushes the changes, not the events before them", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  await c.request("acquire", { agentId: "a", opKey: "before", reason: "test" });
  const pidFile = join(d.dir, "tail.pid");
  const cli = join(d.dir, "tail.mjs");
  writeFileSync(
    cli,
    `import { writeFileSync } from "node:fs";
     writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
     await import(${JSON.stringify(pathToFileURL(cliMainPath).href)});`,
  );
  const python = trackChild(
    spawn("python3", ["-B", "-c", PUSH_DRIVER, join(pluginDir, "dashboard", "plugin_api.py"), process.execPath, cli], {
      env: { ...d.env, LOAD_LOCK_NO_SPAWN: "1" },
      stdio: ["ignore", "pipe", "inherit"],
    }),
    t,
  );
  const lines = createInterface({ input: python.stdout! })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, "watch_started");
  await c.request("acquire", { agentId: "a", opKey: "after", reason: "test" });
  assert.equal((await lines.next()).value, "queued");

  const tail = Number(readFileSync(pidFile, "utf8"));
  onCleanup(t, () => processAlive(tail) && process.kill(tail, "SIGKILL"));
  python.kill("SIGKILL");
  await until("the tail ends with the Hermes that started it", async () => !processAlive(tail));
});

test("hermes plugin: both dashboards show the outcome of a release (#36)", () => {
  for (const rel of ["dashboard/dist/index.js", "desktop/plugin.js"]) assert.match(read(rel), /ev\.outcome, ev\.detail\]/, rel);
});

test("hermes plugin: dashboard surface is coherent", () => {
  const dashboard = JSON.parse(read("dashboard/manifest.json"));
  assert.equal(dashboard.name, "load-lock");
  assert.equal(dashboard.api, "plugin_api.py");
  assert.equal(dashboard.entry, "dist/index.js");
  assert.equal(dashboard.css, "dist/style.css");
  assert.equal(dashboard.tab.path, "/load-lock");

  const api = read("dashboard/plugin_api.py");
  assert.match(api, /router = APIRouter\(\)/, "dashboard api must export a FastAPI router");
  for (const route of ["/snapshot", "/machine", "/events"]) {
    assert.match(api, new RegExp(`@router\\.get\\("${route.replace("/", "\\/")}"\\)`), `missing route ${route}`);
  }

  const js = read("dashboard/dist/index.js");
  assert.match(js, /register\("load-lock"/, "frontend must register the load-lock page");
  assert.doesNotMatch(js, /<[A-Z][A-Za-z]*>/, "no JSX allowed: the SDK ships plain React only");
});

test("hermes plugin: desktop half is coherent", () => {
  const plugin = read("desktop/plugin.js");

  // Import allowlist enforced by the desktop runtime loader: only
  // '@hermes/plugin-sdk' and 'react*' may appear in import statements.
  const imports = [...plugin.matchAll(/^\s*import\s+(?:[^;]+?\s+from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(imports.length >= 3, "desktop plugin should import the SDK and react");
  for (const spec of imports) {
    assert.ok(
      spec === "@hermes/plugin-sdk" || spec.startsWith("react"),
      `desktop plugin may only import @hermes/plugin-sdk and react*, found "${spec}"`,
    );
  }
  assert.doesNotMatch(plugin, /<[A-Z][A-Za-z]*>/, "no JSX syntax: use jsx()/jsxs() from react/jsx-runtime");
  // jsx()/jsxs() take children only via props.children; a third positional
  // argument is the key, so `jsxs(type, props, [kids])` renders an empty element.
  assert.doesNotMatch(
    plugin,
    /\bjsxs?\([^()]*\{[^{}]*\}\s*,\s*\[/,
    "jsx()/jsxs() positional children are dropped: pass children in props or use h()",
  );

  // Default HermesPlugin export with the load-lock id and a register().
  assert.match(plugin, /const ID = ["']load-lock["']/, "missing ID constant");
  assert.match(plugin, /export default \{[\s\S]*id: ID,/, "missing default HermesPlugin export with id");
  assert.match(plugin, /register\(ctx\)/, "missing register(ctx)");

  // The three contributions: pane + status-bar chip + palette row.
  assert.match(plugin, /area: PANES_AREA/, "pane contribution missing");
  assert.match(plugin, /area: STATUSBAR_AREAS\.right/, "status-bar chip contribution missing");
  assert.match(plugin, /area: PALETTE_AREA/, "palette contribution missing");
  // Chip reveals the pane via its namespaced id (<pluginId>:<localId>).
  assert.match(plugin, /PANE_ID = [`"'](?:\$\{ID\}:pane|load-lock:pane)[`"']/, "pane id must be the namespaced load-lock:pane");
  assert.match(plugin, /host\.revealPane\(/, "chip/palette must reveal the pane via host.revealPane");
});

test("hermes plugin: launcher pins are in sync with package.json", async () => {
  const root = join(here, "..", "..");
  const { checkPins, readPackageVersion } = await import(join(root, "scripts", "check-pins.mjs"));
  const problems = checkPins(root, readPackageVersion(root));
  assert.deepEqual(problems, [], "version pins out of sync — run `node scripts/check-pins.mjs --write`");
});
