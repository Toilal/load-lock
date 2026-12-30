"""OpenAI-style JSON schemas for the load-lock Hermes tools.

Ported from the shared tool table (src/tools/table.ts) so every adapter presents the
same surface; parameter names, semantics and result conventions match the
load-lock playbook. Descriptions mention the envelope: results are JSON
strings with ``ok``/``exit_code`` plus the command's fields (exit_code 68 =
not granted / still running — JSON still returned; 69 = offer/wait resolution).
"""

from __future__ import annotations

from typing import Any, Dict

ACQUIRE_DESC = """Acquire a machine-wide permit before starting resource-intensive local work (full builds, test suites, big compiles/containers).
Pass a short reason, the command you will run and a stable op_key identifying the pending operation (duplicate acquires for the same op_key and pool return the existing request — do not invent a new key while one is live, unless acquire refuses the command you now give because it does not fit in the turn of the other one). Set wait_ms (default 0, capped at the machine's maxWaitMs) to block briefly for capacity instead of returning queued immediately; keep doing light work while queued. You will receive an offer to claim when capacity frees. Never start heavy work while merely queued.
exit_code 68 means not granted: read state. On "denied" (subscribe_if_busy: false, and no capacity or others waiting for it) you are not queued and no offer will come. On "queued" keep working on light tasks; offers arrive in the "pending" section of the results that act on a request or a permit, and in load_lock_pending: call it between light tasks and claim promptly, they expire.
exit_code 69 with state "granted" means that the work of this op_key is already running: do not start it again, follow next_action."""

CLAIM_DESC = """Claim an offered permit within its claim window (offers expire, default 30s, then capacity passes to the next waiter and your request pauses until you rejoin). Only a successful claim authorizes heavy work. After claiming you MUST begin execution within the start deadline (default 120s) — via load_lock_run_with_permit (best: full process tracking incl. background jobs), load_lock_attach_pid, or load_lock_mark_started — or the permit is reclaimed automatically."""

RELEASE_DESC = """Release a held permit immediately after the heavy work finishes — success, failure, or termination (idempotent: releasing twice is fine). A permit survives the tool call and session that acquired it; automatic cleanup releases it when a tracked job exits or, for untracked permits, when their heartbeats stop (the plugin sends them until your session ends, for 4 hours at most after your last load-lock call) — but do not rely on that: release as soon as the work is done. When the permit had been taken back before (start deadline, lease, force-release), the note says so."""

CANCEL_DESC = "Cancel a queued/offered/paused request you no longer need. Held permits must be released instead."

DECLINE_DESC = "Explicitly decline an offered permit (e.g. you are mid light-work and will rejoin later). Capacity passes to the next waiter immediately."

REJOIN_DESC = "Rejoin the FIFO queue after your offer expired or you declined. Paused requests never auto-recycle — rejoining is your explicit choice."

WAIT_FOR_TURN_DESC = """Bounded blocking sleep for one of your queued/offered/paused requests: "sleep until it is my turn". Returns a STRUCTURED result on every path — never an error for a normal resolution:
- granted: you hold the permit (permit_token included; auto_claimed: true when this call claimed the offer on your behalf) — follow next_action: start the heavy work now, but never start again work that already runs;
- still_queued: timed out; you are still queued — queue_position, queue_length and holders (who is ahead of you) included; call again to keep sleeping;
- paused: the offer expired or was declined meanwhile; next_action has rejoin instructions;
- cancelled: the request was cancelled meanwhile;
- reclaimed: the permit was claimed elsewhere, then reclaimed meanwhile; acquire again;
- not_found: the request ended; acquire again — or it belongs to another agent_id, which next_action names.
Input: request_id (default: your oldest offered, then front-most queued, then oldest paused request), timeout_ms (default 600000, clamped to the machine's maxTurnWaitMs config — load_lock_get_config shows the cap). timeout_ms 0 = check-only. The wait holds NO permit and NO capacity (it is light work); a daemon restart mid-wait is handled transparently: the request survives it under the same request_id; offer tokens do not.
exit_code 69 with state "granted" means that the work of this request is already running: do not start it again, follow next_action."""

PENDING_DESC = "List your outstanding offers (claim these NOW — they expire), queue positions, paused and held requests."

STATUS_DESC = "Machine-wide pool snapshot: capacity, holders, outstanding offers, FIFO queue, paused requests. Check this to see who is building; load_lock_inspect_machine shows the load of the machine."

INSPECT_DESC = "Honest machine resources: effective CPU cores and memory INCLUDING cgroup/container limits, plus current pressure and a suggested capacity for the heavy pool, a rule of thumb that nothing applies by itself. Do not assume N logical cores = N parallel heavy jobs — quota-limited containers report fewer effective cores."

GET_CONFIG_DESC = "Current config: pools/capacity, offer timeout, heavy-work guidance, and change history with rationale."

CONFIGURE_DESC = """Compare-and-swap config update so concurrent agents never silently overwrite each other. Read load_lock_get_config, pass its version as expected_version, describe changes and a reason. Capacity decreases let current holders finish; increases admit queued requests immediately. This adapter applies at most one pool per call (adjust additional pools in separate calls, re-reading the version each time)."""

ATTACH_PID_DESC = "Associate a process you already started (e.g. a harness background task's shell) with your claimed permit. Atomic: fails if the permit was reclaimed. The permit is then released automatically once every process of its process group has exited, background children included. The result's `tracks` says what is watched: `pid` when only that process is, because its group also holds the harness or the shell that started it (no job control), no group is found, or on Windows; the permit is then released when it exits, even if its children still run. A reused pid is told apart by its start time on Linux and macOS. Prefer load_lock_run_with_permit for full lifecycle ownership."

MARK_STARTED_DESC = "Tell load-lock that the heavy work starts when you cannot associate a process (no run_with_permit, no attach_pid). Call it right before a command that blocks you: called after it, the start deadline may have passed. The permit then runs on a heartbeat lease: this plugin heartbeats automatically until your session ends, for 4 hours at most after your last load-lock call; after that, or if your agent dies, the lease reclaims the permit. WEAKER GUARANTEE: if your process survives your dead session, another heavy job may overlap it. Prefer run_with_permit whenever possible."

RUN_WITH_PERMIT_DESC = """Run the heavy command you hold a permit for, with full lifecycle ownership: returns a job_id immediately (background execution — do NOT release the permit merely because this returned), and auto-releases the permit when the job exits (success, failure, or kill), or, when the command leaves background processes, once they end too. The job runs in its own process group and survives this tool call and your session: if this agent process dies, the job goes on and the daemon still watches it. Its output goes to a file: a script writes to stderr with >&2, since > /dev/stderr or > /dev/stdout empties that file first.
Runs on this host with an allowlisted environment (no provider API keys), and only when Hermes's terminal backend is local: under docker/ssh/modal/... it refuses, and you run the command with the terminal tool between load_lock_mark_started and load_lock_release instead.
Set wait to true to sleep through execution in this one call (bounded by wait_timeout_ms; returns still_running on timeout — re-call), otherwise sleep via load_lock_wait_for_completion(job_id) and quick-check via load_lock_job_status."""

JOB_STATUS_DESC = "Quick check of a job started with load_lock_run_with_permit (to wait for its end, use load_lock_wait_for_completion): running/exited, exit code, recent output. The permit auto-releases when the job and its background processes have ended."

JOB_STOP_DESC = "Terminate a job started with load_lock_run_with_permit (SIGTERM to its process group, SIGKILL after 5 s to what is left of it), or the background processes a finished one left. The permit auto-releases once it exits: load_lock_wait_for_completion(job_id) then says permit_released, and stopped_by_request, or finished when the command had already ended by itself."

WAIT_FOR_COMPLETION_DESC = """Bounded blocking sleep for the EXECUTION phase — "sleep honestly until my heavy job finishes", replacing sleep-and-poll cycles. Two mechanisms, selected by identifier:
- job_id of a load_lock_run_with_permit job: resolves on the job's exact exit event — prompt wake, exact exit code + output tail;
- request_id of any daemon-tracked permit (attach_pid etc.): the daemon holds the wait and wakes it when its liveness sweep observes the process gone (worst-case promptness: one sweep interval, default 5s, or two when what ran the job was killed; the permit is released BEFORE you are woken).
Returns a STRUCTURED result on every path — never an error for a normal resolution:
- finished: exit_code, output_tail, duration_ms, permit_released — the work is done, the permit is (being) freed;
- still_running: timed out mid-execution — a checkpoint; call again (long jobs = a handful of long sleeps, not a poll loop);
- job_unknown: no such job/request, or the permit was reclaimed/expired meanwhile;
- stopped_by_request: the job was stopped by load_lock_job_stop (cause "stopped"), or its permit was force-released by an admin (cause "admin").
cause says how the job or its permit ended: job_ended, released, stopped, admin, start_deadline or lease_expired. With job_unknown, daemon_stopping means that the daemon stopped during the wait and the job is untouched: call again.
Input: job_id OR request_id (one of them), timeout_ms (default 600000; 0 = check-only). The wait itself holds NO permit and NO capacity. A daemon restart mid-wait is handled transparently; worst case it resolves with job_unknown + re-check instructions."""

AGENT_GUIDE_DESC = "The detailed load-lock playbook (same text as `load-lock agent-guide`): heavy-vs-light heuristics, offer claiming, background jobs, configuration and recovery. Read it when the short policy is not enough. No daemon call."


def _str_param(description: str) -> Dict[str, Any]:
    return {"type": "string", "description": description}


def _int_param(description: str) -> Dict[str, Any]:
    return {"type": "integer", "description": description}


def _bool_param(description: str) -> Dict[str, Any]:
    return {"type": "boolean", "description": description}


SCHEMAS: Dict[str, Dict[str, Any]] = {
    "load_lock_acquire": {
        "name": "load_lock_acquire",
        "description": ACQUIRE_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "reason": _str_param("Why you need the machine (shown to other agents, e.g. 'cargo test --all in worktree feat-x')"),
                "op_key": _str_param("Stable key for the pending operation (idempotency; e.g. 'wt-feat-x/cargo-test')"),
                "command": _str_param("The exact command you will run, to recognise the job whatever its op_key; it is neither run nor shown to other agents, and not kept: only a masked name and hashes are. Start it with cd <dir> && when it runs elsewhere than in the directory of your session"),
                "agent_id": _str_param("Override agent identity (rarely needed); give the same one to load_lock_claim, load_lock_cancel, load_lock_rejoin, load_lock_pending and load_lock_wait_for_turn"),
                "label_prefix": _str_param("Prefix prepended to your holder label so sandboxed clients are identifiable"),
                "wait_ms": _int_param("Bounded blocking wait for capacity, clamped by config (default 0)"),
                "subscribe_if_busy": _bool_param("false = fail fast instead of queueing (default true)"),
                "pool": _str_param("Resource pool (default: the pool setting of the plugin, 'heavy' unless the user changed it)"),
                "weight": {**_int_param("Share of the pool's capacity the work takes: 1 (default) for an ordinary build, 2 for about twice as much, such as a full test suite. Refused above the capacity; a request that exists keeps its own"), "minimum": 1},
            },
            "required": ["reason", "op_key"],
        },
    },
    "load_lock_claim": {
        "name": "load_lock_claim",
        "description": CLAIM_DESC,
        "parameters": {
            "type": "object",
            "properties": {"offer_token": _str_param("Token from your offer"), "agent_id": _str_param("The agent_id given to acquire, if any")},
            "required": ["offer_token"],
        },
    },
    "load_lock_release": {
        "name": "load_lock_release",
        "description": RELEASE_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "permit_token": _str_param("Token from acquire/claim"),
                "outcome": _str_param("How the work ended: 'success' or 'failure', shown in the event log"),
                "reason": _str_param("More about how it ended, shown in the event log (e.g. 'tests passed')"),
            },
            "required": ["permit_token"],
        },
    },
    "load_lock_cancel": {
        "name": "load_lock_cancel",
        "description": CANCEL_DESC,
        "parameters": {
            "type": "object",
            "properties": {"request_id": _str_param("Request to cancel"), "agent_id": _str_param("The agent_id given to acquire, if any")},
            "required": ["request_id"],
        },
    },
    "load_lock_decline": {
        "name": "load_lock_decline",
        "description": DECLINE_DESC,
        "parameters": {
            "type": "object",
            "properties": {"offer_token": _str_param("Token from the offer you are declining")},
            "required": ["offer_token"],
        },
    },
    "load_lock_rejoin": {
        "name": "load_lock_rejoin",
        "description": REJOIN_DESC,
        "parameters": {
            "type": "object",
            "properties": {"request_id": _str_param("Paused request to requeue"), "agent_id": _str_param("The agent_id given to acquire, if any")},
            "required": ["request_id"],
        },
    },
    "load_lock_wait_for_turn": {
        "name": "load_lock_wait_for_turn",
        "description": WAIT_FOR_TURN_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "request_id": _str_param("Request to watch (default: your oldest offered/front-most queued/oldest paused request)"),
                "timeout_ms": _int_param("Bounded sleep (ms); default 600000, clamped to the machine's maxTurnWaitMs cap. 0 = check-only."),
                "agent_id": _str_param("Override agent identity (rarely needed)"),
            },
            "required": [],
        },
    },
    "load_lock_pending": {
        "name": "load_lock_pending",
        "description": PENDING_DESC,
        "parameters": {
            "type": "object",
            "properties": {"agent_id": _str_param("Override agent identity (rarely needed)")},
            "required": [],
        },
    },
    "load_lock_status": {
        "name": "load_lock_status",
        "description": STATUS_DESC,
        "parameters": {
            "type": "object",
            "properties": {"pool": _str_param("Limit the snapshot to one pool (default: all)")},
            "required": [],
        },
    },
    "load_lock_inspect_machine": {
        "name": "load_lock_inspect_machine",
        "description": INSPECT_DESC,
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    "load_lock_get_config": {
        "name": "load_lock_get_config",
        "description": GET_CONFIG_DESC,
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
    "load_lock_configure": {
        "name": "load_lock_configure",
        "description": CONFIGURE_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "expected_version": _int_param("Version from load_lock_get_config (compare-and-swap)"),
                "changes": {
                    "type": "object",
                    "description": "What to change; omitted keys stay unchanged",
                    "properties": {
                        "pools": {
                            "type": "object",
                            "description": "At most one entry: {\"<pool>\": {\"capacity\": <int>, \"mode\": <text>}}, either or both, with \"create\": true for a pool that does not exist yet (its name: letters, digits, \".\", \"_\" and \"-\", 64 characters at most), or {\"<pool>\": {\"remove\": true}}",
                            "additionalProperties": {
                                "type": "object",
                                "properties": {
                                    "capacity": _int_param("New capacity (maximum concurrent weight)"),
                                    "mode": {"type": "string", "description": "\"fixed\", the default, grants by the capacity; \"auto\" by what the jobs are expected to need and what the machine has left"},
                                    "create": {"type": "boolean", "description": "Create the pool if it does not exist"},
                                    "remove": {"type": "boolean", "description": "Remove the pool, once it has no live request"},
                                },
                            },
                        },
                        "offer_timeout_ms": _int_param("Claim window for offers"),
                        "max_wait_ms": _int_param("Cap for acquire wait_ms"),
                        "max_turn_wait_ms": _int_param("Cap for wait sleeps (wait_for_turn / wait_for_completion)"),
                        "start_timeout_ms": _int_param("Start deadline after claim"),
                        "untracked_lease_ms": _int_param("Heartbeat lease for mark_started permits"),
                        "sample_footprint": {"type": "boolean", "description": "Sample the CPU and memory of the processes of each job, for `load-lock stats`, and for the pools whose mode is auto, which go by their capacity without it; on by default"},
                        "lower_priority": {"type": "boolean", "description": "Make the last job started give way to the rest of the machine while it is short of CPU; on by default"},
                        "heavy_commands": {"type": "string", "description": "What becomes of a heavy command, declared by its repository or known by its learnt cost, that a shell tool is about to run without a permit, in Claude Code, Codex, OpenCode and Hermes: \"refuse\", the default, \"remind\", which lets it start and tells the agent, or \"off\""},
                        "guidance": {
                            "type": "object",
                            "description": "Heavy-work guidance shown to agents",
                            "properties": {
                                "heavy_work_heuristic": _str_param("One-line heuristic: what counts as heavy on this machine"),
                                "notes": _str_param("Free-form notes (not applied by this adapter)"),
                                "agent": {
                                    "type": "object",
                                    "description": "Per-agent guidance (not applied by this adapter)",
                                    "properties": {
                                        "id": _str_param("Agent id"),
                                        "parallelism": _str_param("Recommended parallelism"),
                                        "note": _str_param("Note"),
                                    },
                                    "required": ["id"],
                                },
                            },
                        },
                    },
                },
                "reason": _str_param("Why this change is right for this machine"),
                "author": _str_param("Who you are, e.g. 'hermes session abc123'"),
            },
            "required": ["expected_version", "changes", "reason", "author"],
        },
    },
    "load_lock_attach_pid": {
        "name": "load_lock_attach_pid",
        "description": ATTACH_PID_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "permit_token": _str_param("Token from acquire/claim"),
                "pid": _int_param("Process id to attach (must be positive)"),
                "command": _str_param("The command of the process, when it is not the one given to load_lock_acquire, with the same cd <dir> && when needed"),
            },
            "required": ["permit_token", "pid"],
        },
    },
    "load_lock_mark_started": {
        "name": "load_lock_mark_started",
        "description": MARK_STARTED_DESC,
        "parameters": {
            "type": "object",
            "properties": {"permit_token": _str_param("Token from acquire/claim")},
            "required": ["permit_token"],
        },
    },
    "load_lock_run_with_permit": {
        "name": "load_lock_run_with_permit",
        "description": RUN_WITH_PERMIT_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "permit_token": _str_param("Permit token from acquire/claim"),
                "command": _str_param("Shell command to run (the heavy work you acquired the permit for — do not pass unrelated light commands)"),
                "cwd": _str_param("Working directory (default: the agent process's cwd)"),
                "wait": _bool_param("true = sleep through execution in this one call (bounded by wait_timeout_ms), returning exit code + output tail; false = background job_id"),
                "wait_timeout_ms": _int_param("Bounded sleep for wait:true (ms); default 600000. still_running on timeout — call load_lock_wait_for_completion again."),
            },
            "required": ["permit_token", "command"],
        },
    },
    "load_lock_job_status": {
        "name": "load_lock_job_status",
        "description": JOB_STATUS_DESC,
        "parameters": {
            "type": "object",
            "properties": {"job_id": _str_param("Job id from load_lock_run_with_permit")},
            "required": ["job_id"],
        },
    },
    "load_lock_job_stop": {
        "name": "load_lock_job_stop",
        "description": JOB_STOP_DESC,
        "parameters": {
            "type": "object",
            "properties": {"job_id": _str_param("Job id from load_lock_run_with_permit")},
            "required": ["job_id"],
        },
    },
    "load_lock_wait_for_completion": {
        "name": "load_lock_wait_for_completion",
        "description": WAIT_FOR_COMPLETION_DESC,
        "parameters": {
            "type": "object",
            "properties": {
                "job_id": _str_param("A load_lock_run_with_permit job_id (exact exit wake)"),
                "request_id": _str_param("A daemon-tracked permit's request_id (attach_pid etc.; liveness-sweep wake)"),
                "timeout_ms": _int_param("Bounded sleep (ms); default 600000. 0 = check-only. still_running on timeout — re-call."),
                "agent_id": _str_param("The agent_id given to acquire, if any: the result shows the offers of that agent"),
            },
            "required": [],
        },
    },
    "load_lock_agent_guide": {
        "name": "load_lock_agent_guide",
        "description": AGENT_GUIDE_DESC,
        "parameters": {"type": "object", "properties": {}, "required": []},
    },
}
