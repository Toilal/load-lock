"""The handlers of the Hermes plugin, run against fake_cli.py.

python3 -m unittest discover -s src/test/hermes
"""

import codecs
import errno
import functools
import importlib.util
import json
import locale
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
PLUGIN = HERE.parents[2] / "plugins" / "hermes"


def load(name, path, **options):
    spec = importlib.util.spec_from_file_location(name, path, **options)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


plugin = load("load_lock_plugin", PLUGIN / "__init__.py", submodule_search_locations=[str(PLUGIN)])
runtime, tools = plugin.runtime, plugin.tools


def under_the_c_locale(test):
    """Runs the test in a Python of its own, whose text encoding is ASCII: it is chosen when Python starts."""

    @functools.wraps(test)
    def run(self):
        if os.environ.get("LOAD_LOCK_TEST_C_LOCALE"):
            self.assertEqual(codecs.lookup(locale.getpreferredencoding(False)).name, "ascii")
            return test(self)
        env = {**os.environ, "LC_ALL": "C", "PYTHONUTF8": "0", "PYTHONCOERCECLOCALE": "0", "LOAD_LOCK_TEST_C_LOCALE": "1"}
        name = f"{Path(__file__).stem}.{type(self).__name__}.{test.__name__}"
        proc = subprocess.run([sys.executable, "-B", "-m", "unittest", name], cwd=HERE, env=env, capture_output=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode("utf-8", "replace"))

    return run


class FakeCli(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(prefix="load-lock-hermes-"))
        self.addCleanup(shutil.rmtree, self.dir)
        self.settings = dict(runtime.DEFAULTS)
        for patch in (
            mock.patch.dict(os.environ, {"LOAD_LOCK_FAKE_DIR": str(self.dir), "HOME": str(self.dir)}),
            mock.patch.object(runtime, "resolve_runtime", lambda *a, **k: ([sys.executable, "-B", str(HERE / "fake_cli.py")], "test")),
            mock.patch.object(runtime, "get_settings", lambda: self.settings),
            mock.patch.object(runtime, "terminal_backend", lambda: "local"),
            mock.patch.object(tools, "_KILL_AFTER_S", 0.3),
        ):
            patch.start()
            self.addCleanup(patch.stop)
        self.answers()

    def answers(self, **by_command):
        (self.dir / "answers.json").write_text(json.dumps(by_command))

    def calls(self):
        return [json.loads(line) for line in (self.dir / "calls").read_text().splitlines()]


class Waits(FakeCli):
    def wait(self, state, exit_code, **fields):
        self.answers(wait={"exit": exit_code, "stdout": {"state": state, "request_id": "r", **fields}, "stderr": f"load-lock: wait: request is {state}"})
        return tools.h_wait_for_turn({"request_id": "r"}, session_id="s1")

    def test_every_resolution_is_an_answer(self):
        for state, code in (("still_queued", 68), ("paused", 69), ("cancelled", 69), ("reclaimed", 69), ("not_found", 69)):
            with self.subTest(state):
                got = self.wait(state, code, next_action="Call rejoin(request_id).", detail="why", queue_position=2, holders=[{"agentId": "a"}])
                self.assertEqual((got["ok"], got["state"], got["exit_code"]), (True, state, code))
                self.assertEqual(got["next_action"], "Call load_lock_rejoin(request_id).")
                self.assertEqual((got["detail"], got["queue_position"], got["holders"]), ("why", 2, [{"agent_id": "a"}]))
                self.assertNotIn("stderr", got)

    def test_advice_of_a_cli_that_gives_it_as_detail(self):
        got = self.wait("paused", 69, detail="Call rejoin(request_id).")
        self.assertEqual((got["next_action"], got.get("detail")), ("Call load_lock_rejoin(request_id).", None))
        self.answers(wait={
            "exit": 69,
            "stdout": {"state": "cancelled", "request_id": "r", "detail": "request ended via cancelled event while waiting"},
            "stderr": "load-lock: wait: request is cancelled — The request was cancelled. acquire again when you are ready.",
        })
        got = tools.h_wait_for_turn({"request_id": "r"}, session_id="s1")
        self.assertEqual(
            (got["next_action"], got["detail"]),
            ("The request was cancelled. acquire again when you are ready.", "request ended via cancelled event while waiting"),
        )
        self.answers(wait={
            "exit": 68,
            "stdout": {"state": "still_running", "request_id": "r", "detail": "wait budget elapsed; call again"},
            "stderr": "load-lock: wait: job still running after 5ms (checkpoint — call again)",
        })
        got = tools.h_wait_for_completion({"request_id": "r"}, session_id="s1")
        self.assertEqual((got["ok"], got["next_action"]), (True, "wait budget elapsed; call again"))

    def test_the_owner_of_a_request_is_named_as_it_is(self):
        owner = "it's-job_status"
        got = self.wait("not_found", 69, next_action="wait for it with --agent 'it'\\''s-job_status'.", detail="why", owner_agent_id=owner)
        self.assertEqual((got["ok"], got["owner_agent_id"], got["detail"]), (True, owner, "why"))
        self.assertTrue(got["next_action"].endswith(f'with agent_id "{owner}".'), got["next_action"])

    def test_a_failure_stays_one(self):
        self.answers(wait={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        got = tools.h_wait_for_turn({"request_id": "r"}, session_id="s1")
        self.assertEqual((got["ok"], got["stderr"]), (False, "load-lock: daemon unreachable"))
        self.answers(pending={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        got = tools.h_wait_for_turn({}, session_id="s1")
        self.assertEqual((got["ok"], got["stderr"]), (False, "load-lock: daemon unreachable"))

    def test_nothing_to_wait_for(self):
        got = tools.h_wait_for_turn({}, session_id="s1")
        self.assertEqual((got["ok"], got["state"]), (True, "not_found"))

    def test_completion_of_a_tracked_job(self):
        for state, code in (("finished", 0), ("still_running", 68), ("job_unknown", 69), ("stopped_by_request", 69)):
            with self.subTest(state):
                self.answers(wait={"exit": code, "stdout": {"state": state, "next_action": "call wait_for_completion again"}})
                got = tools.h_wait_for_completion({"request_id": "r"}, session_id="s1")
                self.assertEqual((got["ok"], got["state"], got["next_action"]), (True, state, "call load_lock_wait_for_completion again"))


class Requests(FakeCli):
    def test_pending_asks_for_the_session(self):
        self.answers(pending={"stdout": {"offers": [], "queue": [{"requestId": "r", "position": 1}], "paused": [], "held": []}})
        got = tools.h_pending({}, session_id="s1")
        self.assertEqual((got["ok"], got["queue"]), (True, [{"request_id": "r", "position": 1}]))
        self.assertEqual(self.calls(), [["pending", "--agent=hermes:s1", "--json"]])

    def test_refused_requests_get_no_advice_to_go_on(self):
        refused = {"exit": 65, "stderr": "load-lock: refused"}
        self.answers(claim=refused, rejoin=refused)
        for got in (tools.h_claim({"offer_token": "o"}), tools.h_rejoin({"request_id": "r"})):
            self.assertEqual((got["ok"], got.get("next_action")), (False, None))

    def test_pool_setting(self):
        self.settings["pool"] = "gpu"
        self.answers(acquire={"stdout": {"state": "granted"}})
        for args in ({}, {"pool": "io"}):
            tools.h_acquire({"reason": "r", "op_key": "k", **args}, session_id="s1")
        self.assertEqual([arg for call in self.calls() for arg in call if arg.startswith("--pool")], ["--pool=gpu", "--pool=io"])

    def test_a_cli_without_a_weight_is_not_given_one_and_the_answer_says_so(self):
        def acquire(**args):
            (self.dir / "calls").unlink(missing_ok=True)
            got = tools.h_acquire({"reason": "r", "op_key": "k", **args}, session_id="s1")
            return got, [arg for call in self.calls() for arg in call if arg.startswith("--weight")]

        granted = {"stdout": {"state": "granted", "entry": {"weight": 1}}}
        self.answers(acquire=granted)
        got, passed = acquire(weight=2)
        self.assertEqual((got["ok"], got["weight"], passed), (True, 1, []))
        self.assertIn("the weight of 2 was not passed", got["weight_note"])
        for args in ({}, {"weight": 1}):
            got, passed = acquire(**args)
            self.assertEqual((got.get("weight_note"), passed), (None, []))
        self.answers(acquire=granted, help={"stdout": "[--weight <n>]"})
        got, passed = acquire(weight=2)
        self.assertEqual((got.get("weight_note"), passed), (None, ["--weight=2"]))

    def test_nothing_is_acquired_when_the_cli_does_not_say_whether_it_takes_a_weight(self):
        self.answers(acquire={"stdout": {"state": "granted"}}, help={"exit": 70, "stderr": "load-lock: out of order"})
        got = tools.h_acquire({"reason": "r", "op_key": "k", "weight": 2}, session_id="s1")
        self.assertEqual((got["ok"], got["exit_code"]), (False, 70))
        self.assertRegex(got["error"], "nothing was acquired.*load-lock: out of order")
        self.assertEqual([call[0] for call in self.calls()], ["help"])

    def test_the_command_is_passed_unless_the_cli_refuses_the_flag(self):
        flags = lambda: [[arg for arg in call if arg.startswith("--command")] for call in self.calls() if call[0] in ("acquire", "attach-pid")]
        granted = {"stdout": {"state": "granted", "entry": {}}}
        self.answers(acquire=granted, **{"attach-pid": {"stdout": {"entry": {}}}})
        tools.h_acquire({"reason": "r", "op_key": "k", "command": "npm test"}, session_id="s1")
        tools.h_attach_pid({"permit_token": "p", "pid": 1, "command": "--odd"}, session_id="s1")
        tools.h_attach_pid({"permit_token": "p", "pid": 1}, session_id="s1")
        self.assertEqual(flags(), [["--command=npm test"], ["--command=--odd"], []])

        (self.dir / "calls").unlink()
        for command in ("x" * 70_000, "é" * 40_000, "a\0b"):
            tools.h_attach_pid({"permit_token": "p", "pid": 1, "command": command}, session_id="s1")
        self.assertEqual(flags(), [[], [], []])

        (self.dir / "calls").unlink()
        refused = {"exit": 64, "stderr": "load-lock: acquire: unknown flag --command (it takes --help)"}
        self.answers(acquire=refused)
        tools.h_acquire({"reason": "r", "op_key": "k", "command": "npm test"}, session_id="s1")
        self.assertEqual(flags(), [["--command=npm test"], []])

    def test_a_value_that_starts_with_two_hyphens_is_that_of_its_flag(self):
        self.settings["pool"] = "--set"
        self.answers()
        for handler, args, flags in (
            (tools.h_acquire, {"reason": "--fast", "op_key": "--key", "label_prefix": "--label", "agent_id": "--me"},
             ["--reason=--fast", "--op-key=--key", "--label-prefix=--label", "--agent=--me", "--pool=--set"]),
            (tools.h_acquire, {"reason": "-h", "op_key": "--help", "pool": "--a=b"}, ["--reason=-h", "--op-key=--help", "--pool=--a=b"]),
            (tools.h_claim, {"offer_token": "--offer", "agent_id": "--me"}, ["--offer=--offer", "--agent=--me"]),
            (tools.h_decline, {"offer_token": "--offer"}, ["--offer=--offer"]),
            (tools.h_release, {"permit_token": "p", "outcome": "--odd", "reason": "--bail"}, ["--outcome=--odd", "--reason=--bail"]),
            (tools.h_cancel, {"request_id": "--r", "agent_id": "--me"}, ["--id=--r", "--agent=--me"]),
            (tools.h_rejoin, {"request_id": "--r", "agent_id": "--me"}, ["--id=--r", "--agent=--me"]),
            (tools.h_pending, {"agent_id": "--me"}, ["--agent=--me"]),
            (tools.h_wait_for_turn, {"request_id": "--r", "agent_id": "--me"}, ["--id=--r", "--agent=--me"]),
            (tools.h_wait_for_completion, {"request_id": "--r", "agent_id": "--me"}, ["--job=--r", "--agent=--me"]),
            (tools.h_status, {"pool": "--gpu"}, ["--pool=--gpu"]),
            (tools.h_configure, {"reason": "--why", "author": "--me", "expected_version": 1, "changes": {
                "pools": {"--gpu": {"capacity": 2}}, "guidance": {"heavy_work_heuristic": "--all"}}},
             ["--reason=--why", "--author=--me", "--pool=--gpu", "--heavy-work-heuristic=--all"]),
        ):
            with self.subTest(handler.__name__, args=args):
                (self.dir / "calls").unlink(missing_ok=True)
                handler(args, session_id="s1")
                passed = [arg for call in self.calls() for arg in call]
                self.assertEqual([flag for flag in flags if flag not in passed], [], passed)

    @under_the_c_locale
    def test_text_is_read_as_utf_8_whatever_the_locale(self):
        pools = [{"pool": "p\u00f4le", "holders": [{"reason": "/tmp/\u00e9t\u00e9 \U0001f512"}]}]
        self.answers(status={"stdout": {"pools": pools}}, inspect={"exit": 70, "stderr": "load-lock: /tmp/\u00e9t\u00e9"})
        self.assertEqual(tools.h_status({})["pools"], pools)
        self.assertEqual(tools.h_inspect_machine({})["stderr"], "load-lock: /tmp/\u00e9t\u00e9")

    @under_the_c_locale
    def test_text_is_passed_as_utf_8_whatever_the_locale(self):
        text = "p\u00f4le \U0001f512"
        self.settings["pool"] = text
        self.answers(help={"stdout": "--status-file"}, run={"exit": 0})
        tools.h_acquire({"reason": text, "op_key": text}, session_id=text)
        tools.h_run_with_permit({"permit_token": "prm", "command": text, "cwd": text}, session_id="s1")
        passed = [arg for call in self.calls() for arg in call]
        for arg in (f"--reason={text}", f"--op-key={text}", f"--agent=hermes:{text}", f"--pool={text}", f"--cwd={text}", text):
            self.assertIn(arg, passed)
        self.assertEqual(json.loads((self.dir / "session").read_text()), f"hermes:{text}")

    @unittest.skipUnless(sys.platform == "linux", "only there a path may hold any bytes")
    @under_the_c_locale
    def test_the_command_setting_is_run_whatever_the_locale_and_a_path_of_the_system_stays_as_it_is(self):
        setting = "p\u00f4le.py"
        shutil.copy(HERE / "fake_cli.py", os.fsencode(self.dir) + b"/" + setting.encode())
        tmp = os.fsdecode(os.fsencode(self.dir) + b"/\xe9t\xe9")
        os.mkdir(tmp)
        self.answers(help={"stdout": "--status-file"}, run={"exit": 0, "status": {"started": True, "exitCode": 0}})
        prefix = [sys.executable, "-B", f"{self.dir}/{setting}"]
        with mock.patch.object(runtime, "resolve_runtime", lambda: (prefix, "config")), mock.patch.object(tempfile, "tempdir", tmp):
            got = tools.h_run_with_permit({"permit_token": "prm", "command": "true"}, session_id="s1")
            self.assertEqual((got["ok"], got["exit_code"]), (True, 0), got)
            self.assertEqual(tools.JOBS.get(got["job_id"]).status, {"started": True, "exit_code": 0})

    def test_a_value_that_cannot_be_passed_is_an_error(self):
        tmp = self.dir / "tmp"
        tmp.mkdir()
        for value in ("\ud800", "a\0b"):
            for handler, args in (
                (tools.h_status, {"pool": value}),
                (tools.h_release, {"permit_token": value}),
                (tools.h_run_with_permit, {"permit_token": "prm", "command": value}),
                (tools.h_run_with_permit, {"permit_token": value, "command": "true"}),
            ):
                with self.subTest(handler.__name__, args=args), mock.patch.object(tempfile, "tempdir", str(tmp)):
                    self.answers(help={"stdout": "LOAD_LOCK_PERMIT --status-file"})
                    got = handler(args, session_id="s1")
                    self.assertFalse(got["ok"], got)
                    self.assertIn("cannot be passed", got.get("error") or got["stderr"])
                    self.assertEqual(list(tmp.iterdir()), [])

    @unittest.skipIf(os.name == "nt", "the shim is a shell script")
    @under_the_c_locale
    def test_the_version_of_a_shim_is_read_whatever_the_locale(self):
        shim = self.dir / "load-lock"
        shim.write_text("#!/bin/sh\nprintf 'pr\\303\\252t\\n9.9.9\\n'\n")
        shim.chmod(0o755)
        with mock.patch.dict(os.environ, {"PATH": f"{self.dir}{os.pathsep}{os.environ['PATH']}"}):
            self.assertEqual(runtime._path_copy(), "9.9.9")

    def test_names_given_by_the_user_are_kept(self):
        self.answers(config={"stdout": {"config": {"pools": {"gpuA": {"capacity": 1}}, "guidance": {"agents": {"claude:Ab": {"updatedBy": "x"}}}}}})
        config = tools.h_get_config({})["config"]
        self.assertEqual(config, {"pools": {"gpuA": {"capacity": 1}}, "guidance": {"agents": {"claude:Ab": {"updated_by": "x"}}}})


class Brief(FakeCli):
    def injected(self, *pools):
        self.answers(status={"stdout": {"pools": list(pools)}})
        return tools.pre_llm_call(session_id="brief", is_first_turn=True)["context"]

    def test_holders_are_counted_not_named(self):
        holders = [{"agentLabel": "label-text", "reason": "reason-text"}, {"reason": "other-text"}]
        pool = {"pool": "heavy", "used": 2, "capacity": 2, "queue": [{}]}
        context = self.injected({**pool, "holders": holders})
        self.assertTrue(context.endswith('load-lock now: pool "heavy": 2/2 in use, 1 queued, 2 holders.'), context)
        for text in ("label-text", "reason-text", "other-text"):
            self.assertNotIn(text, context)
        self.assertTrue(self.injected({**pool, "holders": holders[:1]}).endswith(", 1 holder."))

    def test_the_heavy_commands_come_from_the_cli_for_the_directory_of_the_session(self):
        module = types.ModuleType("agent.runtime_cwd")
        module.resolve_agent_cwd = lambda: Path("/repo/\u00e9t\u00e9")
        where = mock.patch.dict(sys.modules, {"agent": types.ModuleType("agent"), "agent.runtime_cwd": module})

        def injected(backend="local", **answer):
            with mock.patch.object(runtime, "terminal_backend", lambda: backend), \
                    mock.patch.object(runtime, "run_cli", return_value=(answer.get("code", 0), answer.get("stdout", ""), "")) as cli:
                context = tools.pre_llm_call(session_id="heavy", is_first_turn=True)["context"]
                return context, [call for call in cli.call_args_list if call.args[0][0] == "hook"]

        plain, asked = injected()
        self.assertEqual(asked, [])  # this Hermes does not say where the session works
        with where:
            context, [asked] = injected(stdout="the list\n")
            self.assertEqual(context, plain + "\n\nthe list")
            self.assertEqual(asked.args[0], ["hook", "hermes", "heavy-commands"])
            self.assertEqual(json.loads(asked.kwargs["stdin"]), {"cwd": "/repo/\u00e9t\u00e9"})
            self.assertEqual(injected()[0], plain)  # as a CLI up to 1.7.4 answers
            self.assertEqual(injected(code=70, stdout="the list")[0], plain)
            self.assertEqual(injected(backend="docker", stdout="the list"), (plain, []))

    def test_a_missing_daemon_is_told_and_not_started(self):
        refusal = "load-lock: not reachable and auto-spawn is disabled (LOAD_LOCK_NO_SPAWN is set)"
        for value, line in (("0", tools._NO_DAEMON), ("1", f"{refusal}\nEach load-lock tool call tries again.")):
            with self.subTest(value), mock.patch.dict(os.environ, {"LOAD_LOCK_NO_SPAWN": value}), \
                    mock.patch.object(runtime, "run_cli", return_value=(70, "", refusal + "\n")) as cli:
                context = tools.pre_llm_call(session_id=f"down-{value}", is_first_turn=True)["context"]
                self.assertTrue(context.endswith("\n\n" + line), context)
                self.assertEqual(cli.call_args.kwargs["env"], runtime.NO_SPAWN)

    def test_a_pool_is_named_only_when_its_name_has_the_form_of_new_ones(self):
        figures = {"used": 0, "capacity": 1, "holders": [], "queue": []}
        for name in ("heavy", "GPU-0_a.b", "a" * 64):
            self.assertIn(f'now: pool "{name}": 0/1 in use.', self.injected({"pool": name, **figures}))
        for name in ("my pool", "p\u00f4le", "gpu\n", "a" * 65, "", None):
            self.assertIn("now: another pool: 0/1 in use.", self.injected({"pool": name, **figures}))


class TerminalCheck(FakeCli):
    REFUSAL = {"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": "heavy: use run_with_permit"}}

    def check(self, stdout="", code=0, backend="local", prefix=("load-lock",), terminal=None, cwd="/repo", **args):
        """The answer of the hook to a terminal call, and what it sent to the CLI."""
        modules = {"agent": types.ModuleType("agent"), "agent.runtime_cwd": types.ModuleType("agent.runtime_cwd")}
        modules["agent.runtime_cwd"].resolve_agent_cwd = lambda: Path(cwd)
        if terminal:
            modules.update({"tools": types.ModuleType("tools"), "tools.terminal_tool": types.SimpleNamespace(**terminal)})
        backends = {"side_effect": backend} if isinstance(backend, Exception) else {"return_value": backend}
        answer = {"side_effect": stdout} if isinstance(stdout, Exception) else {"return_value": (code, stdout, "")}
        with mock.patch.dict(sys.modules, modules), mock.patch.object(runtime, "terminal_backend", **backends), \
                mock.patch.object(runtime, "resolve_runtime", return_value=(list(prefix), "test")), \
                mock.patch.object(runtime, "run_cli", **answer) as cli:
            verdict = tools.pre_tool_call(tool_name="terminal", args={"command": "npm test", **args}, task_id="t1", session_id="s1", tool_call_id="c1")
            sent = json.loads(cli.call_args.kwargs["stdin"]) if cli.called else None
            if cli.called:
                self.assertEqual(cli.call_args.kwargs["env"], runtime.NO_SPAWN)
                self.assertLess(cli.call_args.kwargs["timeout_s"], 10)
            return verdict, sent

    def test_a_refusal_blocks_the_command_with_the_names_of_the_tools_here(self):
        verdict, sent = self.check(json.dumps(self.REFUSAL))
        self.assertEqual(verdict, {"action": "block", "message": "heavy: use load_lock_run_with_permit"})
        self.assertEqual(sent, {
            "tool_name": "terminal", "tool_input": {"command": "npm test"}, "cwd": "/repo",
            "agents": ["hermes:s1"],
        })

    def test_the_command_starts_when_the_check_fails(self):
        for failure in (
            {"stdout": ""}, {"stdout": "not JSON"}, {"stdout": "[]"}, {"stdout": '{"hookSpecificOutput": {"permissionDecision": "deny"}}'},
            {"stdout": json.dumps(self.REFUSAL), "code": 70}, {"stdout": RuntimeError("no CLI")}, {"backend": RuntimeError("no policy")},
        ):
            with self.subTest(str(failure)):
                self.assertIsNone(self.check(**failure)[0])

    def test_only_a_command_of_this_machine_is_checked_and_never_through_npx(self):
        overrides = {"tool_session_cwd": lambda task: None, "resolve_task_overrides": lambda task: {"task": task}}
        unchecked = (
            {"backend": "docker"}, {"backend": "ssh"}, {"prefix": ("/usr/bin/npx", "--yes", "@aron98/load-lock")}, {"prefix": ("C:/node/npx.cmd", "load-lock")}, {"prefix": ("env", "npx", "load-lock")}, {"command": None}, {"command": ["npm", "test"]},
            {"terminal": {**overrides, "bound_env_type": lambda found: "docker" if found == {"task": "t1"} else ""}},
        )
        for call in unchecked:
            with self.subTest(str(call)):
                self.assertEqual(self.check(json.dumps(self.REFUSAL), **call), (None, None))
        self.assertIsNotNone(self.check(json.dumps(self.REFUSAL), terminal={**overrides, "bound_env_type": lambda found: ""})[0])

    def test_a_load_lock_not_found_is_not_looked_for_at_each_command(self):
        check = tools._CheckRuntime()
        with mock.patch.object(tools, "_RUNTIME", check), \
                mock.patch.object(runtime, "resolve_runtime", side_effect=runtime.RuntimeNotFound("none")) as resolve:
            for _ in range(3):
                self.assertIsNone(tools.pre_tool_call(tool_name="terminal", args={"command": "ls"}, session_id="s1", tool_call_id="c1"))
            self.assertEqual(resolve.call_count, 1)
            check._missing_until = 0.0
            resolve.side_effect, resolve.return_value = None, (["load-lock"], "path")
            self.assertTrue(check.usable())

    def test_a_command_is_judged_where_the_terminal_runs_it(self):
        followed = {"bound_env_type": lambda found: "", "resolve_task_overrides": lambda task: {}, "tool_session_cwd": lambda task: "/after/cd" if task == "t1" else None}
        for call, cwd in (
            ({}, "/repo"), ({"workdir": "/else"}, "/else"), ({"workdir": "ui"}, "/repo/ui"), ({"workdir": "~/x"}, str(self.dir / "x")),
            ({"terminal": followed}, "/after/cd"), ({"terminal": followed, "workdir": "ui"}, "/after/cd/ui"), ({"terminal": followed, "workdir": "/else"}, "/else"),
        ):
            with self.subTest(str(call)):
                self.assertEqual(self.check(**call)[1]["cwd"], cwd)

    def test_a_reminder_is_added_to_the_result_of_its_call_alone_and_once(self):
        reminder = json.dumps({"hookSpecificOutput": {"additionalContext": "next time, run_with_permit"}})
        told = "next time, load_lock_run_with_permit"

        def result(text, call="c1", name="terminal", session="s1"):
            return tools.transform_tool_result(tool_name=name, args={}, result=text, tool_call_id=call, task_id="t1", session_id=session)

        self.assertIsNone(self.check(reminder)[0])
        self.assertIsNone(result("{}", call="c2"))
        self.assertIsNone(result("{}", session="s2"))
        self.assertIsNone(result("{}", name="read_file"))
        self.assertEqual(json.loads(result('{"output": "\u00e9"}')), {"output": "\u00e9", "load_lock": told})
        self.assertIsNone(result("{}"))
        for status, reminded in (("blocked", False), ("pending_approval", False), ("error", False), ("yielded_to_background", True)):
            self.check(reminder)
            self.assertEqual(result(json.dumps({"exit_code": -1, "status": status})) is not None, reminded, status)
        for text in ("plain", "[1]"):
            self.check(reminder)
            self.assertEqual(result(text), f"{text}\n\n{told}")


class Approval(FakeCli):
    def asked(self, detect=None):
        """The answer of the hook to a job, with Hermes's detector or without."""
        modules = {"tools": types.ModuleType("tools"), "tools.approval_detection": detect and types.SimpleNamespace(detect_dangerous_command=detect)}
        with mock.patch.dict(sys.modules, modules), mock.patch.object(runtime, "run_cli") as cli:
            verdict = tools.pre_tool_call(tool_name="load_lock_run_with_permit", args={"permit_token": "p", "command": "rm -rf /x; npm test"}, session_id="s1", tool_call_id="c1")
            self.assertFalse(cli.called)
            return verdict

    def test_a_dangerous_job_goes_to_the_approval_of_the_user_and_the_others_run(self):
        self.assertEqual(self.asked(lambda command: (command.startswith("rm -rf"), "rm", "recursive delete")), {
            "action": "approve", "message": "load-lock run_with_permit: recursive delete", "rule_key": "load-lock:rm",
        })
        self.assertIsNone(self.asked(lambda command: (False, None, None)))

    def test_every_job_goes_to_the_approval_of_the_user_without_a_detector(self):
        self.assertEqual(self.asked()["action"], "approve")


class Jobs(FakeCli):
    def setUp(self):
        super().setUp()
        self.addCleanup(self.kill_group)

    def kill_group(self):
        if (self.dir / "pgid").exists():
            try:
                os.killpg(self.group(), signal.SIGKILL)
            except ProcessLookupError:
                pass

    def wait_for(self, name):
        deadline = time.monotonic() + 20
        while not (self.dir / name).exists():
            self.assertLess(time.monotonic(), deadline, name)
            time.sleep(0.01)

    def released(self, job_id):
        """The end of a job, once its permit is released."""
        deadline = time.monotonic() + 20
        while not (got := self.end(job_id))["permit_released"]:
            self.assertLess(time.monotonic(), deadline, got)
        with self.assertRaises(ProcessLookupError):
            os.killpg(self.group(), 0)
        return got

    def start(self, command):
        started = tools.h_run_with_permit({"permit_token": "prm_fake", "command": command}, session_id="s1")
        self.assertEqual((started["ok"], started["state"]), (True, "running"), started)
        return started["job_id"]

    def group(self):
        return int((self.dir / "pgid").read_text())

    def end(self, job_id):
        return tools.h_wait_for_completion({"job_id": job_id, "timeout_ms": 20_000})

    def test_output_cut_inside_a_character_is_kept_as_written(self):
        stream, job = mock.Mock(), mock.Mock()
        stream.read1.side_effect = [b"caf\xc3", b"\xa9 \xf0\x9f", b"\x94\x92 \xc3", b""]
        tools.JobManager._pump(stream, job)
        self.assertEqual("".join(call.args[0] for call in job.append.call_args_list), "café 🔒 \ufffd")

    def test_a_checkpoint_is_no_failure(self):
        job_id = self.start("sleep 60")
        got = tools.h_wait_for_completion({"job_id": job_id, "timeout_ms": 0})
        self.assertEqual((got["ok"], got["state"]), (True, "still_running"))
        tools.h_job_stop({"job_id": job_id})
        self.end(job_id)

    def test_stop(self):
        job_id = self.start("exec sleep 60")
        self.wait_for("pgid")
        self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
        got = self.end(job_id)
        self.assertEqual((got["ok"], got["state"], got["exit_code"], got["permit_released"]), (True, "stopped_by_request", 143, True))

    def test_stop_kills_a_group_that_ignores_sigterm(self):
        job_id = self.start(f"trap '' TERM; touch '{self.dir}/ready'; while :; do sleep 0.05; done")
        self.wait_for("ready")
        tools.h_job_stop({"job_id": job_id})
        got = self.released(job_id)
        self.assertEqual((got["state"], got["exit_code"]), ("stopped_by_request", 137))

    def test_stop_kills_what_outlives_the_command(self):
        ready = f"{self.dir}/ready"
        job_id = self.start(f"(trap '' TERM; touch '{ready}'; while :; do sleep 0.05; done) & wait")
        self.wait_for("ready")
        tools.h_job_stop({"job_id": job_id})
        self.assertEqual(self.released(job_id)["state"], "stopped_by_request")

    def test_stop_ends_what_a_finished_command_left(self):
        for left in ("sleep 60", "trap '' TERM; while :; do sleep 0.05; done"):
            with self.subTest(left):
                job_id = self.start(f"({left}) >/dev/null 2>&1 & sleep 0.5")
                self.assertEqual(self.end(job_id)["permit_released"], False)
                self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
                self.assertEqual(self.released(job_id)["state"], "finished")
                self.assertFalse(tools.h_job_stop({"job_id": job_id})["stopping"])

    def stop_at_exit(self, command):
        """The job, and the answer of a stop called as soon as its run has exited, before the daemon is asked about it."""
        ask = tools._permit_holder
        with mock.patch.object(tools, "_permit_holder", lambda token: time.sleep(0.5) or ask(token)):
            job_id = self.start(command)
            job = tools.JOBS.get(job_id)
            job.proc.wait()
            self.assertTrue(job.running)
            return job_id, tools.h_job_stop({"job_id": job_id})

    def test_stop_at_the_exit_of_a_command_ends_what_it_left(self):
        job_id, answer = self.stop_at_exit("sleep 60 >/dev/null 2>&1 & sleep 0.5")
        self.assertTrue(answer["stopping"], answer)
        self.assertEqual(self.released(job_id)["state"], "finished")

    def test_stop_at_the_exit_of_a_command_that_left_nothing(self):
        _, answer = self.stop_at_exit("sleep 0.5")
        self.assertEqual((answer["stopping"], answer["permit_released"], answer["note"]), (False, True, "The job had already exited."))

    def test_stop_says_that_it_cannot_tell_while_the_daemon_is_slow_then_ends_what_is_left(self):
        ask, answers = tools._permit_holder, threading.Event()
        self.addCleanup(answers.set)
        with mock.patch.object(tools, "_SETTLE_S", 0.2), mock.patch.object(tools, "_permit_holder", lambda token: answers.wait(20) and ask(token)):
            job_id = self.start("sleep 60 >/dev/null 2>&1 & sleep 0.5")
            tools.JOBS.get(job_id).proc.wait()
            for _ in range(2):
                self.assert_unknown(tools.h_job_stop({"job_id": job_id}))
            answers.set()
            self.end(job_id)
            self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
        self.assertEqual(self.released(job_id)["state"], "finished")

    def test_stop_says_that_it_cannot_tell_when_the_daemon_gave_no_answer(self):
        self.answers(status={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        job_id = self.start("sleep 60 >/dev/null 2>&1 & sleep 0.5")
        self.end(job_id)
        got = tools.h_job_stop({"job_id": job_id})
        self.assert_unknown(got)
        self.assertIn("daemon unreachable", got["note"])
        self.answers()
        self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
        self.released(job_id)

    def test_stop_says_that_it_cannot_tell_when_the_daemon_misses_one_answer(self):
        job_id = self.start("sleep 60 >/dev/null 2>&1 & sleep 0.5")
        self.end(job_id)
        entry = tools._held_entry("prm_fake")
        with mock.patch.object(tools, "_held_entry", side_effect=[entry, RuntimeError("timed out"), entry]):
            self.assert_unknown(tools.h_job_stop({"job_id": job_id}))
        self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
        self.released(job_id)

    def test_stop_says_that_it_cannot_tell_which_of_several_runs_left_the_processes(self):
        job_id = self.start("sleep 60 >/dev/null 2>&1 & sleep 0.5")
        self.end(job_id)
        first = tools.JOBS.get(job_id)
        second = tools.Job(first.proc, "true", "prm_fake", "hermes:s1", first.spawned_ms)
        second.exit_code = 0
        with mock.patch.dict(tools.JOBS._jobs, {second.id: second}):
            got = tools.h_job_stop({"job_id": job_id})
        self.assertEqual((got["stopping"], got["permit_released"]), (False, False))
        self.assertNotIn("had already exited", got["note"])
        self.assertIn("several runs", got["note"])
        self.assertIn(f"process group {self.group()}", got["note"])

    def assert_unknown(self, answer):
        self.assertEqual((answer["stopping"], answer["permit_released"]), (False, False), answer)
        self.assertNotIn("had already exited", answer["note"])
        self.assertIn("not known yet", answer["note"])
        self.assertIn("load_lock_job_stop again", answer["note"])

    def test_stop_ends_the_command_of_a_killed_run(self):
        job_id = self.start(f"trap '' TERM; touch '{self.dir}/ready'; while :; do sleep 0.05; done")
        self.wait_for("ready")
        tools.JOBS.get(job_id).proc.kill()
        self.assertEqual(self.end(job_id)["permit_released"], False)
        self.assertTrue(tools.h_job_stop({"job_id": job_id})["stopping"])
        self.released(job_id)

    def run_refused(self, code, stderr):
        self.answers(run={"exit": code, "stderr": stderr})
        return tools.h_run_with_permit({"permit_token": "prm_fake", "command": "true"}, session_id="s1")

    def test_a_refusal_that_comes_later_is_told_by_every_tool(self):
        """The run is refused after load_lock_run_with_permit has answered `running`."""
        status = {"started": False, "code": "stale_token", "message": "permit no longer startable (gone)"}
        for help_text, answer in (
            ("LOAD_LOCK_PERMIT --status-file", {"status": status}),
            ("LOAD_LOCK_PERMIT", {"stderr": "load-lock: permit no longer startable (gone)"}),
        ):
            with self.subTest(help_text), mock.patch.object(tools, "_START_ANSWER_S", 0):
                self.answers(help={"stdout": help_text}, run={"sleep": 1, "exit": 69, **answer})
                job_id = self.start("true")
                self.assertEqual(tools.h_job_status({"job_id": job_id})["running"], True)
                waited = self.end(job_id)
                self.assertEqual((waited["state"], waited["ok"]), ("failed", False))
                self.assertEqual(waited["error"], "load-lock: permit no longer startable (gone)")
                self.assertEqual(tools.h_job_status({"job_id": job_id}), waited)
                stopped = tools.h_job_stop({"job_id": job_id})
                self.assertEqual({**stopped, **waited}, stopped)
                self.assertEqual((stopped["stopping"], stopped["note"]), (False, "The job had already exited."))

    def test_a_command_that_exits_as_a_refusal_does_is_none(self):
        self.answers(help={"stdout": "LOAD_LOCK_PERMIT --status-file"}, run={
            "exit": 69, "stderr": "load-lock: permit no longer startable (gone)", "status": {"started": True, "exitCode": 69},
        })
        job_id = tools.h_run_with_permit({"permit_token": "prm_fake", "command": "exit 69"}, session_id="s1")["job_id"]
        for got in (tools.h_job_status({"job_id": job_id}), tools.h_job_stop({"job_id": job_id})):
            self.assertEqual((got["ok"], got["exit_code"], got.get("state"), got.get("error")), (True, 69, None, None))

    def test_a_cli_without_a_status_file_is_understood_by_its_text(self):
        for code, text in (
            (127, "cannot start command: ENOENT"),
            (65, "cannot start command: ENOENT"),
            (69, "permit no longer startable (gone)"),
            (69, "permit already in use (it runs)"),
            (69, "permit not associated (gone)"),
        ):
            for before in ("", "some output\n", "no line break"):
                with self.subTest(text, before=before):
                    got = self.run_refused(code, f"{before}load-lock: {text}")
                    self.assertEqual((got["state"], got["ok"], got["error"]), ("failed", False, f"load-lock: {text}"))
        self.assertEqual(self.run_refused(69, "a failed test")["state"], "finished")
        self.assertFalse([call for call in self.calls() if "--status-file" in call])

    def test_a_cli_that_captures_no_output_gives_it_through_pipes(self):
        for help_text in ("LOAD_LOCK_PERMIT --status-file", "LOAD_LOCK_PERMIT", "LOAD_LOCK_PERMIT --capture"):
            with self.subTest(help_text):
                self.answers(help={"stdout": help_text})
                job_id = self.start("sleep 0.5; echo out; echo err >&2; exit 3")
                got = self.end(job_id)
                self.assertEqual((got["exit_code"], sorted(got["output_tail"].split())), (3, ["err", "out"]))
        self.assertFalse([call for call in self.calls() if "--capture" in call])

    def test_the_answer_to_a_start_waits_for_what_the_daemon_said(self):
        job = tools.Job(mock.Mock(pid=1), "true", "prm_fake", "hermes:s1", 0, str(self.dir))
        file = self.dir / "status.json"
        for before, after, warning in (
            (None, {"started": True}, None),
            ({"started": True, "tracked": False}, {"started": True, "warning": "too much"}, "too much"),
        ):
            with self.subTest(before):
                job.status = None
                file.unlink(missing_ok=True)
                if before:
                    file.write_text(json.dumps(before))
                threading.Timer(0.3, lambda: file.write_text(json.dumps(after))).start()
                start = time.monotonic()
                job.await_start()
                self.assertGreater(time.monotonic() - start, 0.2)
                self.assertEqual((job.status, job.snapshot().get("warning")), (after, warning))

    def test_a_refusal_is_the_answer_to_a_start_however_long_its_permit_takes_to_be_asked_about(self):
        status = {"started": False, "code": "stale_token", "message": "permit no longer startable (gone)"}
        self.answers(help={"stdout": "LOAD_LOCK_PERMIT --status-file"}, run={"sleep": 0.5, "exit": 69, "status": status})

        def asked(_token):
            time.sleep(0.5)
            return "", ""

        for wait_s in (3.0, 0.7):
            with self.subTest(wait_s), mock.patch.object(tools, "_START_ANSWER_S", wait_s), mock.patch.object(tools, "_permit_holder", asked):
                got = tools.h_run_with_permit({"permit_token": "prm_fake", "command": "true"}, session_id="s1")
                self.assertEqual((got["state"], got["ok"], got["error"]), ("failed", False, "load-lock: permit no longer startable (gone)"))

    def ended_job(self):
        """A job whose processes have ended, and the file of its output."""
        ended = subprocess.Popen(["true"], start_new_session=True)
        ended.wait()
        path = self.dir / "output"
        path.write_text("written")
        job = tools.Job(ended, "true", "prm_fake", "hermes:s1", 0)
        job.status = {"started": True, "output_file": str(path), "pid": ended.pid}
        return job, path

    def test_an_output_that_cannot_be_read_now_is_kept(self):
        job, path = self.ended_job()
        with mock.patch.object(tools, "open", side_effect=OSError(errno.EMFILE, "too many files"), create=True):
            self.assertFalse(job.finish_output())
            self.assertEqual(job.tail(), "")
        self.assertTrue(path.exists())
        self.assertTrue(job.finish_output())
        self.assertEqual((job.tail(), path.exists()), ("written", False))

    def test_without_process_groups_an_output_is_over_once_the_permit_is_released(self):
        job, path = self.ended_job()
        self.addCleanup(setattr, os, "killpg", os.killpg)
        del os.killpg
        job.permit_held = "the daemon could not be asked"
        job.done.set()
        with mock.patch.object(tools, "_permit_holder", side_effect=[("held", ""), ("", "")]):
            self.assertEqual([job.finish_output(), path.exists()], [False, True])
            self.assertEqual([job.finish_output(), path.exists()], [True, False])

    def test_an_output_somebody_removed_is_over(self):
        job, path = self.ended_job()
        path.unlink()
        self.assertTrue(job.finish_output())
        self.assertEqual(job.tail(), "")

    def test_a_job_runs_without_a_temporary_directory(self):
        self.answers(help={"stdout": "LOAD_LOCK_PERMIT --status-file"})
        with mock.patch.object(tools.tempfile, "mkdtemp", side_effect=OSError("read-only")):
            got = tools.h_run_with_permit({"permit_token": "prm_fake", "command": "exit 3"}, session_id="s1")
        self.assertEqual((self.end(got["job_id"])["state"], self.end(got["job_id"])["exit_code"]), ("finished", 3))

    def test_a_status_file_the_run_cannot_write_is_a_refusal(self):
        got = self.run_refused(64, "load-lock: run: cannot write --status-file: EACCES")
        self.assertEqual((got["state"], got["ok"]), ("failed", False))

    def test_a_run_stopped_before_its_command_starts_is_stopped(self):
        status = {"started": False, "code": "interrupted", "message": "SIGTERM received; the command was not started"}
        self.answers(help={"stdout": "LOAD_LOCK_PERMIT --status-file"}, run={"sleep": 1, "exit": 143, "status": status})
        with mock.patch.object(tools, "_START_ANSWER_S", 0):
            job_id = self.start("true")
        with mock.patch.object(tools.JOBS.get(job_id).proc, "terminate"):
            tools.h_job_stop({"job_id": job_id})
        self.assertEqual(self.end(job_id)["state"], "stopped_by_request")

    def test_stop_asks_again_once_the_run_is_over(self):
        job_id = self.start(f"(trap '' TERM; touch '{self.dir}/ready'; while :; do sleep 0.05; done) & wait")
        self.wait_for("ready")
        tools.h_job_stop({"job_id": job_id})
        self.answers(status={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        self.end(job_id)
        time.sleep(1)
        self.answers()
        self.released(job_id)

    def test_stop_spares_the_job_another_run_started_under_the_permit(self):
        first = self.start("sleep 60")
        self.wait_for("pgid")
        for answer in ({"sleep": 60}, {"sleep": 1, "exit": 69, "stderr": "load-lock: permit already in use (it runs)"}):
            with self.subTest(answer):
                self.answers(run=answer)
                second = self.start("true")
                tools.h_job_stop({"job_id": second})
                self.end(second)
                tools.h_job_stop({"job_id": second})
                time.sleep(1)
                self.assertTrue(tools.h_job_status({"job_id": first})["running"])
        tools.h_job_stop({"job_id": first})
        self.released(first)

    def test_stop_spares_the_job_another_run_starts_meanwhile(self):
        self.answers(run={"sleep": 1})
        first = self.start("sleep 60")
        time.sleep(0.5)
        self.answers(run={"sleep": 60})
        second = self.start("true")
        self.wait_for("pgid")
        tools.h_job_stop({"job_id": second})
        self.end(second)
        tools.h_job_stop({"job_id": second})
        time.sleep(1)
        self.assertTrue(tools.h_job_status({"job_id": first})["running"])
        tools.h_job_stop({"job_id": first})
        self.released(first)

    def test_a_group_ends_with_its_last_process_reaped_or_not(self):
        read, write = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.setsid()
            os.write(write, b"x")
            signal.pause()
        os.read(read, 1)
        self.assertTrue(tools._group_alive(pid))
        os.kill(pid, signal.SIGKILL)
        if Path("/proc/self/stat").exists():
            os.waitid(os.P_PID, pid, os.WEXITED | os.WNOWAIT)
            self.assertFalse(tools._group_alive(pid))
        os.waitpid(pid, 0)
        self.assertFalse(tools._group_alive(pid))

    @unittest.skipUnless(Path("/proc/self/stat").exists(), "the threads of a process are read in /proc")
    def test_a_job_runs_until_the_last_thread_of_its_last_process_ends(self):
        lone_thread = "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(60,)).start(); ctypes.CDLL(None).pthread_exit(None)"
        job_id = self.start(f"exec '{sys.executable}' -c '{lone_thread}'")
        self.wait_for("pgid")
        pid = self.group()
        deadline = time.monotonic() + 20
        while Path(f"/proc/{pid}/stat").read_text().rpartition(")")[2].split()[0] != "Z":
            self.assertLess(time.monotonic(), deadline)
            time.sleep(0.01)
        self.assertTrue(tools._group_alive(pid))
        self.assertIn("processes still run under it", tools._permit_holder("prm_fake")[0])
        tools.h_job_stop({"job_id": job_id})
        self.released(job_id)

    def test_a_process_that_lives_holds_the_permit_at_once(self):
        job_id = self.start("sleep 60 >/dev/null 2>&1 & sleep 0.5")
        got = self.end(job_id)
        self.assertEqual(got["permit_released"], False)
        self.assertIn("processes still run under it", got["next_action"])
        self.assertFalse([call for call in self.calls() if call[0] == "wait"])

    def test_a_permit_another_run_may_start_under_is_not_given_back(self):
        """The permit is claimed, its two runs on their way, and one of them is stopped."""
        self.answers(
            run={"sleep": 3, "exit": 0},
            status={"stdout": {"pools": [{"pool": "heavy", "holders": [{"agentId": "hermes:s1"}]}]}},
            pending={"stdout": {"held": [{"requestId": "r", "phase": "claimed", "permitToken": "prm_fake"}]}},
        )
        first, second = self.start("true"), self.start("true")
        for job_id, releases in ((first, 0), (second, 1)):
            tools.h_job_stop({"job_id": job_id})
            self.end(job_id)
            self.assertEqual(len([call for call in self.calls() if call[0] == "release"]), releases)

    def test_two_runs_stopped_together_give_their_permit_back(self):
        self.answers(
            run={"sleep": 20, "exit": 0},
            status={"stdout": {"pools": [{"pool": "heavy", "holders": [{"agentId": "hermes:s1"}]}]}},
            pending={"stdout": {"held": [{"requestId": "r", "phase": "claimed", "permitToken": "prm_fake"}]}},
        )
        both = [self.start("true"), self.start("true")]
        ask = tools._permit_holder
        with mock.patch.object(tools, "_permit_holder", lambda token: time.sleep(2) or ask(token)):
            for job_id in both:
                tools.h_job_stop({"job_id": job_id})
            for job_id in both:
                self.end(job_id)
        self.assertTrue([call for call in self.calls() if call[0] == "release"])

    def test_the_run_survives_a_daemon_that_cannot_be_asked(self):
        job_id = self.start(f"trap '' TERM; touch '{self.dir}/ready'; while :; do sleep 0.05; done")
        self.wait_for("ready")
        self.answers(status={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        tools.h_job_stop({"job_id": job_id})
        time.sleep(1)
        self.assertTrue(tools.h_job_status({"job_id": job_id})["running"])
        self.answers()
        self.assertEqual(self.end(job_id)["permit_released"], True)


class Heartbeats(FakeCli):
    def test_a_heartbeat_starts_no_daemon(self):
        beat = tools.Heartbeat(interval_s=0.01)
        beat.touch("hermes:s1")
        sent = []

        def run_cli(args, env=None, **_):
            sent.append((args, env))
            beat.stop()
            return 70, "", ""

        with mock.patch.object(runtime, "run_cli", run_cli):
            beat._run()
        self.assertEqual([args[0] for args, _ in sent], ["heartbeat", "pending"])
        self.assertEqual([env for _, env in sent], [{"LOAD_LOCK_NO_SPAWN": "1"}] * 2)


class Restart(FakeCli):
    """A session resumed in a new process of Hermes, as its first calls find the daemon."""

    def setUp(self):
        super().setUp()
        self.now = 1000.0
        self.beat = tools.Heartbeat()
        for patch in (mock.patch.object(tools, "HEARTBEAT", self.beat), mock.patch.object(tools.time, "monotonic", lambda: self.now)):
            patch.start()
            self.addCleanup(patch.stop)
        self.held(("prm", "running_untracked"))

    def held(self, *permits):
        held = [{"requestId": "r", "agentId": "hermes:s1", "permitToken": token, "phase": phase} for token, phase in permits]
        self.answers(pending={"stdout": {"offers": [], "queue": [], "paused": [], "held": held}}, status={"stdout": {"pools": []}})

    def listings(self):
        return [call for call in self.calls() if call[0] == "pending"]

    def test_a_permit_marked_as_started_before_it_is_renewed_for_4_hours_after_the_last_call(self):
        tools.h_status({}, session_id="s1")
        self.beat.beat()
        self.now += 3600
        tools.h_status({}, session_id="s1")
        self.beat.beat()
        self.now += 4 * 3600 - 1
        self.assertEqual(self.beat.renewed(), ["hermes:s1"])
        self.now += 1
        self.assertEqual(self.beat.renewed(), [])
        self.assertEqual(self.listings(), [["pending", "--agent=hermes:s1", "--json"]], "asked once")

    def test_a_listing_of_the_session_is_enough(self):
        for handler in (tools.h_pending, tools.h_wait_for_turn, tools.h_wait_for_completion):
            with self.subTest(handler.__name__), mock.patch.object(tools, "HEARTBEAT", tools.Heartbeat()):
                (self.dir / "calls").unlink(missing_ok=True)
                handler({"job_id": "j"} if handler is tools.h_wait_for_completion else {}, session_id="s1")
                tools.HEARTBEAT.beat()
                self.now += 4 * 3600 - 1
                self.assertEqual((tools.HEARTBEAT.renewed(), len(self.listings())), (["hermes:s1"], 1))

    def test_the_listing_of_another_agent_is_not_that_of_the_session(self):
        tools.h_pending({"agent_id": "worker"}, session_id="s1")
        self.now += 900
        self.assertEqual(self.beat.renewed(), [])
        self.now -= 900
        self.beat.beat()
        self.assertEqual([call[1] for call in self.listings()], ["--agent=worker", "--agent=hermes:s1"])

    def test_a_permit_released_while_it_is_listed_is_not_renewed(self):
        call_cli = runtime.call_cli

        def released_meanwhile(args, **options):
            listing = call_cli(args, **options)
            self.held()
            self.beat.release("prm")
            return listing

        self.beat.touch("hermes:s1")
        with mock.patch.object(runtime, "call_cli", released_meanwhile):
            self.beat.beat()
        self.beat.beat()
        self.now += 900
        self.assertEqual((self.beat.renewed(), len(self.listings())), ([], 2))

    def test_a_daemon_that_does_not_answer_is_asked_again_at_the_next_call(self):
        self.answers(pending={"exit": 70, "stderr": "load-lock: daemon unreachable"}, status={"stdout": {}})
        tools.h_status({}, session_id="s1")
        for _ in range(3):
            self.beat.beat()
        self.assertEqual(len(self.listings()), 1)
        self.held(("prm", "running_untracked"))
        tools.h_status({}, session_id="s1")
        self.beat.beat()
        self.now += 900
        self.assertEqual((self.beat.renewed(), len(self.listings())), (["hermes:s1"], 2))

    def test_a_permit_not_marked_as_started_needs_nothing(self):
        self.held(("tracked", "running_tracked"), ("claimed", "claimed"))
        tools.h_pending({}, session_id="s1")
        self.now += 900
        self.assertEqual(self.beat.renewed(), [])


class SessionEnd(FakeCli):
    def test_the_cleanup_starts_no_daemon(self):
        sent = []

        def run_cli(args, env=None, **_):
            sent.append((args[0], env))
            return 0, json.dumps({"queue": [{"requestId": "req_1"}]}), ""

        with mock.patch.object(runtime, "run_cli", run_cli):
            self.assertEqual(tools.on_session_finalize(session_id="s1"), {"cancelled": ["req_1"]})
        self.assertEqual(sent, [("pending", {"LOAD_LOCK_NO_SPAWN": "1"}), ("cancel", {"LOAD_LOCK_NO_SPAWN": "1"})])


    def finalize_as(self, help_text):
        sent = []

        def run_cli(args, env=None, **_):
            sent.append(args[0])
            if args[0] == "help":
                return 0, help_text, ""
            if args[0] == "acquire":
                return 0, json.dumps({"state": "queued", "counted": True, "entry": {"requestId": "req_1"}}), ""
            return 0, json.dumps({"queue": [{"requestId": "req_1"}] if "--agent=worker" in args else [], "entry": {"state": "cancelled"}}), ""

        with mock.patch.object(runtime, "run_cli", run_cli), mock.patch.object(tools, "REQUESTS_AS", tools.RequestsAs()):
            tools.h_acquire({"reason": "r", "op_key": "k", "agent_id": "worker"}, session_id="s1")
            return tools.on_session_finalize(session_id="s1"), sent

    def test_a_cli_that_cannot_end_the_part_of_a_session_leaves_the_request(self):
        self.assertEqual(self.finalize_as("--ended-session")[0], {"cancelled": ["req_1"]})
        ended, sent = self.finalize_as("--admin")
        self.assertIsNone(ended)
        self.assertNotIn("cancel", sent)

    def test_the_requests_noted_are_bounded(self):
        noted = tools.RequestsAs(limit=2)
        for n in (0, 1, 0, 2):
            noted.note(f"req_{n}", "worker", "s1", time.monotonic())
        self.assertEqual(noted.end_session("s1"), {"worker": {"req_0", "req_2"}})

    def test_the_offers_are_cancelled_after_what_waits_behind_them(self):
        cancelled = []

        def run_cli(args, env=None, **_):
            if args[0] == "help":
                return 0, "--ended-session", ""
            if args[0] == "pending":
                own = "--agent=hermes:s1" in args
                return 0, json.dumps({"offers": [{"requestId": "own_offer" if own else "offer"}], "queue": [] if own else [{"requestId": "queued"}]}), ""
            cancelled.append(args[1].removeprefix("--id="))
            return 0, json.dumps({"entry": {"state": "cancelled"}}), ""

        with mock.patch.object(runtime, "run_cli", run_cli), mock.patch.object(tools, "REQUESTS_AS", tools.RequestsAs()):
            for request_id in ("offer", "queued"):
                tools.REQUESTS_AS.note(request_id, "worker", "hermes:s1", time.monotonic())
            tools.on_session_finalize(session_id="s1")
        self.assertEqual(cancelled, ["queued", "own_offer", "offer"])

    def test_a_request_answered_after_the_end_of_its_session_is_ended_too(self):
        sent = []

        def run_cli(args, env=None, **_):
            sent.append(args)
            if args[0] == "acquire":
                tools.on_session_finalize(session_id="s1")
                return 0, json.dumps({"state": "queued", "counted": True, "entry": {"requestId": "req_1"}}), ""
            return 0, "--ended-session" if args[0] == "help" else "{}", ""

        with mock.patch.object(runtime, "run_cli", run_cli), mock.patch.object(tools, "REQUESTS_AS", tools.RequestsAs()):
            tools.h_acquire({"reason": "r", "op_key": "k", "agent_id": "worker"}, session_id="s1")
            self.assertEqual(sent[-1], ["cancel", "--id=req_1", "--agent=worker", "--ended-session=hermes:s1"])
            self.assertEqual(tools.REQUESTS_AS.end_session("hermes:s1"), {})


class Slash(FakeCli):
    def test_pending_is_that_of_the_session(self):
        tools.slash_load_lock("pending", session_id="s1")
        session = types.ModuleType("gateway.session_context")
        session.get_session_env = lambda name: {"HERMES_SESSION_ID": "s2"}[name]
        with mock.patch.dict(sys.modules, {"gateway": types.ModuleType("gateway"), "gateway.session_context": session}):
            tools.slash_load_lock("pending")
        self.assertEqual([call[:3] for call in self.calls()], [["pending", "--agent", "hermes:s1"], ["pending", "--agent", "hermes:s2"]])

    def test_pending_without_a_session_is_no_empty_list(self):
        got = json.loads(tools.slash_load_lock("pending"))
        self.assertEqual((got["ok"], "queue" in got), (False, False))
        self.assertIn("which session", got["error"])

    def test_the_hint_lists_what_is_accepted(self):
        ctx = mock.Mock()
        self.settings["heartbeat"] = False
        plugin.register(ctx)
        hint = ctx.register_command.call_args.kwargs["args_hint"]
        self.assertEqual(hint.strip("[]").split("|"), list(tools.SLASH_SUBCOMMANDS))
        self.assertEqual(ctx.register_tool.call_count, len(tools.HANDLERS))


class Resolution(unittest.TestCase):
    def test_a_copy_that_is_gone_is_looked_up_again(self):
        root = Path(tempfile.mkdtemp(prefix="load-lock-hermes-"))
        self.addCleanup(shutil.rmtree, root)
        node = root / "bin" / "node"
        node.parent.mkdir()
        node.write_text("#!/bin/sh\n")
        node.chmod(0o755)

        def copy(name):
            entry = root / name / runtime.BIN
            entry.parent.mkdir(parents=True)
            entry.write_text("")
            (root / name / "package.json").write_text(json.dumps({"name": runtime.PACKAGE_NAME, "version": runtime.PIN}))
            return str(entry)

        first, second = copy("first"), copy("second")
        (root / "runtimes.json").write_text(json.dumps({"formatVersion": 1, "copies": [{"path": str(root / n)} for n in ("first", "second")]}))
        with mock.patch.dict(os.environ, {"LOAD_LOCK_STATE_DIR": str(root), "PATH": str(node.parent)}), \
                mock.patch.object(runtime, "_resolved", None), \
                mock.patch.object(runtime, "get_settings", lambda: dict(runtime.DEFAULTS)):
            self.assertEqual(runtime.resolve_runtime(), ([str(node), first], "state"))
            shutil.rmtree(root / "first")
            self.assertEqual(runtime.resolve_runtime(), ([str(node), second], "state"))
            shutil.rmtree(root / "second")
            with self.assertRaises(runtime.RuntimeNotFound):
                runtime.resolve_runtime()

    def test_the_command_setting_applies_at_once(self):
        settings = dict(runtime.DEFAULTS)
        with mock.patch.object(runtime, "_resolved", ([sys.executable], "path")), \
                mock.patch.object(runtime, "get_settings", lambda: settings):
            for command in ("node /old/main.js", "node /new/main.js"):
                settings["load_lock_command"] = command
                self.assertEqual(runtime.resolve_runtime(), (command.split(), "config"))
            settings["load_lock_command"] = ""
            self.assertEqual(runtime.resolve_runtime(), ([sys.executable], "path"))


class HeartbeatWindows(unittest.TestCase):
    def setUp(self):
        self.now = 1000.0
        patch = mock.patch.object(tools.time, "monotonic", lambda: self.now)
        patch.start()
        self.addCleanup(patch.stop)
        self.heartbeat = tools.Heartbeat()
        self.heartbeat.touch("s1")

    def test_a_held_permit_is_renewed_for_4_hours_after_the_last_call(self):
        self.heartbeat.hold("prm", "s1", "worker")
        self.now += 4 * 3600 - 1
        self.assertEqual(self.heartbeat.renewed(), ["worker"])
        self.heartbeat.touch("s1")
        self.now += 4 * 3600 - 1
        self.assertEqual(self.heartbeat.renewed(), ["worker"])
        self.now += 1
        self.assertEqual(self.heartbeat.renewed(), [])

    def test_a_session_that_holds_nothing_is_renewed_for_15_minutes(self):
        self.now += 899
        self.assertEqual(self.heartbeat.renewed(), ["s1"])
        self.now += 1
        self.assertEqual(self.heartbeat.renewed(), [])

    def test_many_other_sessions_do_not_end_the_renewal(self):
        self.heartbeat.hold("prm", "s1", "s1")
        self.now += 3600
        for n in range(600):
            self.heartbeat.touch(f"other{n}")
        self.assertIn("s1", self.heartbeat.renewed())

    def test_a_finalized_session_is_renewed_again_once_it_calls(self):
        self.heartbeat.hold("prm", "s1", "worker")
        self.heartbeat.end_session("s1")
        self.assertEqual(self.heartbeat.renewed(), [])
        self.heartbeat.touch("s1")
        self.assertEqual(self.heartbeat.renewed(), ["s1", "worker"])


class Identity(FakeCli):
    def setUp(self):
        super().setUp()
        for patch in (
            mock.patch.dict(tools._FIRST_ID, clear=True),
            mock.patch.object(tools, "HEARTBEAT", tools.Heartbeat()),
            mock.patch.object(tools, "HERMES", None),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def compact(self, old, new):
        tools.post_compaction(old_session_id=old, session_id=new)

    def test_a_session_keeps_its_first_identity_through_its_compactions(self):
        self.compact("A", "B")
        self.compact("B", "C")
        self.compact("", "D")
        self.compact("C", "A")
        ids = {s: tools.agent_id({"session_id": s}) for s in "ABCD"}
        self.assertEqual(ids, {"A": "hermes:A", "B": "hermes:A", "C": "hermes:A", "D": "hermes:D"})

    def test_a_permit_is_renewed_again_after_a_finalization_then_a_compaction(self):
        tools.HEARTBEAT.touch("hermes:A")
        tools.HEARTBEAT.hold("prm", "hermes:A", "worker")
        self.answers(pending={"stdout": {}})
        tools.on_session_finalize(session_id="A")
        self.compact("A", "B")
        self.assertEqual(tools.HEARTBEAT.renewed(), [])
        tools.h_pending({}, session_id="B")
        self.assertEqual(tools.HEARTBEAT.renewed(), ["hermes:A", "worker"])

    def register(self, **context):
        self.settings["heartbeat"] = False
        handlers = {}
        plugin.register(types.SimpleNamespace(
            register_tool=lambda name, handler, **_: handlers.update({name: handler}),
            register_hook=lambda *_: None, register_command=lambda *_, **__: None, register_skill=lambda *_, **__: None,
            **context,
        ))
        return handlers

    def test_a_compacted_session_resumed_in_a_new_process_goes_on_with_what_it_had(self):
        chains = {"A": ["A", "B", "C"], "B": ["A", "B", "C"], "C": ["A", "B", "C"], "branch": ["branch"]}
        handlers = self.register(sessions=types.SimpleNamespace(lineage=lambda session: chains.get(session, [])))
        self.answers(**{"mark-started": {"stdout": {"entry": {"agentId": "hermes:A"}}}})
        handlers["load_lock_pending"]({}, session_id="C")
        handlers["load_lock_claim"]({"offer_token": "ofr"}, session_id="C")
        handlers["load_lock_cancel"]({"request_id": "req"}, session_id="C")
        self.assertEqual(["--agent=hermes:A" in call for call in self.calls()], [True] * 3)
        handlers["load_lock_mark_started"]({"permit_token": "prm"}, session_id="C")
        self.assertEqual(tools.HEARTBEAT.renewed(), ["hermes:A"])
        self.compact("C", "D")
        ids = [tools.agent_id({"session_id": s}) for s in ("D", "branch", "unknown")]
        self.assertEqual(ids, ["hermes:A", "hermes:branch", "hermes:unknown"])

    def test_an_identity_does_not_change_with_the_answers_of_hermes(self):
        broken = RuntimeError("store")
        for answers, identity in (([["A", "B"], broken], "hermes:A"), ([broken, ["A", "B"]], "hermes:B"), ([[], ["A", "B"]], "hermes:B")):
            with self.subTest(answers), mock.patch.dict(tools._FIRST_ID, clear=True):
                self.register(sessions=types.SimpleNamespace(lineage=mock.Mock(side_effect=answers)))
                self.assertEqual([tools.agent_id({"session_id": "B"}) for _ in range(2)], [identity] * 2)
                self.compact("B", "C")
                self.assertEqual(tools.agent_id({"session_id": "C"}), identity)

    def test_without_a_lineage_only_the_compactions_of_this_process_are_known(self):
        for context in ({}, {"sessions": types.SimpleNamespace()}):
            with self.subTest(context), mock.patch.dict(tools._FIRST_ID, clear=True):
                self.register(**context)
                self.compact("A", "B")
                self.assertEqual([tools.agent_id({"session_id": s}) for s in "ABC"], ["hermes:A", "hermes:A", "hermes:C"])


class DashboardApi(FakeCli):
    def setUp(self):
        super().setUp()
        fastapi = types.ModuleType("fastapi")
        fastapi.APIRouter = lambda: types.SimpleNamespace(get=lambda path: lambda f: f)
        with mock.patch.dict(sys.modules, {"fastapi": fastapi}):
            self.api = load("load_lock_plugin_api", PLUGIN / "dashboard" / "plugin_api.py")
        self.api._RUNTIME = runtime
        self.api._PUSH_STARTED = True

    def test_no_command_of_the_dashboard_may_start_a_daemon(self):
        envs = []

        def run_cli(args, env=None, **_):
            envs.append((args[0], env))
            return 0, "{}", ""

        with mock.patch.object(runtime, "run_cli", run_cli), mock.patch.object(self.api.subprocess, "Popen") as popen:
            self.api.snapshot()
            self.api.machine()
            self.api.events()
            self.api._start_tail()
        no_spawn = {"LOAD_LOCK_NO_SPAWN": "1"}
        self.assertEqual(envs, [("status", no_spawn), ("inspect", no_spawn), ("events", no_spawn)])
        self.assertEqual(popen.call_args.kwargs["env"], {**runtime.child_env(), **no_spawn})

    def test_events_say_which_daemon_numbered_them(self):
        self.answers(events={"stdout": {"events": [{"id": 2}], "latestEventId": 2, "epoch": 7}})
        self.assertEqual(self.api.events(since=5), {"ok": True, "events": [{"id": 2}], "latest_event_id": 2, "epoch": 7})
        self.assertEqual(self.calls(), [["events", "--since", "5", "--json"]])

    @under_the_c_locale
    def test_the_tail_reads_utf_8_whatever_the_locale_and_goes_on(self):
        text = "/tmp/\u00e9t\u00e9 \U0001f512"
        lines = [json.dumps({"id": 1, "reason": text}, ensure_ascii=False).encode(), b'{"id": 2, "reason": "\xff"}', b'{"id": 3}']
        output = self.dir / "events"
        output.write_bytes(b"\n".join(lines) + b"\n")
        cat = "import shutil, sys; shutil.copyfileobj(open(sys.argv[1], 'rb'), sys.stdout.buffer)"
        with mock.patch.object(runtime, "resolve_runtime", lambda: ([sys.executable, "-c", cat, str(output)], "test")):
            tail = self.api._start_tail()
        self.addCleanup(self.api._end_tail, tail)
        self.assertEqual([json.loads(line) for line in tail.stdout], [{"id": 1, "reason": text}, {"id": 2, "reason": "\ufffd"}, {"id": 3}])

    def test_a_missing_runtime_is_told_once(self):
        def missing():
            raise runtime.RuntimeNotFound("none found")

        with mock.patch.object(runtime, "resolve_runtime", missing):
            self.assertEqual(self.api.snapshot(), {"ok": False, "error": "runtime unavailable: none found"})

    def test_an_error_is_that_of_the_cli(self):
        self.answers(status={"exit": 70, "stderr": "load-lock: daemon unreachable"})
        self.assertEqual(self.api.snapshot(), {"ok": False, "error": "load-lock: daemon unreachable", "exit_code": 70})


if __name__ == "__main__":
    unittest.main()
