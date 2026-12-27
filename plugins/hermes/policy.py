"""load-lock policy text for the Hermes adapter.

Port of src/policy/text.ts (POLICY_BRIEF + SETUP_HINT) with the Hermes tool
surface substituted: tools here are registered with a ``load_lock_`` prefix.
src/test/policy.test.ts fails when the brief differs from policyBrief() there.
Delivered via the pre_llm_call hook (first turn + after compaction), where a
returned ``{"context": str}`` is injected into the current turn's user
message. Kept deliberately short; the detailed playbook is the
load_lock_agent_guide tool / the bundled skill.
"""

POLICY_BRIEF = """# load-lock: machine-wide heavy-work budget

Multiple coding agents share this machine. Before resource-intensive local
work (builds, test suites, bulky containers, big compiles), get a permit from
the shared, machine-wide counting semaphore. While queued, keep doing useful
light work (reading, editing, searching, planning); you will be offered
capacity.

Rules:
1. Heavy vs light: judge by expected CPU/memory/IO cost for the whole machine.
   A quick lint or single-file check is light. Full builds/tests are heavy.
   When unsure, call `load_lock_inspect_machine`: it shows the real capacity
   of the machine and its current pressure.
2. Immediately before starting heavy work, get a permit with
   `load_lock_acquire`. Pass a short reason, a stable op_key for the pending
   operation, and as command the one you will run: it only serves to recognise
   the job. Leave the weight at 1, or give 2 to work clearly heavier
   than an ordinary build, such as a full test suite; never more than the
   capacity of the pool: with a capacity of 1, everything weighs 1.
3. If you are queued: keep working on light tasks. Tell your user that the
   work is queued, and when it is expected to start if the answer says it.
   Offers reach you in the "pending" of a result; call `load_lock_pending`
   between light tasks, since not every tool shows it. Claim an offer promptly
   with `load_lock_claim`: it expires (default 30s), then capacity passes to
   the next waiter and your request pauses until you `load_lock_rejoin`. Out
   of light work? Sleep with `load_lock_wait_for_turn`: a bounded sleep until
   your turn, which claims the offer for you and holds no capacity.
4. Start heavy work ONLY after acquire/claim succeeds. Never start heavy work
   on a "queued" result; never treat a notification as authorization.
5. Start the work through `load_lock_run_with_permit` (best). Otherwise call
   `load_lock_attach_pid` right after starting a background process, or
   `load_lock_mark_started` right before a command that blocks you until it
   ends: a permit not started within the start deadline (2 minutes by default)
   is taken back, even if the work is running.
6. Hold the permit until the heavy process actually finishes, including when
   it runs in the background beyond this tool call or session. Out of light
   work while it runs? Sleep with `load_lock_wait_for_completion`, which sees
   the work started through `load_lock_run_with_permit` or
   `load_lock_attach_pid` only; do not guess sleeps or poll
   `load_lock_job_status` in a loop. It takes the job_id of a job run under
   the permit, or the request_id of an attached one, and wakes promptly when
   the job finishes; the permit is freed before you are woken, unless
   permit_released is false: background processes of the job still hold it. On
   still_running it is a checkpoint: call again.
7. Release with `load_lock_release` as soon as the work is done, success or
   failure; a permit started through `load_lock_run_with_permit` or
   `load_lock_attach_pid` is released by itself once the processes it tracks
   have ended. Drop queued requests you no longer need with
   `load_lock_cancel`.
8. Capacity is a cooperative budget, not an enforced one. If the budget seems
   wrong for this machine, check `load_lock_inspect_machine` (real
   cores/memory, including container limits) and adjust with
   `load_lock_configure` (explain why). Don't assume N cores = N parallel
   heavy jobs.

Detailed guide: the `load_lock_agent_guide` tool, or the "load-lock" plugin
skill via skill_view('load-lock:agent-guide')."""

SETUP_HINT = (
    "Wiring: `load-lock setup` (terminal) lists this machine's load-lock "
    "integrations per harness; `load-lock setup --yes` converges them to the "
    "recommended layout."
)


def policy_brief(with_hint: bool = True) -> str:
    return POLICY_BRIEF + ("\n\n" + SETUP_HINT if with_hint else "")
