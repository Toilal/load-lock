import { type CleanupScope, cliMainPath, type DaemonHandle, trackChild } from "./testutil.js";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

/** The handlers of the Hermes plugin (plugins/hermes), run by python3 without Hermes. */

export const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "plugins", "hermes");

export const noPython = spawnSync("python3", ["--version"]).status !== 0 && "python3 is not installed";

/** Runs h_* calls, one [name, args, context] per line on stdin, one JSON answer per line on stdout. */
export const DRIVER = `
import importlib.util, json, sys, threading, time, types
root, node, cli_path = sys.argv[1:4]
package = types.ModuleType("hermes"); package.__path__ = [root]; sys.modules["hermes"] = package
from hermes import runtime, tools
runtime.resolve_runtime = lambda *a, **k: ([node, cli_path], "test")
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
    runtime.resolve_runtime = lambda *a, **k: ([node, *(["--require", args["file"]] if args["file"] else []), cli_path], "test")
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
def cli(args):
    """Runs load-lock as a command of the terminal does."""
    return json.loads(call_cli.__globals__["subprocess"].run([node, cli_path, *args["args"], "--json"], capture_output=True, timeout=30).stdout)
tools.cli = cli
def terminal(args):
    """Runs a command with the terminal of Hermes: what the plugin says, and whether it let it start."""
    call = {"tool_name": "terminal", "args": args["args"], "task_id": "", "session_id": "s1", "tool_call_id": args["id"]}
    verdict = hooks["pre_tool_call"](**call)
    if verdict: return {"started": False, "told": verdict["message"], "action": verdict["action"]}
    result = hooks["transform_tool_result"](**call, result=json.dumps({"output": "the output", "exit_code": 0}))
    if result is None: return {"started": True, "told": ""}
    result = json.loads(result)
    assert result["output"] == "the output"
    return {"started": True, "told": result["load_lock"]}
tools.terminal = terminal
tools.end_turn = fire("on_session_end")
tools.end_session = fire("on_session_finalize")
tools.first_turn = lambda args: tools.pre_llm_call(is_first_turn=True, **args)
tools.next_turn = lambda args: tools.pre_llm_call(is_first_turn=False, **args)
def work_in(args):
    """The working directory Hermes gives for the session."""
    cwd = types.ModuleType("agent.runtime_cwd"); cwd.resolve_agent_cwd = lambda: args["cwd"]
    sys.modules.update({"agent": types.ModuleType("agent"), "agent.runtime_cwd": cwd})
tools.work_in = work_in
tools.compact = lambda args: tools.post_compaction(**args)
for line in sys.stdin:
    name, args, *context = json.loads(line)
    print(json.dumps(getattr(tools, name)(args, **(context[0] if context else {}))), flush=True)
`;

/** Calls the plugin's handlers, in one Python process, against the daemon. */
export function hermesTools(d: Pick<DaemonHandle, "env">, t: CleanupScope, noSpawn = "1"): ((name: string, args: unknown, context?: Record<string, string>) => Promise<any>) & { hermes: ChildProcess } {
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

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
