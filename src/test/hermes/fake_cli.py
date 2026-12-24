"""A load-lock CLI for the tests of the Hermes plugin.

It notes its arguments in $LOAD_LOCK_FAKE_DIR/calls and answers what
$LOAD_LOCK_FAKE_DIR/answers.json holds for the command: {"exit", "stdout",
"stderr"}. `run` really runs its command, in a process group that `status` and
`pending` then show as the holder of the permit for as long as it lives.
"""

import json
import os
import signal
import subprocess
import sys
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
    child = subprocess.Popen(["/bin/sh", "-c", ARGS[-1]], start_new_session=True)
    signal.signal(signal.SIGTERM, lambda *_: os.killpg(child.pid, signal.SIGTERM))
    (DIR / "pgid").write_text(str(child.pid))
    code = child.wait()
    sys.exit(code if code >= 0 else 128 - code)


def held():
    pgid = group()
    entry = {"requestId": "req_fake", "agentId": "hermes:s1", "phase": "running_tracked", "permitToken": PERMIT, "pgid": pgid}
    return [entry] if pgid else []


with (DIR / "calls").open("a") as calls:
    calls.write(json.dumps(ARGS) + "\n")
answers = json.loads((DIR / "answers.json").read_text())
if ARGS[0] in answers:
    answer = answers[ARGS[0]]
    if "stdout" in answer:
        print(json.dumps(answer["stdout"]))
    if "stderr" in answer:
        print(answer["stderr"], file=sys.stderr)
    sys.exit(answer.get("exit", 0))
elif ARGS[0] == "run":
    run()
elif ARGS[0] == "help":
    print("the permit of LOAD_LOCK_PERMIT")
elif ARGS[0] == "status":
    print(json.dumps({"pools": [{"pool": "heavy", "holders": held()}]}))
elif ARGS[0] == "pending":
    print(json.dumps({"offers": [], "queue": [], "paused": [], "held": held()}))
