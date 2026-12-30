"""load-lock tool implementations for the Hermes adapter.

Every tool shells out to the resolved load-lock CLI with ``--json`` (see
runtime.py for the resolution ladder) and normalizes the result into a single
JSON envelope that the model can rely on:

  {"ok": <bool>, "exit_code": <int>, ...<merged CLI JSON fields>...}

The CLI's exit-code convention carries queue semantics through the envelope:
0 ok; 64 usage; 65 protocol; 68 not granted / still running (JSON still printed,
and ok stays true — a queue position is not a failure);
69 offer, permit or wait resolution (e.g. expired, paused, cancelled), or an acquire or a wait
whose work already runs (ok stays true); 70 internal;
of run, 127 the command cannot start. Handlers
never raise — every failure path is a JSON result.

Identity is session-derived (see agent_id): one load-lock agent per Hermes
session, so offers and queue positions route back to the right conversation
and survive across every load-lock-registered toolset on the machine.

run_with_permit/job_status/job_stop implement a local Job registry over the
CLI's own ``load-lock run`` helper, which already owns the full lifecycle:
detached child in its own process group, atomic permit association, SIGTERM/
SIGINT forwarding, and permit release with outcome right before exit — so by
the time the CLI process is observed exited, the release round-trip has
completed (exact, not eventual).
"""

from __future__ import annotations

import codecs
import json
import os
import random
import re
import signal
import shutil
import subprocess
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from . import policy, runtime
from .runtime import EXIT_CANNOT_START, EXIT_INTERNAL, EXIT_PROTOCOL, EXIT_USAGE, EXIT_WAIT_FAIL, RuntimeNotFound, flag

TOOLSET = "load-lock"

# ---------------------------------------------------------------------------
# identity
# ---------------------------------------------------------------------------


_FIRST_ID: Dict[str, str] = {}  # agent id of a session -> the one its conversation began with, settled at its first use

HERMES: Any = None  # the context Hermes registered this plugin with


def _first_session(session_id: str) -> str:
    """The session that the compactions leading to this one started from, itself when Hermes cannot tell.

    Hermes 1.1.0+ lists them oldest first, and gives a branch, a reset or a
    subagent a list of its own.
    """
    try:
        return HERMES.sessions.lineage(session_id)[0]
    except Exception:
        return session_id


def agent_id(kwargs: Dict[str, Any]) -> str:
    """Session-derived agent identity: one load-lock agent per Hermes session.

    ``session_id`` is preferred; ``task_id`` (subagent dispatches) keeps
    parent and child distinguishable, which is exactly what a machine-wide
    budget wants when a session spawns parallel workers. A session that a
    compaction made keeps the identity of the one it continues, whose
    requests and permits it goes on with.
    """
    for key in ("agent_id", "session_id", "task_id"):
        value = kwargs.get(key)
        if isinstance(value, str) and value.strip():
            agent = "hermes:" + value.strip()
            if agent not in _FIRST_ID:
                _FIRST_ID[agent] = "hermes:" + _first_session(value.strip())
            return _FIRST_ID[agent]
    return "hermes:pid-" + str(os.getpid())


class RequestsAs:
    """The requests that the sessions of this process acquired or rejoined under another agent id."""

    def __init__(self, limit: int = 1024):
        self._limit = limit
        self._lock = threading.Lock()
        self._sessions: Dict[str, Tuple[str, set]] = {}  # request id -> (agent id, sessions)
        self._ended: Dict[str, float] = {}  # session -> when it was last finalized

    def note(self, request_id: str, owner: str, session: str, asked_at: float) -> bool:
        """False, noting nothing, when the session has ended since it asked."""
        with self._lock:
            if self._ended.get(session, -1.0) >= asked_at:
                return False
            known = self._sessions.pop(request_id, (owner, set()))
            known[1].add(session)
            self._sessions[request_id] = known
            self._bound(self._sessions)
            return True

    def forget(self, request_id: Any) -> None:
        with self._lock:
            self._sessions.pop(request_id, None)

    def owners(self, session: str) -> List[str]:
        """The other agents that the session acts as."""
        with self._lock:
            return sorted({owner for owner, sessions in self._sessions.values() if session in sessions})

    def end_session(self, session: str) -> Dict[str, set]:
        """The requests of the session, by agent id."""
        made: Dict[str, set] = {}
        with self._lock:
            self._ended.pop(session, None)
            self._ended[session] = time.monotonic()
            self._bound(self._ended)
            for request_id, (owner, sessions) in list(self._sessions.items()):
                if session not in sessions:
                    continue
                made.setdefault(owner, set()).add(request_id)
                sessions.remove(session)
                if not sessions:
                    del self._sessions[request_id]
        return made

    def _bound(self, entries: Dict[str, Any]) -> None:
        if len(entries) > self._limit:
            del entries[next(iter(entries))]


# ---------------------------------------------------------------------------
# heartbeat: untracked-permit lease renewal (mark_started)
# ---------------------------------------------------------------------------


class Heartbeat:
    """Renew the untracked-permit leases of living sessions.

    The plugin process is long-lived with the agent, so — unlike one-shot
    CLI calls — it can keep ``mark_started`` permits alive while the session
    lives. Every ``interval_s``, ``load-lock heartbeat`` renews the sessions
    seen in the last ``window_s``, and the owner of each permit marked as
    started here, until its release or the ``on_session_finalize`` of the
    session that marked it. The permits that a session marked before this
    process are those the daemon lists for it, asked once. Hermes never
    finalizes some sessions (cron runs, some subagents), so that renewal also
    stops ``held_window_s`` after the last load-lock call of the session. When a session (or this plugin/agent
    process) dies, renewal stops and the daemon reclaims the
    lease: a dead agent never strands a permit. Heartbeats are idempotent
    and harmless for agents that hold nothing.
    """

    def __init__(self, interval_s: float = 15.0, window_s: float = 900.0, held_window_s: float = 4 * 3600.0):
        self.interval_s = interval_s
        self.window_s = window_s
        self.held_window_s = held_window_s
        self._lock = threading.Lock()
        self._seen: Dict[str, float] = {}
        self._held: Dict[str, Tuple[str, str]] = {}  # permit token -> (session, owner)
        self._to_list: set = set()  # sessions whose held permits are to ask for
        self._listed: set = set()  # those whose held permits are known
        self.releases = 0  # so far: a listing asked for before one may still show its permit
        self._stop_evt = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def touch(self, agent: str) -> None:
        with self._lock:
            self._seen[agent] = time.monotonic()
            if agent not in self._listed:
                self._to_list.add(agent)
            if len(self._seen) > 512:  # prune dead sessions occasionally
                now = time.monotonic()
                self._seen = {
                    a: t for a, t in self._seen.items() if now - t < self.held_window_s
                }
                self._to_list &= self._seen.keys()
                self._listed &= self._seen.keys()

    def hold(self, permit_token: str, session: str, owner: str) -> None:
        with self._lock:
            self._held[permit_token] = (session, owner)

    def recall(self, session: str, held: List[Dict[str, Any]], releases: int) -> None:
        """Hold the permits marked as started among those the daemon listed for a session, once.

        ``releases`` is their count when the listing was asked for: after another one, it is asked for again.
        """
        with self._lock:
            if session in self._listed:
                return
            if releases != self.releases:
                self._to_list.add(session)
                return
            self._to_list.discard(session)
            self._listed.add(session)
            for entry in held:
                if entry.get("phase") == "running_untracked" and entry.get("permit_token"):
                    self._held.setdefault(entry["permit_token"], (session, session))

    def release(self, permit_token: str) -> None:
        with self._lock:
            self._held.pop(permit_token, None)
            self.releases += 1

    def end_session(self, session: str) -> None:
        """Stop the renewal of a session, unless it calls again."""
        with self._lock:
            self._seen.pop(session, None)
            self._to_list.discard(session)

    def renewed(self) -> List[str]:
        now = time.monotonic()
        with self._lock:
            age = {a: now - t for a, t in self._seen.items()}
            agents = {a for a, quiet_s in age.items() if quiet_s < self.window_s}
            agents.update(
                owner for session, owner in self._held.values()
                if session in age and age[session] < self.held_window_s
            )
        return sorted(agents)

    def start(self) -> None:
        if self._thread is not None:
            return
        self._thread = threading.Thread(
            target=self._run, name="load-lock-heartbeat", daemon=True
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop_evt.set()

    def beat(self) -> None:
        for agent in self.renewed():
            runtime.run_cli(["heartbeat", flag("agent", agent)], timeout_s=15.0, env=runtime.NO_SPAWN)
        with self._lock:
            sessions, self._to_list = sorted(self._to_list), set()
        for session in sessions:  # one that gets no answer is asked for again at its next call
            _list_held(session, session, timeout_s=15.0, env=runtime.NO_SPAWN)

    def _run(self) -> None:
        while not self._stop_evt.wait(self.interval_s):
            try:
                self.beat()
            except Exception:
                # daemon unreachable / runtime missing: the next tool call
                # reconnects; a failing heartbeat just means the lease lapses.
                pass


# ---------------------------------------------------------------------------
# local Job registry (run_with_permit / job_status / job_stop)
# ---------------------------------------------------------------------------

_OUTPUT_CHUNKS = 200
_OUTPUT_TAIL_CHARS = 4000
# Enough for these characters, of 4 bytes at most, and for one cut at each end.
_OUTPUT_TAIL_BYTES = 4 * (_OUTPUT_TAIL_CHARS + 2)

# How the last line of a `load-lock run` that wrote no status file starts when the command does not run.
_NOT_STARTED = tuple(
    "load-lock: " + text
    for text in ("cannot start command", "permit no longer startable", "permit already in use", "permit not associated", "run: cannot write --status-file")
)

_STATUS_FILE = "status.json"
# How long the CLI may take to say what the daemon answered to the start of the command.
_START_ANSWER_S = 3.0
# How long a run whose command was refused may take to end, and its permit to be asked about.
_REFUSED_END_S = 30.0

# How long the processes of a job may take to end after SIGTERM.
_KILL_AFTER_S = 5.0
# How many times the daemon is asked which processes those are, when it does not answer.
_KILL_ATTEMPTS = 60
# How the answer about a permit starts when the daemon gave none.
_NOT_ASKED = "the daemon could not be asked"
# How long a stop waits for the daemon to say whether a run that has exited left processes.
_SETTLE_S = 5.0
# How often the background processes that still write to the output of a job are looked at.
_GROUP_WATCH_S = 5.0


class SeveralRuns(Exception):
    """Several runs may have started what holds a permit."""


class Job:
    __slots__ = (
        "id", "proc", "command", "permit_token", "agent", "spawned_ms", "ended_ms", "started_at",
        "exited_at", "exit_code", "output", "lock", "done", "stop_sent", "stop_requested",
        "permit_held", "unseen_end_of", "status_dir", "status",
        "file_tail",
    )

    def __init__(self, proc, command: str, permit_token: str, agent: str, spawned_ms: float, status_dir: str = ""):
        self.id = "job_%d_%s" % (proc.pid, "".join(random.choices("abcdefghijklmnopqrstuvwxyz0123456789", k=6)))
        self.proc = proc
        self.command = command
        self.permit_token = permit_token
        self.agent = agent
        self.spawned_ms = spawned_ms  # epoch, as the daemon's times
        self.ended_ms = float("inf")
        self.started_at = time.monotonic()
        self.exited_at: Optional[float] = None
        self.exit_code: Optional[int] = None
        self.output: List[str] = []
        self.lock = threading.Lock()
        self.done = threading.Event()
        self.stop_sent = False  # to the CLI, to end what the job runs
        self.stop_requested = False  # while its command ran
        # Who still holds the permit once the CLI has exited, in words; "" when nobody does.
        self.permit_held = ""
        # The request that holds it for processes that have all ended, until the daemon sees it.
        self.unseen_end_of = ""
        self.status_dir = status_dir
        # What the CLI wrote to its --status-file; None when it has none or wrote nothing.
        self.status: Optional[Dict[str, Any]] = None
        # The end of the file of the output, once that file is removed.
        self.file_tail: Optional[str] = None

    @property
    def running(self) -> bool:
        return not self.done.is_set()

    @property
    def permit_released(self) -> bool:
        return self.done.is_set() and not self.permit_held

    @property
    def refusal(self) -> str:
        """Why the command does not run, or "" when it did."""
        if self.status is not None:
            return f"load-lock: {self.status.get('message')}" if "code" in self.status else ""
        if self.exit_code not in (EXIT_CANNOT_START, EXIT_USAGE, EXIT_PROTOCOL, EXIT_WAIT_FAIL):
            return ""
        # The command's own output may leave no line break before it.
        last = (self.tail().splitlines() or [""])[-1]
        starts = [last.find(text) for text in _NOT_STARTED if text in last]
        return last[min(starts):] if starts else ""

    @property
    def stopped(self) -> bool:
        """Whether job_stop ended it, before its command started included."""
        return self.stop_requested and (not self.refusal or (self.status or {}).get("code") == "interrupted")

    @property
    def command_ended(self) -> bool:
        """Whether the CLI, which may still wait for background processes, said that the command has ended."""
        self.read_status()
        return "exit_code" in (self.status or {})

    def read_status(self) -> None:
        """Take what the CLI has written to its --status-file so far."""
        if not self.status_dir:
            return
        try:
            status = json.loads((Path(self.status_dir) / _STATUS_FILE).read_text(encoding="utf-8"))
            if isinstance(status, dict):
                self.status = runtime.snake_keys(status)
        except (OSError, ValueError):
            pass

    @property
    def warning(self) -> Optional[str]:
        """What the daemon says of a command that does not fit beside the other jobs."""
        if self.running and (self.status or {}).get("tracked") is False:
            self.read_status()
        return (self.status or {}).get("warning")

    def await_start(self) -> None:
        """Wait for what the daemon answers to the start of the command, or for the end of the run."""
        deadline = time.monotonic() + _START_ANSWER_S
        while self.status_dir and time.monotonic() < deadline:
            self.read_status()
            if self.refusal:
                self.done.wait(_REFUSED_END_S)
                return
            if self.status is not None and self.status.get("tracked") is not False:
                return
            if self.done.wait(0.02):
                return

    def refresh_permit(self) -> None:
        """Ask again about a permit that was still held at the last answer."""
        if self.done.is_set() and self.permit_held:
            self.permit_held, self.unseen_end_of = _permit_holder(self.permit_token)

    def settle_permit(self, timeout_s: float) -> None:
        """The same, waiting for the daemon when all that is left is for it to see that the processes have ended."""
        self.refresh_permit()
        if self.unseen_end_of and timeout_s > 0:
            runtime.call_cli(
                ["wait", "--job", self.unseen_end_of, "--timeout", str(int(timeout_s * 1000))], timeout_s=timeout_s + 60.0
            )
            self.refresh_permit()

    def append(self, text: str) -> None:
        with self.lock:
            self.output.append(text)
            if len(self.output) > _OUTPUT_CHUNKS:
                self.output[:] = ["".join(self.output)[-_OUTPUT_TAIL_CHARS:]]

    def tail(self) -> str:
        try:
            written = self._read_file()
        except OSError:
            written = self.file_tail or ""  # removed meanwhile, or not readable now
        with self.lock:
            return (written + "".join(self.output))[-_OUTPUT_TAIL_CHARS:]

    def _read_file(self, final: bool = False) -> str:
        """The end of the file the command writes to; "" when its output comes through the pipes."""
        if self.file_tail is not None:
            return self.file_tail
        if "output_file" not in (self.status or {}):
            self.read_status()
        path = (self.status or {}).get("output_file")
        if not path:
            return ""
        with open(path, "rb") as stream:
            start = max(0, stream.seek(0, os.SEEK_END) - _OUTPUT_TAIL_BYTES)
            stream.seek(start)
            data = stream.read(_OUTPUT_TAIL_BYTES)
        if start:
            data = re.sub(rb"\A[\x80-\xbf]{1,3}", b"", data)
        return codecs.getincrementaldecoder("utf-8")("replace").decode(data, final)

    def finish_output(self) -> bool:
        """Keep the end of the output and remove its file; False while the job may still write to it, or it cannot be read."""
        path = (self.status or {}).get("output_file")
        if not path or self.file_tail is not None:
            return True
        if hasattr(os, "killpg"):
            running = _group_alive(self.status["pid"])
        else:
            self.refresh_permit()
            running = bool(self.permit_held)
        if running:
            return False
        try:
            self.file_tail = self._read_file(final=True)
        except FileNotFoundError:
            self.file_tail = ""
        except OSError:
            return False
        try:
            os.unlink(path)
        except OSError:
            pass  # a later job removes it
        return True

    def snapshot(self) -> Dict[str, Any]:
        return {
            "job_id": self.id,
            "command": self.command,
            "running": self.running,
            "exit_code": None if self.running else self.exit_code,
            "output_tail": self.tail(),
            **({"warning": self.warning} if self.warning else {}),
        }


def _held_entry(token: str) -> Optional[Dict[str, Any]]:
    """The held request of a permit, None once it is released. Raises when the daemon cannot be asked.

    Tokens show only in the holder's own pending list, and the permit may have
    been acquired by another session, so each current holder is asked.
    """
    holders = {h["agent_id"] for pool in _ask(["status"])["pools"] for h in pool["holders"]}
    held = [e for agent in sorted(holders) for e in _ask(["pending", flag("agent", agent)])["held"]]
    return next((e for e in held if e["permit_token"] == token), None)


def _signal_group(pgid: int, signum: int) -> None:
    try:
        os.killpg(pgid, signum)
    except OSError:
        pass  # ended meanwhile


def _group_alive(pgid: int) -> bool:
    """Whether a process of the group runs; one that has ended and waits for its parent does not.

    With threads left, only the main one has ended: the rule of hasExited in src/shared/proc-stat.ts.
    """
    if not hasattr(os, "killpg"):
        return True
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    stats = list(Path("/proc").glob("[0-9]*/stat"))
    for path in stats:
        try:
            fields = path.read_text(errors="replace").rpartition(")")[2].split()  # from the state on
            state, pgrp, threads = fields[0], int(fields[2]), int(fields[17])
        except (OSError, ValueError, IndexError):
            continue  # ended meanwhile
        if pgrp == pgid and (state not in ("Z", "X") or threads > 1):
            return True
    return not stats


def _permit_holder(token: str) -> Tuple[str, str]:
    """Who still holds the permit and what to do about it, as the daemon says; "" when nobody does.

    Then the request that holds it, when it does so for processes that have all ended.
    """
    try:
        entry = _held_entry(token)
        if entry is None:
            return "", ""
        request = f"request {entry['request_id']}"
        if entry.get("pgid") and not _group_alive(entry["pgid"]):
            return f"its processes have ended, and the daemon releases it by itself once it sees it ({request})", entry["request_id"]
        if entry.get("pgid"):
            return (
                f"processes still run under it ({request}, process group {entry['pgid']}); sleep until they end "
                "with load_lock_wait_for_completion(request_id), or end them"
            ), ""
        return f"{request} has it in phase {entry.get('phase')}; release it if nothing runs under it", ""
    except Exception as exc:
        return f"{_NOT_ASKED} ({exc}); check load_lock_status", ""


def _ask(args: List[str]) -> Dict[str, Any]:
    answer = runtime.call_cli(args, timeout_s=30.0)
    if answer["exit_code"] != 0:
        raise RuntimeError(answer.get("stderr") or answer.get("error") or f"exit code {answer['exit_code']}")
    return answer


def _tell_stopping(permit_token: str) -> None:
    """Have the daemon learn nothing from a run that is about to be stopped; a CLI without the command is not asked."""
    try:
        if runtime.reads_permit_env("mark-stopping"):
            runtime.call_with_permit("mark-stopping", permit_token, timeout_s=10.0)
    except Exception:
        pass  # the stop goes on


class JobManager:
    """Jobs are Popen of ``load-lock run -- <command>``, the permit in LOAD_LOCK_PERMIT.

    The CLI run helper blocks until the job exits and owns the whole permit
    lifecycle (detached child, own process group, atomic start_job
    association, release-with-outcome before exit, exit code passthrough),
    so the CLI process's exit IS the job's exit, and the permit is already
    released by then, unless background processes of the command hold it, the
    command was refused, or the CLI was killed: the daemon is asked. If this
    plugin process dies, the CLI and the command keep running, as the output of
    the command goes to a file (--capture), and the CLI still releases on
    completion; the daemon additionally watches the job's process group. With a
    CLI that has no such flag, or can make no file, the output comes through
    pipes, and a command that writes ends with this process.
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._jobs: Dict[str, Job] = {}

    def start(
        self, permit_token: str, command: str, cwd: Optional[str] = None, agent: str = ""
    ) -> Job:
        prefix, source = runtime.resolve_runtime()
        argv: List[Any] = ["run"]
        env: Dict[str, Any] = runtime.child_env(job=True)
        run_help = runtime.command_help("run")
        # A run that ignored LOAD_LOCK_PERMIT would acquire a second permit.
        if "LOAD_LOCK_PERMIT" in run_help:
            env["LOAD_LOCK_PERMIT"] = runtime.encoded(permit_token)
        else:
            argv.append(flag("permit", permit_token))
        if cwd:
            argv.append(flag("cwd", cwd))
        status_dir = ""
        if "--status-file" in run_help:
            try:
                status_dir = tempfile.mkdtemp(prefix="load-lock-run-")
                argv += ["--status-file", os.fsencode(os.path.join(status_dir, _STATUS_FILE))]
                if "--capture" in run_help:
                    argv.append("--capture")
            except OSError:
                pass  # no usable temporary directory: the refusal is read in the output
        argv += ["--", command]
        spawned_ms = time.time() * 1000
        try:
            proc = subprocess.Popen(
                runtime.child_argv(prefix, source, argv),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                stdin=subprocess.DEVNULL,
                env=env,
                # A Ctrl-C in the terminal of Hermes, or its end, is not for the job.
                start_new_session=True,
            )
        except BaseException:
            if status_dir:
                shutil.rmtree(status_dir, ignore_errors=True)
            raise
        job = Job(proc, command, permit_token, agent, spawned_ms, status_dir)
        with self._lock:
            self._jobs[job.id] = job
            if len(self._jobs) > 256:  # bound memory: forget long-dead jobs
                dead = [j for j in self._jobs.values() if not j.running]
                for j in dead[:-64]:
                    del self._jobs[j.id]
        threading.Thread(
            target=self._pump, args=(proc.stdout, job), daemon=True,
            name=f"load-lock-out-{job.id}",
        ).start()
        err_pump = threading.Thread(
            target=self._pump, args=(proc.stderr, job), daemon=True,
            name=f"load-lock-err-{job.id}",
        )
        err_pump.start()
        threading.Thread(
            target=self._reap, args=(proc, job, err_pump), daemon=True,
            name=f"load-lock-reap-{job.id}",
        ).start()
        return job

    @staticmethod
    def _pump(stream, job: Job) -> None:
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        try:
            while chunk := stream.read1(4096):
                job.append(decoder.decode(chunk))
            job.append(decoder.decode(b"", final=True))
        except Exception:
            pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    def _reap(self, proc: subprocess.Popen, job: Job, err_pump: threading.Thread) -> None:
        code = proc.wait()  # the CLI run exits with the job's exit code
        job.exited_at = time.monotonic()
        job.ended_ms = time.time() * 1000
        # Background processes keep the pipe open, so its end may never come.
        err_pump.join(0.2)
        job.read_status()
        if job.status_dir:
            shutil.rmtree(job.status_dir, ignore_errors=True)
        job.exit_code = code
        self._give_back(job)
        job.permit_held, job.unseen_end_of = _permit_holder(job.permit_token)
        finished = job.finish_output()
        job.done.set()
        while not finished:
            time.sleep(_GROUP_WATCH_S)
            finished = job.finish_output()

    def _give_back(self, job: Job) -> None:
        """Release the permit of a run stopped before its command started: it leaves it as it was.

        A run that SIGKILL ended could not say whether its command started.
        """
        if not job.stopped or job.exit_code == -getattr(signal, "SIGKILL", 9):
            return
        with self._lock:
            if any(j is not job and j.exited_at is None and j.permit_token == job.permit_token for j in self._jobs.values()):
                return
        try:
            entry = _held_entry(job.permit_token)
            if entry and entry.get("phase") == "claimed":
                runtime.call_with_permit("release", job.permit_token, ["--reason=stopped before its command started"])
        except Exception:
            pass  # the permit is then told as held

    def get(self, job_id: str) -> Optional[Job]:
        with self._lock:
            return self._jobs.get(job_id)

    def _own_group(self, job: Job) -> Optional[int]:
        """The process group of a job that still runs. Raises when it cannot be told.

        A permit covers one command and refuses the others, so its group is
        that of the one run which may have started it. A run that SIGTERM ended
        had most likely not started its command: it would have forwarded it.
        """
        entry = _held_entry(job.permit_token)
        if not entry or not entry.get("pgid"):
            return None
        with self._lock:
            runs = [
                j for j in self._jobs.values()
                if j.permit_token == job.permit_token and not j.refusal
                and j.spawned_ms <= (entry.get("started_at") or 0) <= j.ended_ms
            ]
        runs = [j for j in runs if j.proc.poll() != -signal.SIGTERM] or runs
        if job not in runs:
            return None
        if len(runs) > 1:
            raise SeveralRuns("several runs may have started them")
        return entry["pgid"]

    def stop(self, job: Job) -> Tuple[bool, str]:
        """SIGTERM what the job runs, then SIGKILL after _KILL_AFTER_S what is
        left of it. Whether it is being stopped, and, when it is not known
        whether processes of it are left to stop, why."""
        if job.proc.poll() is None:
            if job.stop_sent:
                return True, ""
            job.stop_sent = True
            job.stop_requested = not job.command_ended
            try:
                job.proc.terminate()  # the CLI run forwards it to the job's process group
            except OSError:
                pass
        else:
            # The command has exited: only its background processes may be left.
            if not job.done.wait(_SETTLE_S):
                return (True, "") if job.stop_sent else (False, "the daemon has not answered yet; call load_lock_job_stop again")
            job.refresh_permit()
            if not job.permit_held or job.refusal:
                return False, ""
            try:
                group = self._own_group(job)
            except SeveralRuns as exc:
                return False, f"{exc}; {job.permit_held}"
            except Exception as exc:
                return False, f"{_NOT_ASKED} ({exc}); call load_lock_job_stop again"
            if group is None:
                return False, ""
            _tell_stopping(job.permit_token)
            _signal_group(group, signal.SIGTERM)
        threading.Thread(
            target=self._escalate, args=(job,), daemon=True,
            name=f"load-lock-kill-{job.id}",
        ).start()
        return True, ""

    def _escalate(self, job: Job) -> None:
        """SIGKILL what is left of a job.

        Its process group outlives the CLI run, so the run is killed only when
        the daemon knows of no group.
        """
        for _ in range(_KILL_ATTEMPTS):
            time.sleep(_KILL_AFTER_S)
            if job.permit_released:
                return
            try:
                group = self._own_group(job)
            except Exception:
                continue
            if group is not None:
                _signal_group(group, signal.SIGKILL)
            elif job.running:
                job.proc.kill()
            return


# ---------------------------------------------------------------------------
# shared plumbing
# ---------------------------------------------------------------------------

HEARTBEAT = Heartbeat()
REQUESTS_AS = RequestsAs()
JOBS = JobManager()


def _envelope(args: List[str], kwargs: Dict[str, Any], timeout_s: float) -> Dict[str, Any]:
    """Run the CLI, merge the JSON result, touch the heartbeat for the agent."""
    HEARTBEAT.touch(agent_id(kwargs))
    return runtime.call_cli(args, timeout_s=timeout_s)


def _permit_envelope(command: str, token: str, kwargs: Dict[str, Any], args: Sequence[str] = ()) -> Dict[str, Any]:
    """The same for a command on a permit."""
    HEARTBEAT.touch(agent_id(kwargs))
    return runtime.call_with_permit(command, token, args)


def _list_held(session: str, owner: str, **options: Any) -> Dict[str, Any]:
    """The requests of an agent; the heartbeat learns from those of the session itself."""
    releases = HEARTBEAT.releases
    listing = runtime.call_cli(["pending", flag("agent", owner)], **options)
    if owner == session and listing["ok"] and isinstance(listing.get("held"), list):
        HEARTBEAT.recall(session, listing["held"], releases)
    return listing


def _as_int(value: Any) -> Optional[int]:
    try:
        if value is None or value is True or value is False:
            return None
        return int(value)
    except (TypeError, ValueError):
        return None


def _hoist_entry(envelope: Dict[str, Any], *keys: str) -> Dict[str, Any]:
    """Copy entry fields to the envelope top level (MCP-result parity):
    the model reads permit_token/request_id without digging into entry."""
    entry = envelope.get("entry")
    if isinstance(entry, dict):
        for key in keys:
            if entry.get(key) is not None:
                envelope.setdefault(key, entry[key])
    return envelope


_START_WORK = "Start the heavy work now via load_lock_run_with_permit (best: it releases the permit itself), or start it yourself with load_lock_attach_pid right after starting a background process, or load_lock_mark_started right before a command that blocks you, then release when done."

_RUNNING_NEXT_ACTION = {
    "running_tracked": "You hold the permit and its work is already running: do not start it again. Sleep with load_lock_wait_for_completion(request_id).",
    "running_untracked": "You hold the permit and its work is marked as started: do not start it again. Release when it has ended.",
}

_ACQUIRE_NEXT_ACTION = {
    "granted": "You hold the permit. " + _START_WORK,
    "queued": "Keep doing light work. Capacity will be offered to you in FIFO order; check load_lock_pending at tool boundaries or pass wait_ms next time.",
    "paused": "Your request was paused (offer expired or declined). Call load_lock_rejoin(request_id) when ready to queue again.",
    "denied": "No capacity, or others wait for it, and you are not queued: do not start the heavy work. Retry later, or call load_lock_acquire without subscribe_if_busy: false to queue.",
}


def _as_str(value: Any) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _hermes_names(text: str) -> str:
    """A text of the CLI, with the tools it names as they are called here."""
    return re.sub(
        r"\b(run_with_permit|attach_pid|mark_started|wait_for_turn|wait_for_completion|job_stop|job_status|rejoin(?=\())",
        r"load_lock_\1", text,
    )


def _wait_answer(envelope: Dict[str, Any]) -> Dict[str, Any]:
    """The answer of `load-lock wait`: ok for each state a wait resolves to, whatever its exit code."""
    if not envelope.get("state"):
        return envelope
    envelope["ok"] = True
    # A CLI up to 1.7.4 gives the advice in its message ("job is cancelled — …"), or as detail when it has no other.
    said = re.search(r" is [a-z_ ]+ — (.+)", envelope.pop("stderr", ""), re.DOTALL)
    advice = envelope.get("next_action") or (said and said[1]) or envelope.get("detail")
    if advice:
        if envelope.get("detail") == advice:
            del envelope["detail"]
        envelope["next_action"] = _hermes_names(advice)
    owner = envelope.get("owner_agent_id")
    if owner:
        envelope["next_action"] = f"This request is live under another agent id than yours. If it is yours, wait for it with agent_id {json.dumps(owner)}."
    return envelope


def _takes_ended_session() -> bool:
    """Whether the CLI can end the part of one session in a request; another would cancel it for all."""
    try:
        return "--ended-session" in runtime.command_help("cancel")
    except RuntimeNotFound:
        return False


def _end_request(request_id: str, owner: str, session: str) -> bool:
    """Tell the daemon that a session which relied on a request has ended; whether that cancelled it. Starts no daemon."""
    ended = runtime.call_cli(
        ["cancel", flag("id", request_id), flag("agent", owner), flag("ended-session", session)], timeout_s=20.0, env=runtime.NO_SPAWN
    )
    return (ended.get("entry") or {}).get("state") == "cancelled"


def _request_envelope(cli: List[str], args: Dict[str, Any], kwargs: Dict[str, Any], timeout_s: float) -> Dict[str, Any]:
    """The same as _envelope for a call that makes the session rely on a request."""
    session, owner, asked_at = agent_id(kwargs), _caller(args, kwargs), time.monotonic()
    HEARTBEAT.touch(session)
    envelope = runtime.call_cli(cli, timeout_s=timeout_s, env={"LOAD_LOCK_SESSION": session})
    request_id = (envelope.get("entry") or {}).get("request_id")
    if request_id and owner != session and envelope.get("counted"):
        if not REQUESTS_AS.note(request_id, owner, session, asked_at) and _takes_ended_session():
            _end_request(request_id, owner, session)
    return envelope


# An argument of more than 128 KiB starts no process on Linux.
_MAX_COMMAND_BYTES = 64 * 1024


def _with_command(cli: List[str], args: Dict[str, Any], call: Callable[[List[str]], Dict[str, Any]]) -> Dict[str, Any]:
    """The call with the command of the job, or without it when it cannot be an argument, or for a CLI that refuses the
    flag and then does nothing."""
    command = _as_str(args.get("command"))
    if not command or "\0" in command or len(command.encode("utf-8", "replace")) > _MAX_COMMAND_BYTES:
        return call(cli)
    envelope = call([*cli, flag("command", command)])
    refused = envelope.get("exit_code") == runtime.EXIT_USAGE and "unknown flag --command" in str(envelope.get("stderr"))
    return call(cli) if refused else envelope


def _caller(args: Dict[str, Any], kwargs: Dict[str, Any]) -> str:
    return _as_str(args.get("agent_id")) or agent_id(kwargs)


# ---------------------------------------------------------------------------
# handlers (one per tool); each returns a JSON-serializable dict
# ---------------------------------------------------------------------------


def h_acquire(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    reason = _as_str(args.get("reason"))
    op_key = _as_str(args.get("op_key"))
    if not reason or not op_key:
        return {"ok": False, "error": "acquire requires 'reason' and 'op_key'"}
    cli = ["acquire", flag("reason", reason), flag("op-key", op_key), flag("agent", _caller(args, kwargs))]
    pool = _as_str(args.get("pool")) or _as_str(runtime.get_settings().get("pool"))
    if pool:
        cli.append(flag("pool", pool))
    prefix = _as_str(args.get("label_prefix"))
    if prefix:
        cli.append(flag("label-prefix", prefix))
    wait_ms = _as_int(args.get("wait_ms"))
    if wait_ms is not None:
        cli += ["--wait-ms", str(wait_ms)]
    if args.get("subscribe_if_busy") is False:
        cli += ["--no-queue"]
    weight = args.get("weight")
    weighs = weight is not None and weight != 1
    passed = False
    if weighs:
        # A CLI up to 1.7.4 has no --weight and would ignore it.
        try:
            code, described, stderr = runtime.run_cli(["help", "acquire"], json_output=False, timeout_s=30.0)
        except RuntimeNotFound as exc:
            return {"ok": False, "exit_code": runtime.EXIT_INTERNAL, "error": str(exc)}
        if code != 0:
            return {
                "ok": False,
                "exit_code": runtime.EXIT_INTERNAL,
                "error": f"nothing was acquired, the load-lock CLI did not say whether it takes a weight: {stderr.strip() or f'exit {code}'}",
            }
        passed = "--weight" in described
    if passed:
        cli.append(flag("weight", str(weight)))
    timeout = 60.0 if wait_ms is None else max(wait_ms / 1000.0 + 30.0, 30.0)
    envelope = _with_command(cli, args, lambda cli: _request_envelope(cli, args, kwargs, timeout))
    _hoist_entry(envelope, "request_id", "pool", "weight", "position", "permit_token", "start_deadline", "reason")
    if weighs and not passed and envelope.get("state"):
        envelope["weight_note"] = f"The load-lock CLI in use has no --weight: the weight of {weight} was not passed, and a new request weighs 1. A newer load-lock takes it."
    if envelope.get("position") is not None:
        envelope.setdefault("queue_position", envelope["position"])
    running = _RUNNING_NEXT_ACTION.get((envelope.get("entry") or {}).get("phase"))
    if running:
        envelope["ok"] = True
        envelope.pop("stderr", None)
    next_action = running or _ACQUIRE_NEXT_ACTION.get(envelope.get("state"))
    if next_action:
        envelope.setdefault("next_action", next_action)
    return envelope


def h_claim(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("offer_token"))
    if not token:
        return {"ok": False, "error": "claim requires 'offer_token'"}
    envelope = _envelope(["claim", flag("offer", token), flag("agent", _caller(args, kwargs))], kwargs, 60.0)
    _hoist_entry(envelope, "request_id", "permit_token", "phase", "start_deadline")
    if envelope.get("permit_token"):
        envelope.setdefault("state", "granted")
        envelope.setdefault("next_action", "Permit claimed. " + _START_WORK)
    return envelope


def h_release(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("permit_token"))
    if not token:
        return {"ok": False, "error": "release requires 'permit_token'"}
    cli = []
    for name in ("outcome", "reason"):
        value = _as_str(args.get(name))
        if value:
            cli.append(flag(name, value))
    envelope = _permit_envelope("release", token, kwargs, cli)
    if envelope.get("ok"):
        HEARTBEAT.release(token)
        REQUESTS_AS.forget((envelope.get("entry") or {}).get("request_id"))
    if isinstance(envelope.get("note"), str):
        envelope["note"] = _hermes_names(envelope["note"])
    return envelope


def h_cancel(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    request_id = _as_str(args.get("request_id"))
    if not request_id:
        return {"ok": False, "error": "cancel requires 'request_id'"}
    envelope = _envelope(["cancel", flag("id", request_id), flag("agent", _caller(args, kwargs))], kwargs, 60.0)
    if envelope.get("ok"):
        REQUESTS_AS.forget(request_id)
    return envelope


def h_decline(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("offer_token"))
    if not token:
        return {"ok": False, "error": "decline requires 'offer_token'"}
    return _envelope(["decline", flag("offer", token)], kwargs, 60.0)


def h_rejoin(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    request_id = _as_str(args.get("request_id"))
    if not request_id:
        return {"ok": False, "error": "rejoin requires 'request_id'"}
    envelope = _request_envelope(["rejoin", flag("id", request_id), flag("agent", _caller(args, kwargs))], args, kwargs, 60.0)
    _hoist_entry(envelope, "request_id", "position", "offer_token")
    if envelope.get("position") is not None:
        envelope.setdefault("queue_position", envelope["position"])
    if envelope.get("ok"):
        envelope.setdefault(
            "next_action",
            "Capacity was free: you have a new offer — load_lock_claim(offer_token) now."
            if envelope.get("state") == "offered"
            else f"Queued at position {envelope.get('queue_position') or envelope.get('position') or '?'}; continue light work.",
        )
    return envelope


def _pick_request(pending: Dict[str, Any]) -> Optional[str]:
    """Default watch target: oldest offered, then front-most queued, then
    oldest paused (same rule as src/shared/wait-turn.ts)."""
    offers = pending.get("offers") or []
    queue = pending.get("queue") or []
    paused = pending.get("paused") or []
    if offers:
        return offers[0].get("request_id")
    if queue:
        best = min(queue, key=lambda e: e.get("position") or 1 << 30)
        return best.get("request_id")
    if paused:
        return paused[0].get("request_id")
    return None


def h_wait_for_turn(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    session, agent = agent_id(kwargs), _caller(args, kwargs)
    HEARTBEAT.touch(session)
    request_id = _as_str(args.get("request_id"))
    if not request_id:
        probe = _list_held(session, agent, timeout_s=30.0)
        if not probe["ok"]:
            return probe
        request_id = _pick_request(probe)
        if not request_id:
            return {
                "state": "not_found",
                "ok": True,
                "next_action": "No queued/offered/paused request. Acquire first.",
            }
    timeout_ms = _as_int(args.get("timeout_ms"))
    timeout_ms = 600_000 if timeout_ms is None else timeout_ms
    envelope = _envelope(
        ["wait", flag("id", request_id), flag("agent", agent), "--timeout", str(timeout_ms)],
        kwargs,
        timeout_ms / 1000.0 + 60.0,
    )
    return _wait_answer(envelope)


def h_pending(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    session = agent_id(kwargs)
    HEARTBEAT.touch(session)
    return _list_held(session, _caller(args, kwargs), timeout_s=60.0)


def h_status(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    cli = ["status"]
    pool = _as_str(args.get("pool"))
    if pool:
        cli.append(flag("pool", pool))
    answer = _envelope(cli, kwargs, 60.0)
    # The CLI answers the person at a terminal: an agent is not shown the jobs of the others.
    for listed in answer.get("pools") or []:
        listed.pop("budget", None)
        for queued in listed.get("queue") or []:
            queued.pop("forecast", None)
        for holder in listed.get("holders") or []:
            holder.pop("running", None)
    return answer


def h_inspect_machine(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    return _envelope(["inspect"], kwargs, 60.0)


def h_get_config(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    return _envelope(["config"], kwargs, 60.0)


def h_configure(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    reason = _as_str(args.get("reason"))
    author = _as_str(args.get("author"))
    expected = _as_int(args.get("expected_version"))
    if not reason or not author or expected is None or expected < 0:
        return {
            "ok": False,
            "error": "configure requires 'expected_version' (the version load_lock_get_config shows), 'reason' and 'author'",
        }
    cli = ["configure", flag("reason", reason), flag("author", author), "--expected-version", str(expected)]
    changes = args.get("changes") or {}
    if not isinstance(changes, dict):
        return {"ok": False, "error": "configure 'changes' must be an object"}
    unsupported = []
    pools = changes.get("pools") or {}
    if pools:
        if not isinstance(pools, dict) or len(pools) != 1:
            return {
                "ok": False,
                "error": "this adapter sets one pool per configure call; adjust additional pools in separate calls (read get_config for the new version each time)",
            }
        name, spec = next(iter(pools.items()))
        spec = spec if isinstance(spec, dict) else {}
        capacity = _as_int(spec.get("capacity"))
        mode = spec.get("mode")
        remove = spec.get("remove") is True
        if capacity is None and (spec.get("capacity") is not None or (mode is None and not remove)):
            return {"ok": False, "error": "pool capacity must be an integer"}
        if mode is not None and not isinstance(mode, str):
            return {"ok": False, "error": "pool mode must be a string"}
        cli.append(flag("pool", str(name)))
        if capacity is not None:
            cli += ["--capacity", str(capacity)]
        if mode is not None:
            cli.append(flag("mode", mode))
        cli += [switch for switch, given in (("--create", spec.get("create") is True), ("--remove", remove)) if given]
    for key, option in (
        ("offer_timeout_ms", "--offer-timeout-ms"),
        ("max_wait_ms", "--max-wait-ms"),
        ("max_turn_wait_ms", "--max-turn-wait-ms"),
        ("start_timeout_ms", "--start-timeout-ms"),
        ("untracked_lease_ms", "--untracked-lease-ms"),
    ):
        value = _as_int(changes.get(key))
        if value is not None:
            cli += [option, str(value)]
    for key, option in (("sample_footprint", "--sample-footprint"), ("lower_priority", "--lower-priority")):
        switch = changes.get(key)
        if switch is None:
            continue
        if not isinstance(switch, bool):
            return {"ok": False, "error": f"{key} must be a boolean"}
        cli += [option, "on" if switch else "off"]
    heavy_commands = changes.get("heavy_commands")
    if heavy_commands is not None:
        if not isinstance(heavy_commands, str):
            return {"ok": False, "error": "heavy_commands must be a string"}
        cli.append(flag("heavy-commands", heavy_commands))
    guidance = changes.get("guidance") or {}
    if isinstance(guidance, dict):
        heuristic = _as_str(guidance.get("heavy_work_heuristic"))
        if heuristic:
            cli.append(flag("heavy-work-heuristic", heuristic))
        if guidance.get("notes") or guidance.get("agent"):
            unsupported.append("guidance.notes/guidance.agent")
    envelope = _envelope(cli, kwargs, 60.0)
    if unsupported:
        envelope["unapplied_changes"] = unsupported
    return envelope


def h_attach_pid(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("permit_token"))
    pid = _as_int(args.get("pid"))
    if not token or pid is None or pid <= 0:
        return {"ok": False, "error": "attach_pid requires 'permit_token' and a positive integer 'pid'"}
    return _with_command(["--pid", str(pid)], args, lambda cli: _permit_envelope("attach-pid", token, kwargs, cli))


def h_mark_started(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("permit_token"))
    if not token:
        return {"ok": False, "error": "mark_started requires 'permit_token'"}
    envelope = _permit_envelope("mark-started", token, kwargs)
    if envelope.get("ok"):
        session = agent_id(kwargs)
        owner = (envelope.get("entry") or {}).get("agent_id") or session
        HEARTBEAT.hold(token, session, owner)
        envelope["note"] = (
            "The Hermes plugin renews this permit's lease automatically until "
            "your session ends, for 4 hours at most after your last load-lock "
            "call; after that, or if the session dies, the daemon reclaims it. "
            "Prefer run_with_permit for full lifecycle ownership."
        )
    return envelope


_SANDBOXED_NEXT_ACTION = (
    "Keep the permit and run the command with the terminal tool instead: load_lock_mark_started(permit_token), "
    "run it via terminal, then load_lock_release(permit_token, outcome)."
)


def h_run_with_permit(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    token = _as_str(args.get("permit_token"))
    command = _as_str(args.get("command"))
    if not token or not command:
        return {"ok": False, "error": "run_with_permit requires 'permit_token' and 'command'"}
    # Jobs run on this host. Under a docker/ssh/modal/... terminal backend the
    # user chose a sandbox for commands, so never run around it.
    try:
        backend = runtime.terminal_backend()
    except Exception as exc:
        return {"ok": False, "error": (
            f"load_lock_run_with_permit refused: could not determine Hermes's terminal backend ({exc}), "
            "and it only runs commands on the local host."), "next_action": _SANDBOXED_NEXT_ACTION}
    if backend != "local":
        return {"ok": False, "error": (
            f"load_lock_run_with_permit refused: Hermes's terminal backend is '{backend}', and this tool "
            "would run the command on the host, outside that sandbox."), "next_action": _SANDBOXED_NEXT_ACTION}
    agent = agent_id(kwargs)
    HEARTBEAT.touch(agent)
    try:
        job = JOBS.start(token, command, _as_str(args.get("cwd")) or None, agent)
    except RuntimeNotFound as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": f"failed to spawn job: {exc}"}
    # A command that ends or is refused at once is reported as such, not as a
    # running job.
    if job.done.wait(0.25) or (job.proc.poll() is not None and job.done.wait(30)):
        return wait_local_job(job, 0)
    note = (
        "Background job started under permit. Do NOT release the permit "
        "manually — it auto-releases when the job exits. Sleep through the "
        "execution with load_lock_wait_for_completion(job_id); "
        "load_lock_job_status(job_id) for a quick check; load_lock_job_stop "
        "to terminate."
    )
    if not args.get("wait"):
        job.await_start()
        if job.done.is_set():
            return wait_local_job(job, 0)
        envelope = job.snapshot()
        envelope.update({"state": "running", "ok": True, "note": note})
        return envelope
    wait_ms = _as_int(args.get("wait_timeout_ms"))
    return wait_local_job(job, wait_ms if wait_ms is not None else 600_000)


def _refusal_answer(job: Job) -> Optional[Dict[str, Any]]:
    """The answer about a job whose command load-lock refused to start, None for any other."""
    if job.running or not job.refusal or job.stopped:
        return None
    return {
        **job.snapshot(),
        "state": "failed",
        "ok": False,
        "error": job.refusal,
        "permit_released": job.permit_released,
        "next_action": (
            "The command does not run and the permit is gone. Acquire again."
            if job.permit_released
            else f"The command does not run, but the permit is not released: {job.permit_held}. "
            "'error' says what to do."
        ),
    }


def wait_local_job(job: Job, timeout_ms: int) -> Dict[str, Any]:
    """Bounded sleep over a local job; mirrors waitForLocalJob semantics."""
    deadline = time.monotonic() + max(timeout_ms, 0) / 1000.0
    if job.done.wait(max(timeout_ms, 0) / 1000.0):
        job.settle_permit(deadline - time.monotonic())
        refused = _refusal_answer(job)
        if refused:
            return refused
        duration_ms = int((job.exited_at - job.started_at) * 1000) if job.exited_at else None
        return {
            "state": "stopped_by_request" if job.stop_requested else "finished",
            "cause": "stopped" if job.stop_requested else "job_ended",
            "ok": True,
            "job_id": job.id,
            "command": job.command,
            "exit_code": job.exit_code,
            "output_tail": job.tail(),
            **({"warning": job.warning} if job.warning else {}),
            "duration_ms": duration_ms,
            "permit_released": job.permit_released,
            "next_action": (
                f"The permit is not released: {job.permit_held}."
                if not job.permit_released
                else "The job was stopped via load_lock_job_stop and the permit has been released."
                if job.stop_requested
                else "The work is done and the permit has been released."
                if job.exit_code == 0
                else f"The job exited with code {job.exit_code}; the permit has been released."
            ),
        }
    return {
        "state": "still_running",
        "ok": True,
        "job_id": job.id,
        "command": job.command,
        "exit_code": None,
        "waited_ms": timeout_ms,
        **({"warning": job.warning} if job.warning else {}),
        "permit_released": False,
        "next_action": "Checkpoint: the job is still running. Call load_lock_wait_for_completion again to keep sleeping.",
    }


def h_job_status(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    job_id = _as_str(args.get("job_id"))
    job = JOBS.get(job_id) if job_id else None
    if job is None:
        return {
            "ok": False,
            "error": "unknown job_id (jobs live in this Hermes agent process; it restarted if missing)",
        }
    if job.refusal:
        job.refresh_permit()
    return _refusal_answer(job) or {**job.snapshot(), "ok": True}


def h_job_stop(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    job_id = _as_str(args.get("job_id"))
    job = JOBS.get(job_id) if job_id else None
    if job is None:
        return {"ok": False, "error": "unknown job_id"}
    stopping, unknown = JOBS.stop(job)
    if not stopping and not unknown:
        job.refresh_permit()
    envelope = _refusal_answer(job) or {**job.snapshot(), "ok": True}
    envelope["stopping"] = stopping
    if unknown:
        envelope["permit_released"] = False
        envelope["note"] = f"load-lock run has exited, but it is not known yet whether processes of the job are left: {unknown}."
    elif not stopping:
        envelope["permit_released"] = job.permit_released
        envelope["note"] = "The job had already exited." + (f" Its permit is not released: {job.permit_held}." if job.permit_held else "")
    return envelope


def h_wait_for_completion(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    if not _as_str(args.get("job_id")) and not _as_str(args.get("request_id")):
        return {
            "state": "job_unknown",
            "ok": False,
            "next_action": "Pass job_id (a load_lock_run_with_permit job) or request_id (a daemon-tracked permit).",
        }
    envelope = _wait_for_completion(args, kwargs)
    offers = _list_held(agent_id(kwargs), _caller(args, kwargs), timeout_s=5.0).get("offers")
    if offers:
        envelope["offers"] = offers
    return envelope


def _wait_for_completion(args: Dict[str, Any], kwargs: Dict[str, Any]) -> Dict[str, Any]:
    job_id = _as_str(args.get("job_id"))
    request_id = _as_str(args.get("request_id"))
    timeout_ms = _as_int(args.get("timeout_ms"))
    timeout_ms = 600_000 if timeout_ms is None else timeout_ms
    if job_id:
        job = JOBS.get(job_id)
        if job is not None:
            HEARTBEAT.touch(agent_id(kwargs))
            return wait_local_job(job, timeout_ms)
        # Unknown locally: fall through to daemon-tracked lookup so a job
        # from a previous agent process can still be waited on by id.
        request_id = request_id or job_id
    envelope = _envelope(
        ["wait", flag("job", request_id), "--timeout", str(timeout_ms)],
        kwargs,
        timeout_ms / 1000.0 + 60.0,
    )
    return _wait_answer(envelope)


def h_agent_guide(args: Dict[str, Any], **kwargs) -> Dict[str, Any]:
    HEARTBEAT.touch(agent_id(kwargs))
    try:
        code, stdout, _stderr = runtime.run_cli(
            ["agent-guide"], json_output=False, timeout_s=30.0
        )
    except RuntimeNotFound as exc:
        return {"ok": False, "error": str(exc)}
    if code == 0 and stdout.strip():
        return {"ok": True, "guide": stdout}
    # Fallback: the CLI copy's docs may be missing (npx layout); the brief
    # still teaches the core flow.
    return {"ok": True, "guide": policy.POLICY_BRIEF}


# ---------------------------------------------------------------------------
# hooks
# ---------------------------------------------------------------------------

_INJECT_STATE: Dict[str, Dict[str, Any]] = {}
_INJECT_LOCK = threading.Lock()

_HERMES_NOTE = (
    "\n\nHermes wiring: the load-lock tools are registered with the "
    "load_lock_ prefix (load_lock_acquire, load_lock_wait_for_turn, "
    "load_lock_run_with_permit, load_lock_wait_for_completion, ...). The "
    "detailed playbook is available via the load_lock_agent_guide tool or "
    "the plugin skill (skill_view('load-lock:agent-guide'))."
)


# The rule of src/shared/pool-names.ts.
_POOL_NAME = re.compile(r"[A-Za-z0-9._-]{1,64}")


# The text of src/shared/client.ts.
_NO_DAEMON = "No load-lock daemon is running. The next load-lock tool call or `load-lock service start` starts one."


def _machine_line() -> str:
    """Best-effort one-line status for the injected brief. Starts no daemon."""
    try:
        code, stdout, stderr = runtime.run_cli(["status"], timeout_s=15.0, env=runtime.NO_SPAWN)
        if code != 0 and "auto-spawn is disabled" in stderr:
            if not runtime.client_only():
                return _NO_DAEMON
            return f"{stderr.strip().splitlines()[-1]}\nEach load-lock tool call tries again."
        if code != 0 or not stdout.strip():
            return ""
        data = runtime.snake_keys(json.loads(stdout))
        parts = []
        for pool in data.get("pools") or []:
            name = str(pool.get("pool") or "")
            shown = f'pool "{name}"' if _POOL_NAME.fullmatch(name) else "another pool"
            holders = len(pool.get("holders") or [])
            queue = pool.get("queue") or []
            line = (
                f'{shown}: {_pool_use(pool)}'
                f'{f", {len(queue)} queued" if queue else ""}'
                f'{f", {holders} holder" if holders else ""}{"s" if holders > 1 else ""}'
            )
            parts.append(line)
        return ("load-lock now: " + "; ".join(parts) + ".") if parts else ""
    except Exception:
        return ""


def _pool_use(pool: Dict[str, Any]) -> str:
    if pool.get("mode") == "auto" and pool.get("unmeasured") is None and pool.get("capacity"):
        return "auto mode"
    return f'{pool.get("used")}/{pool.get("capacity")} in use'


def _heavy_commands() -> str:
    """What the repository of the session declares as heavy, in the words of the CLI; "" when it has none to give."""
    try:
        if runtime.terminal_backend() != "local":  # the commands run in another file system
            return ""
        from agent.runtime_cwd import resolve_agent_cwd

        code, stdout, _stderr = runtime.run_cli(
            ["hook", "hermes", "heavy-commands"], json_output=False, timeout_s=15.0,
            stdin=json.dumps({"cwd": str(resolve_agent_cwd())}),
        )
        return stdout.strip() if code == 0 else ""
    except Exception:
        return ""


def pre_llm_call(**kwargs):
    """Inject the policy brief on the first turn and after compaction.

    Compaction is detected two ways: the post_compaction hook (0.23+)
    clears the session's inject state, and — as a fallback for builds
    without that hook — a conversation_history that shrank since the
    last observed turn.
    """
    try:
        settings = runtime.get_settings()
        if not settings.get("inject_policy", True):
            return None
        session_id = str(kwargs.get("session_id") or "")
        history = kwargs.get("conversation_history")
        length = len(history) if isinstance(history, list) else 0
        with _INJECT_LOCK:
            state = _INJECT_STATE.get(session_id)
            inject = (
                kwargs.get("is_first_turn")
                or state is None
                or length < state.get("len", 0)
            )
            _INJECT_STATE[session_id] = {"len": length}
            if len(_INJECT_STATE) > 1024:
                _INJECT_STATE.clear()
                _INJECT_STATE[session_id] = {"len": length}
        if not inject:
            return None
        text = policy.policy_brief() + _HERMES_NOTE
        for part in (_heavy_commands(), _machine_line()):
            if part:
                text += "\n\n" + part
        return {"context": text}
    except Exception:
        return None  # a broken hook must never disturb the session


def post_compaction(**kwargs):
    """Re-arm policy injection after Hermes compacts the conversation.

    Hermes 0.23+ calls this hook after compaction; clearing the session's
    inject state makes the next pre_llm_call re-inject the brief (the
    length-shrink heuristic in pre_llm_call covers older Hermes builds).
    A compaction may move the conversation to a new session, which keeps
    the load-lock identity of the old one (see agent_id).
    """
    try:
        old_session, new_session = kwargs.get("old_session_id"), kwargs.get("session_id")
        if old_session and new_session:
            first = agent_id({"session_id": old_session})
            new = "hermes:" + str(new_session).strip()
            if new != first:
                _FIRST_ID[new] = first
        session_id = str(
            kwargs.get("session_id") or kwargs.get("old_session_id") or ""
        )
        if session_id:
            with _INJECT_LOCK:
                _INJECT_STATE.pop(session_id, None)
    except Exception:
        pass
    return None


# Longest that a command waits for its check: Hermes blocks a tool whose hook takes 30 s.
_CHECK_S = 3.0
_REMINDERS: "OrderedDict[Tuple[str, str], str]" = OrderedDict()  # (session, tool call) -> what to add to its result
_MAX_REMINDERS = 100
# What the terminal of Hermes answers for a command that it did not run.
_NOT_RUN = ("blocked", "pending_approval", "disabled", "error", "degraded")


class _CheckRuntime:
    """Whether the check has a load-lock to ask: never npx, which may use the network before each command."""

    RETRY_S = 300.0

    def __init__(self) -> None:
        self._missing_until = 0.0

    def usable(self) -> bool:
        """A load-lock that was not found is not looked for again at each command, as that may take seconds."""
        if time.monotonic() < self._missing_until:
            return False
        try:
            prefix, _source = runtime.resolve_runtime()
        except RuntimeNotFound:
            self._missing_until = time.monotonic() + self.RETRY_S
            return False
        return not any(Path(word).stem == "npx" for word in prefix)


_RUNTIME = _CheckRuntime()


def _runs_here(task_id: str) -> bool:
    """Whether the terminal of this call is the one of this machine."""
    if runtime.terminal_backend() != "local":
        return False
    try:
        from tools.terminal_tool import bound_env_type, resolve_task_overrides
    except Exception:  # a Hermes whose tasks have no terminal of their own
        return True
    return (bound_env_type(resolve_task_overrides(task_id)) or "local") == "local"


def _terminal_cwd(workdir: Any, task_id: str) -> str:
    """Where the terminal runs a command: its own directory, else where the last ``cd`` of the session led."""
    try:
        from tools.terminal_tool import tool_session_cwd

        base = tool_session_cwd(task_id)
    except Exception:
        base = None
    if not base:
        from agent.runtime_cwd import resolve_agent_cwd

        base = str(resolve_agent_cwd())
    return os.path.join(base, os.path.expanduser(workdir)) if isinstance(workdir, str) and workdir else base


def _check_terminal(args: Dict[str, Any], task_id: str, kwargs: Dict[str, Any]) -> Optional[Dict[str, str]]:
    """Block a heavy command that has no permit, as the CLI judges it.

    Never raises: Hermes would block the command. Whatever cannot be told lets it start.
    """
    try:
        command = args.get("command")
        if not isinstance(command, str) or not _runs_here(task_id) or not _RUNTIME.usable():
            return None
        session = agent_id({**kwargs, "task_id": task_id})
        call = str(kwargs.get("tool_call_id") or "")
        code, stdout, _stderr = runtime.run_cli(
            ["hook", "hermes", "check-command"], json_output=False, timeout_s=_CHECK_S, env=runtime.NO_SPAWN,
            stdin=json.dumps({
                "tool_name": "terminal", "tool_input": {"command": command}, "cwd": _terminal_cwd(args.get("workdir"), task_id),
                "agents": [session, *REQUESTS_AS.owners(session)],
            }),
        )
        if code != 0 or not stdout.strip():
            return None
        answer = json.loads(stdout)["hookSpecificOutput"]
        if answer.get("permissionDecision") == "deny":
            return {"action": "block", "message": _hermes_names(answer["permissionDecisionReason"])}
        if call and answer.get("additionalContext"):
            _REMINDERS[session, call] = _hermes_names(answer["additionalContext"])
            if len(_REMINDERS) > _MAX_REMINDERS:
                _REMINDERS.popitem(last=False)
    except Exception:
        pass
    return None


def transform_tool_result(tool_name: str = "", result: Any = None, tool_call_id: str = "", **kwargs):
    """Add the reminder of a heavy command that started without a permit to its result."""
    text = _REMINDERS.pop((agent_id(kwargs), tool_call_id), None) if tool_name == "terminal" else None
    if text is None or not isinstance(result, str):
        return None
    try:
        answer = json.loads(result)
        if answer.get("status") in _NOT_RUN:
            return None
        return json.dumps({**answer, "load_lock": text}, ensure_ascii=False)
    except (AttributeError, ValueError):
        return f"{result}\n\n{text}"


def pre_tool_call(tool_name: str = "", args: Optional[Dict[str, Any]] = None, task_id: str = "", **kwargs):
    """Check the commands of the terminal, and give load_lock_run_with_permit the terminal tool's dangerous-command gate.

    A heavy command of the terminal that has no permit is blocked: see _check_terminal.

    run_with_permit spawns a model-chosen shell command, so a command
    Hermes's own detector flags as dangerous is escalated to the
    human-approval gate through the public ``approve`` directive (same
    allowlist, prompts, cron mode and fail-closed rules as ``terminal``).
    Ordinary heavy work (``npm test``) is not flagged and never prompts.
    If the detector cannot be loaded, every command is escalated instead.
    """
    if tool_name == "terminal":
        return _check_terminal(args or {}, task_id, kwargs)
    if tool_name != "load_lock_run_with_permit":
        return None
    command = _as_str((args or {}).get("command"))
    if not command:
        return None
    try:
        from tools.approval_detection import detect_dangerous_command

        dangerous, pattern_key, description = detect_dangerous_command(command)
    except Exception:
        return {
            "action": "approve",
            "message": f"load-lock run_with_permit wants to run: {command[:200]}",
            "rule_key": "load-lock:run_with_permit",
        }
    if not dangerous:
        return None
    return {
        "action": "approve",
        "message": f"load-lock run_with_permit: {description}",
        "rule_key": f"load-lock:{pattern_key}",
    }


def on_session_finalize(**kwargs):
    """Best-effort cleanup: cancel this session's queued/offered/paused
    requests so a finished conversation does not hold queue slots, those it
    made under another agent id included unless another session relies on them. Held
    permits are left to their normal lifecycle (tracked jobs release on
    exit; the lease of untracked permits is no longer renewed). Starts no
    daemon: without one, the requests stay in the journal."""
    try:
        if not kwargs.get("session_id"):  # Hermes had no active session
            return None
        agent = agent_id(kwargs)
        HEARTBEAT.end_session(agent)
        made = REQUESTS_AS.end_session(agent)
        if made and not _takes_ended_session():
            made = {}
        waiting, offered = [], []
        for owner in (agent, *made):
            probe = runtime.call_cli(["pending", flag("agent", owner)], timeout_s=20.0, env=runtime.NO_SPAWN)
            for key, found in (("queue", waiting), ("paused", waiting), ("offers", offered)):
                entries = probe.get(key)
                for entry in entries if isinstance(entries, list) else []:
                    request_id = entry.get("request_id") if isinstance(entry, dict) else None
                    if request_id and (owner == agent or request_id in made[owner]):
                        found.append((owner, request_id))
        cancelled = []
        # Offers last: the capacity one frees goes to the head of the queue, which must not be of this session.
        for owner, request_id in waiting + offered:
            if owner != agent:
                if not _end_request(request_id, owner, agent):
                    continue
            else:
                runtime.call_cli(["cancel", flag("id", request_id), flag("agent", agent)], timeout_s=20.0, env=runtime.NO_SPAWN)
            cancelled.append(request_id)
        with _INJECT_LOCK:
            _INJECT_STATE.pop(str(kwargs["session_id"]), None)
        return {"cancelled": cancelled} if cancelled else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# slash command
# ---------------------------------------------------------------------------

SLASH_SUBCOMMANDS = {
    "status": ["status"],
    "pending": ["pending"],
    "queue": ["status"],
    "machine": ["inspect"],
    "inspect": ["inspect"],
    "config": ["config"],
    "guide": ["agent-guide"],
}


def _bound_session_id() -> str:
    """The session Hermes runs this command for; "" when it does not say."""
    try:
        from gateway.session_context import get_session_env

        return get_session_env("HERMES_SESSION_ID") or ""
    except Exception:
        return ""


def slash_load_lock(raw_args: str, session_id: str = ""):
    """``/load-lock`` and one of SLASH_SUBCOMMANDS, ``status`` by default.

    Recent Hermes builds pass session_id to a handler that names it; for the
    others it is read from the context the command runs in.
    """
    sub = (raw_args or "").strip().lower() or "status"
    cli = SLASH_SUBCOMMANDS.get(sub)
    if cli is None:
        return json.dumps(
            {
                "ok": False,
                "error": f"unknown subcommand '{sub}'",
                "available": sorted(SLASH_SUBCOMMANDS),
            }
        )
    if cli[0] == "agent-guide":
        try:
            code, stdout, _ = runtime.run_cli(cli, json_output=False, timeout_s=30.0)
        except RuntimeNotFound as exc:
            return json.dumps({"ok": False, "error": str(exc)})
        return stdout if code == 0 and stdout.strip() else policy.POLICY_BRIEF
    if cli[0] == "pending":
        session_id = session_id or _bound_session_id()
        if not session_id:
            return json.dumps({
                "ok": False,
                "error": "Hermes does not say which session this is; /load-lock status lists the requests of all",
            })
        cli = cli + ["--agent", agent_id({"session_id": session_id})]
    return json.dumps(runtime.call_cli(cli, timeout_s=30.0), indent=2)


# ---------------------------------------------------------------------------
# registration
# ---------------------------------------------------------------------------

HANDLERS: Dict[str, Tuple[Callable[..., Dict[str, Any]], str]] = {
    "load_lock_acquire": (h_acquire, "🔐"),
    "load_lock_claim": (h_claim, "🎫"),
    "load_lock_release": (h_release, "🔓"),
    "load_lock_cancel": (h_cancel, "✖️"),
    "load_lock_decline": (h_decline, "🙅"),
    "load_lock_rejoin": (h_rejoin, "↩️"),
    "load_lock_wait_for_turn": (h_wait_for_turn, "😴"),
    "load_lock_pending": (h_pending, "📋"),
    "load_lock_status": (h_status, "📊"),
    "load_lock_inspect_machine": (h_inspect_machine, "🖥️"),
    "load_lock_get_config": (h_get_config, "⚙️"),
    "load_lock_configure": (h_configure, "🛠️"),
    "load_lock_attach_pid": (h_attach_pid, "🧷"),
    "load_lock_mark_started": (h_mark_started, "🚦"),
    "load_lock_run_with_permit": (h_run_with_permit, "🏗️"),
    "load_lock_job_status": (h_job_status, "📡"),
    "load_lock_job_stop": (h_job_stop, "🛑"),
    "load_lock_wait_for_completion": (h_wait_for_completion, "⏳"),
    "load_lock_agent_guide": (h_agent_guide, "📖"),
}
