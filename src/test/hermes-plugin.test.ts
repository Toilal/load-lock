import { type CleanupScope, cliMainPath, type DaemonHandle, daemonsIn, delay, onCleanup, runCli, spawnSleep, startDaemon, startShortLeaseDaemon, tempDir, trackChild, until } from "./testutil.js";
import type { EntrySnapshot } from "../shared/protocol.js";
import test from "node:test";
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NO_DAEMON_BRIEF } from "../shared/client.js";
import { TOOLS } from "../tools/table.js";
import { acquireNextAction } from "../shared/next-action.js";

/**
 * Checks of the Hermes plugin (plugins/hermes).
 *
 * The plugin is Python + JSON + browser JS: its jobs run here where python3 is
 * installed, and the layout checks keep the parts that MUST
 * agree from drifting: the manifest's declared tools, the registered
 * handlers, the tool schemas, the dashboard manifest, and the launcher
 * version pins (verified against package.json via scripts/check-pins.mjs).
 */

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, "..", "..", "plugins", "hermes");
const read = (rel: string) => readFileSync(join(pluginDir, rel), "utf8");

const noPython = spawnSync("python3", ["--version"]).status !== 0 && "python3 is not installed";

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
    ["on_session_finalize", "post_compaction", "pre_llm_call", "pre_tool_call"],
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

/** Runs h_* calls, one [name, args, context] per line on stdin, one JSON answer per line on stdout. */
const DRIVER = `
import importlib.util, json, sys, threading, time, types
root, node, cli = sys.argv[1:4]
package = types.ModuleType("hermes"); package.__path__ = [root]; sys.modules["hermes"] = package
from hermes import runtime, tools
runtime.resolve_runtime = lambda *a, **k: ([node, cli], "test")
call_cli = runtime.call_cli
def fail_pending(args):
    runtime.call_cli = lambda a, **k: {"ok": False, "exit_code": 70, "stderr": "pending failed"} if args["on"] and a[0] == "pending" else call_cli(a, **k)
tools.fail_pending = fail_pending
runtime.terminal_backend = lambda: "local"
def start_heartbeat(args):
    tools.HEARTBEAT.interval_s = 0.2
    tools.HEARTBEAT.window_s = 0
    if "held_window_s" in args: tools.HEARTBEAT.held_window_s = args["held_window_s"]
    tools.HEARTBEAT.start()
tools.start_heartbeat = start_heartbeat
def stop_once_exited(args):
    """h_job_stop while the daemon is too slow to say what the process that has exited left."""
    tools._SETTLE_S = 0.2
    ask, stopped = tools._permit_holder, threading.Event()
    tools._permit_holder = lambda token: stopped.wait(20) and ask(token)
    job = tools.JOBS.get(tools.h_run_with_permit(args)["job_id"])
    while job.exited_at is None: time.sleep(0.01)
    assert not job.done.is_set()
    stop = tools.h_job_stop({"job_id": job.id})
    stopped.set()
    end = tools.h_wait_for_completion({"job_id": job.id, "timeout_ms": 20000})
    tools._permit_holder = ask
    return {"stop": stop, "end": end}
tools.stop_once_exited = stop_once_exited
def preload_run(args):
    runtime.resolve_runtime = lambda *a, **k: ([node, *(["--require", args["file"]] if args["file"] else []), cli], "test")
tools.preload_run = preload_run
tools.slash = lambda args: json.loads(tools.slash_load_lock(**args))
hooks = {}
class Context:
    def register_hook(self, event, callback): hooks[event] = callback
    def __getattr__(self, name): return lambda *a, **k: None
settings = runtime.get_settings
runtime.get_settings = lambda: {**settings(), "heartbeat": False}
plugin = importlib.util.module_from_spec(importlib.util.spec_from_file_location("hermes", root + "/__init__.py"))
plugin.__spec__.loader.exec_module(plugin)
plugin.register(Context())
runtime.get_settings = settings
def fire(event):
    return lambda args: hooks[event](**args) if event in hooks else None
tools.end_turn = fire("on_session_end")
tools.end_session = fire("on_session_finalize")
tools.first_turn = lambda args: tools.pre_llm_call(is_first_turn=True, **args)
tools.next_turn = lambda args: tools.pre_llm_call(is_first_turn=False, **args)
tools.compact = lambda args: tools.post_compaction(**args)
for line in sys.stdin:
    name, args, *context = json.loads(line)
    print(json.dumps(getattr(tools, name)(args, **(context[0] if context else {}))), flush=True)
`;

/** Calls the plugin's handlers, in one Python process, against the daemon. */
function hermesTools(d: DaemonHandle, t: CleanupScope, noSpawn = "1"): ((name: string, args: unknown, context?: Record<string, string>) => Promise<any>) & { hermes: ChildProcess } {
  const python = trackChild(
    spawn("python3", ["-B", "-c", DRIVER, pluginDir, process.execPath, cliMainPath], { env: { ...d.env, LOAD_LOCK_NO_SPAWN: noSpawn }, stdio: ["pipe", "pipe", "inherit"], detached: true }),
    t,
  );
  const lines = createInterface({ input: python.stdout! })[Symbol.asyncIterator]();
  const call = async (name: string, args: unknown, context = {}) => {
    python.stdin!.write(JSON.stringify([name, args, context]) + "\n");
    return JSON.parse((await lines.next()).value as string);
  };
  return Object.assign(call, { hermes: python });
}

/** The files of the outputs of the jobs. */
const outputs = (d: DaemonHandle) => (existsSync(join(d.dir, "jobs")) ? readdirSync(join(d.dir, "jobs")) : []);

test("hermes plugin: job results say what became of the command and its permit", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const tmp = tempDir("ll-hermes-tmp-", t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const acquire = async (opKey: string): Promise<string> =>
    (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
  const holders = async (): Promise<any[]> => (await c.request("status")).pools[0].holders;

  const call = hermesTools({ ...d, env: { ...d.env, TMPDIR: tmp } }, t);
  const run = async (permit: string, command: string, more = {}) =>
    call("h_run_with_permit", { permit_token: permit, command, wait: true, wait_timeout_ms: 20_000, ...more });
  const outcome = (r: any) => [r.state, r.ok, r.exit_code, r.permit_released];

  assert.deepEqual(outcome(await run("prm_bogus", "true")), ["failed", false, 69, true], "unknown permit");
  assert.deepEqual(outcome(await run(await acquire("ok"), "exit 3")), ["finished", true, 3, true]);
  assert.deepEqual(outcome(await run(await acquire("signal"), "kill -TERM $$")), ["finished", true, 143, true]);

  const long = await run(await acquire("stopped"), "sleep 60", { wait: false });
  for (let i = 0; i < 2; i++) await call("h_job_stop", { job_id: long.job_id });
  const stopped = await call("h_wait_for_completion", { job_id: long.job_id, timeout_ms: 20_000 });
  assert.deepEqual([stopped.state, stopped.cause, stopped.permit_released], ["stopped_by_request", "stopped", true]);

  const late = await call("stop_once_exited", { permit_token: await acquire("late"), command: "sleep 1" });
  assert.equal(late.stop.stopping, false, "nothing known to stop");
  assert.deepEqual([late.end.state, late.end.cause, late.end.permit_released], ["finished", "job_ended", true]);

  const missing = join(d.dir, "missing");
  const cwd = await run(await acquire("cwd"), "true", { cwd: missing });
  assert.deepEqual(outcome(cwd), ["failed", false, 127, true]);
  assert.ok(cwd.error.includes(missing), cwd.error);
  assert.deepEqual(await holders(), []);

  const dots = await run(await acquire("dots"), "echo first; for i in $(seq 300); do printf .; sleep 0.002; done");
  assert.match(dots.output_tail, /^first\n\.{300}$/, "small writes all stay in the tail");
  assert.deepEqual(outputs(d), [], "no output is left");

  const permit = await acquire("background");
  const bg = await run(permit, "printf unterminated >&2; sleep 60 >/dev/null 2>&1 & true");
  const [holder] = await holders();
  onCleanup(t, () => processAlive(-holder.pgid) && process.kill(-holder.pgid, "SIGKILL"));
  assert.deepEqual(outcome(bg), ["finished", true, 0, false]);
  assert.ok(bg.next_action.includes(`request ${holder.requestId}, process group ${holder.pgid}`), bg.next_action);

  const busy = await run(permit, "true");
  assert.deepEqual(outcome(busy), ["failed", false, 69, false]);
  assert.match(busy.error, /permit already in use/);
  await call("fail_pending", { on: true });
  const unasked = await run(permit, "true");
  assert.equal(unasked.permit_released, false);
  assert.match(unasked.next_action, /could not be asked \(pending failed\)/);
  await call("fail_pending", { on: false });

  const refused = await call("h_job_stop", { job_id: busy.job_id });
  assert.deepEqual([refused.stopping, refused.permit_released], [false, false], "the processes are those of another job");
  assert.ok(refused.note.includes(`process group ${holder.pgid}`), refused.note);
  assert.equal((await call("h_job_stop", { job_id: bg.job_id })).stopping, true);
  await until("the background processes are gone", async () => (await holders()).length === 0);
  for (const [tool, input] of [["h_wait_for_completion", { job_id: bg.job_id }], ["h_job_stop", { job_id: bg.job_id }]] as const) {
    assert.equal((await call(tool, input)).permit_released, true, `${tool} asks again`);
  }

  await until("the output of the background processes is removed", () => outputs(d).length === 0, 15_000, 50);
  assert.equal((await call("h_job_status", { job_id: bg.job_id })).output_tail, bg.output_tail);

  for (const code of [65, 69, 127]) {
    const own = await run(await acquire(`own ${code}`), `echo 'load-lock: permit no longer startable (gone)' >&2; exit ${code}`);
    assert.deepEqual([...outcome(own), own.error], ["finished", true, code, true, undefined], "the command ran, whatever it says and exits with");
  }

  const inner = "echo 'load-lock: permit already in use (permit is running_tracked; cannot start)' >&2";
  assert.deepEqual(outcome(await run(await acquire("inner"), `${inner}; true`)), ["finished", true, 0, true], "the command's own notes");

  const tracked = join(d.dir, "tracked");
  const killing = run(await acquire("killed"), `for i in $(seq 400); do [ -e '${tracked}' ] && break; sleep 0.05; done; kill -KILL $PPID; exec sleep 60`);
  await until("the permit is tracked", async () => (await holders())[0]?.phase === "running_tracked");
  const [orphan] = await holders();
  onCleanup(t, () => process.kill(-orphan.pgid, "SIGKILL"));
  writeFileSync(tracked, "");
  assert.deepEqual(outcome(await killing), ["finished", true, -9, false], "load-lock run killed, its command alive");
  await c.request("release", { permitToken: (await c.request("pending", { agentId: "hermes" })).held[0].permitToken });

  const lost = await acquire("lost");
  await d.stop();
  const unreachable = await run(lost, "true");
  assert.equal(unreachable.permit_released, false);
  assert.match(unreachable.next_action, /could not be asked/);
  assert.deepEqual([unreachable.state, unreachable.exit_code], ["failed", 70], "the command was not started");
  assert.deepEqual(readdirSync(tmp), [], "no status file is left");
});

const deaths: [string, (hermes: ChildProcess) => unknown][] = [
  ["ends", (hermes) => hermes.stdin!.end()],
  ["is killed", (hermes) => hermes.kill("SIGKILL")],
  ["is interrupted from its terminal", (hermes) => process.kill(-hermes.pid!, "SIGINT")],
];
for (const [death, end] of deaths) {
  test(`hermes plugin: a job that keeps writing goes to its end when Hermes ${death}, and a later job removes its output (#142)`, { skip: noPython }, async (t) => {
    // Only the run releases the permit in time.
    const d = await startDaemon(t, undefined, undefined, { LOAD_LOCK_SWEEP_MS: "60000" });
    const tmp = tempDir("ll-hermes-tmp-", t);
    const c = d.client();
    onCleanup(t, () => c.close());
    const permit = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
    const call = hermesTools({ ...d, env: { ...d.env, TMPDIR: tmp } }, t);
    const done = join(d.dir, "done");
    const job = await call("h_run_with_permit", { permit_token: await permit("job"), command: `for i in $(seq 25); do echo $i || exit 1; sleep 0.2; done; touch '${done}'` });
    assert.equal(job.state, "running");
    await until("the permit is tracked", async () => (await c.request("status")).pools[0].holders[0]?.phase === "running_tracked");
    end(call.hermes);
    await until("Hermes is gone", () => call.hermes.exitCode !== null || call.hermes.signalCode !== null);
    // The run then warns that it cannot write its status file, and nobody reads that.
    for (const name of readdirSync(tmp)) rmSync(join(tmp, name), { recursive: true });
    assert.equal(existsSync(done), false, "Hermes is gone before the job ends");

    await until("the job reaches its last command", () => existsSync(done), 15_000, 50);
    await until("the permit is released", async () => (await c.request("status")).pools[0].holders.length === 0, 5_000, 50);
    const released = (await c.request("events")).events.filter((e: any) => e.type === "released");
    assert.deepEqual(released.map((e: any) => e.outcome), ["success"], "by the run, which knows the outcome");

    const [left] = outputs(d);
    const path = join(d.dir, "jobs", left);
    assert.match(readFileSync(path, "utf8"), /^1\n2\n[^]*\n25\n$/);
    const old = new Date(Date.now() - 25 * 3600_000);
    utimesSync(path, old, old);
    const later = await hermesTools(d, t)("h_run_with_permit", { permit_token: await permit("later"), command: "echo ok", wait: true, wait_timeout_ms: 20_000 });
    assert.equal(later.output_tail, "ok\n");
    assert.deepEqual(outputs(d), []);
  });
}

test("hermes plugin: the output of a job is read from its file while it runs, and bounded (#142)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools(d, t);
  const permit = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry.permitToken;
  const go = join(d.dir, "go");
  const cut = await call("h_run_with_permit", { permit_token: await permit("cut"), command: `printf 'a\\342\\202'; while [ ! -e '${go}' ]; do sleep 0.05; done; printf '\\254'; exit 4` });
  await until("it writes", async () => (await call("h_job_status", { job_id: cut.job_id })).output_tail === "a");
  assert.equal(outputs(d).length, 1);
  writeFileSync(go, "");
  const ended = await call("h_wait_for_completion", { job_id: cut.job_id, timeout_ms: 20_000 });
  assert.deepEqual([ended.output_tail, ended.exit_code, ended.permit_released], ["a€", 4, true]);
  assert.deepEqual(outputs(d), []);

  for (const offset of [0, 1, 2, 3]) {
    const file = join(d.dir, "text");
    writeFileSync(file, "🔒".repeat(9_000) + "x".repeat(offset));
    const { output_tail } = await call("h_run_with_permit", { permit_token: await permit(`long ${offset}`), command: `cat '${file}'`, wait: true, wait_timeout_ms: 20_000 });
    assert.equal(output_tail, "🔒".repeat(4_000 - offset) + "x".repeat(offset));
  }

  rmSync(join(d.dir, "jobs"), { recursive: true });
  writeFileSync(join(d.dir, "jobs"), "mine");
  const piped = await call("h_run_with_permit", { permit_token: await permit("piped"), command: "echo out; echo err >&2; exit 3", wait: true, wait_timeout_ms: 20_000 });
  assert.deepEqual([piped.output_tail.split("\n").sort(), piped.exit_code], [["", "err", "out"], 3], "no file can be made");
});

test("hermes plugin: a job stopped before its command starts gives its permit back (#107)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const call = hermesTools(d, t);
  const acquire = async (opKey: string) => (await c.request("acquire", { agentId: "hermes", opKey, reason: "test" })).entry;
  const held = async () => (await c.request("status")).pools[0].holders.map((h: EntrySnapshot) => [h.requestId, h.phase]);
  const ran = join(d.dir, "ran");
  const slow = {
    "before it handles signals": (marker: string) => `require("node:fs").writeFileSync(${marker}, ""); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);`,
    "before it reaches the daemon": (marker: string) => `
      const { connect } = require("node:net").Socket.prototype;
      require("node:net").Socket.prototype.connect = function (...args) { setTimeout(() => connect.apply(this, args), 30_000); return this; };
      process.on("newListener", (event) => event === "SIGINT" && setImmediate(() => require("node:fs").writeFileSync(${marker}, "")));`,
  };
  for (const [when, script] of Object.entries(slow)) {
    const marker = join(d.dir, `${when}.marker`);
    const file = join(d.dir, `${when}.cjs`);
    writeFileSync(file, `if (process.argv[2] === "run") { ${script(JSON.stringify(marker))} }`);
    const { requestId, permitToken } = await acquire(when);
    await call("preload_run", { file });
    const job = await call("h_run_with_permit", { permit_token: permitToken, command: `touch '${ran}'` });
    await until("the run is on its way", () => existsSync(marker));
    assert.deepEqual(await held(), [[requestId, "claimed"]], when);
    await call("preload_run", { file: null });
    await call("h_job_stop", { job_id: job.job_id });
    const end = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
    assert.deepEqual([end.state, end.cause, end.permit_released], ["stopped_by_request", "stopped", true], `${when}: ${end.next_action}`);
    assert.deepEqual(await held(), [], when);
  }
  assert.equal(existsSync(ran), false);
});

test("hermes plugin: the end of a stopped job is told once the daemon has seen it (#107)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t, undefined, undefined, { LOAD_LOCK_SWEEP_MS: "60000" });
  const c = d.client();
  const call = hermesTools(d, t);
  const ready = join(d.dir, "ready");
  const { permitToken } = (await c.request("acquire", { agentId: "hermes", opKey: "K", reason: "test" })).entry;
  const job = await call("h_run_with_permit", { permit_token: permitToken, command: `(trap 'sleep 1; exit' TERM; touch '${ready}'; while :; do sleep 0.05; done) & wait` });
  await until("the background process runs", () => existsSync(ready));
  const [{ pgid }] = (await c.request("status")).pools[0].holders;
  onCleanup(t, () => processAlive(-pgid!) && process.kill(-pgid!, "SIGKILL"));

  await call("h_job_stop", { job_id: job.job_id });
  await until("nothing of the job is left", () => !processAlive(-pgid!));
  await until("load-lock run has exited", async () => !(await call("h_job_status", { job_id: job.job_id })).running);
  assert.equal((await c.request("status")).pools[0].holders.length, 1, "the daemon has not seen it");
  const checked = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 0 });
  assert.doesNotMatch(checked.next_action, /still run/);
  const waiting = call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
  await delay(500);
  await c.request("release", { permitToken }); // as the sweep does
  const end = await waiting;
  assert.deepEqual([end.state, end.permit_released], ["stopped_by_request", true], end.next_action);
});

test("hermes plugin: a stop that follows the end of the command does not say that it stopped it (#129)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  const call = hermesTools(d, t);
  const { requestId, permitToken } = (await c.request("acquire", { agentId: "hermes", opKey: "K", reason: "test" })).entry;
  const go = join(d.dir, "go");
  const command = `(trap 'sleep 0.3; exit' TERM; while :; do sleep 0.05; done) >/dev/null 2>&1 & while [ ! -e '${go}' ]; do sleep 0.05; done`;
  const job = await call("h_run_with_permit", { permit_token: permitToken, command });
  await until("the permit is tracked", async () => (await c.request("status")).pools[0].holders[0]?.phase === "running_tracked");
  const [{ pid, pgid }] = (await c.request("status")).pools[0].holders;
  onCleanup(t, () => processAlive(-pgid!) && process.kill(-pgid!, "SIGKILL"));
  writeFileSync(go, "");
  await until("the command has ended", () => !processAlive(pid!), 15_000, 5);
  await delay(100);

  for (let i = 0; i < 2; i++) assert.equal((await call("h_job_stop", { job_id: job.job_id })).stopping, true);
  const end = await call("h_wait_for_completion", { job_id: job.job_id, timeout_ms: 20_000 });
  assert.deepEqual([end.state, end.cause, end.exit_code], ["finished", "job_ended", 0]);
  await until(`nothing holds ${requestId}`, async () => (await c.request("status")).pools[0].holders.length === 0);
  assert.equal(processAlive(-pgid!), false);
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

/** Whether a lease moves within `ms`. */
const leaseMoves = async (lease: () => Promise<number | undefined>, ms = 1_500): Promise<boolean> => {
  const before = await lease();
  await delay(ms);
  return (await lease()) !== before;
};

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
  const changes = { guidance: { heavy_work_heuristic: "--all" } };
  assert.equal((await call("h_configure", { expected_version: version, reason: "--why", author: "--author", changes })).ok, true);
  assert.equal((await c.request("get_config")).config.guidance.heavyWorkHeuristic, "--all");
  const changed = (await c.request("events")).events.find((e: any) => e.type === "config_changed");
  assert.equal(changed.detail, "by --author: --why");

  assert.match((await call("h_status", { pool: "--gpu" })).stderr, /unknown pool.*--gpu/);
});

test("hermes plugin: text that is not ASCII reaches the daemon and the command as written, whatever the locale (#159)", { skip: noPython }, async (t) => {
  const d = await startDaemon(t);
  const c = d.client();
  onCleanup(t, () => c.close());
  const call = hermesTools({ ...d, env: { ...d.env, LC_ALL: "C", PYTHONUTF8: "0", PYTHONCOERCECLOCALE: "0", PYTHONIOENCODING: "utf-8" } }, t);
  const cwd = join(d.dir, "été");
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

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
