"""A load-lock CLI for the tests of the Hermes plugin.

It notes its arguments in $LOAD_LOCK_FAKE_DIR/calls, $LOAD_LOCK_SESSION in its session, and answers what
$LOAD_LOCK_FAKE_DIR/answers.json holds for the command: {"sleep", "exit",
"stdout", "stderr", "status"}, the last one for the --status-file. `run` really runs its command unless its answer has an
"exit", in a process group that `status` and `pending` then show as the holder
of the permit for as long as it lives.
"""

import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

DIR = Path(os.environ["LOAD_LOCK_FAKE_DIR"])
ARGS = sys.argv[1:]
PERMIT = "prm_fake"


def group():
    try:
        pgid = int((DIR / "pgid").read_text())
        os.killpg(pgid, 0)
        return pgid
    except (OSError, ValueError):
        return None


def run():
    pids = []
    stopped = []

    def stop(*_):
        stopped.append(True)
        for pid in pids:
            os.killpg(pid, signal.SIGTERM)

    signal.signal(signal.SIGTERM, stop)
    child = subprocess.Popen(["/bin/sh", "-c", ARGS[-1]], start_new_session=True)
    pids.append(child.pid)
    if stopped:
        stop()
    (DIR / "started_at").write_text(str(int(time.time() * 1000)))
    (DIR / "pgid").write_text(str(child.pid))
    if "--status-file" in ARGS:
        Path(ARGS[ARGS.index("--status-file") + 1]).write_text(json.dumps({"started": True}))
    code = child.wait()
    sys.exit(code if code >= 0 else 128 - code)


def held():
    pgid = group()
    if pgid is None:
        return []
    return [{
        "requestId": "req_fake", "agentId": "hermes:s1", "phase": "running_tracked", "permitToken": PERMIT,
        "pgid": pgid, "startedAt": int((DIR / "started_at").read_text()),
    }]


with (DIR / "calls").open("a") as calls:
    calls.write(json.dumps(ARGS) + "\n")
if "LOAD_LOCK_SESSION" in os.environ:
    (DIR / "session").write_text(json.dumps(os.environ["LOAD_LOCK_SESSION"]))
answers = json.loads((DIR / "answers.json").read_text())
if ARGS[0] in answers:
    answer = answers[ARGS[0]]
    time.sleep(answer.get("sleep", 0))
    if ARGS[0] == "run" and "exit" not in answer:
        run()
    if "stdout" in answer:
        sys.stdout.buffer.write(json.dumps(answer["stdout"], ensure_ascii=False).encode() + b"\n")
    if "status" in answer:
        Path(ARGS[ARGS.index("--status-file") + 1]).write_text(json.dumps(answer["status"]))
    if "stderr" in answer:
        sys.stderr.buffer.write(answer["stderr"].encode() + b"\n")
    sys.exit(answer.get("exit", 0))
elif ARGS[0] == "run":
    run()
elif ARGS[0] == "help":
    print("the permit of LOAD_LOCK_PERMIT")
elif ARGS[0] == "status":
    print(json.dumps({"pools": [{"pool": "heavy", "holders": held()}]}))
elif ARGS[0] == "pending":
    print(json.dumps({"offers": [], "queue": [], "paused": [], "held": held()}))
