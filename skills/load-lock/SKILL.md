---
name: load-lock
description: >-
  Teach parallel AI coding agents sharing one machine to take turns on heavy
  work such as full builds and test suites. Agents acquire a machine-wide
  permit before resource-intensive local work, keep doing light work while
  queued FIFO, sleep honestly with bounded waits instead of polling, and
  release the permit when done. Use when several agents on one machine risk
  overloading it by starting heavy work in the same minute. If load-lock is
  not installed, this skill runs it via `npx -y @aron98/load-lock@1.7.4`
  (downloads the pinned npm package), and load-lock keeps its shared state in
  ~/.local/state/load-lock (a small per-user daemon started on first use).
---

# load-lock: machine-wide heavy-work coordination

All coding agents on this machine (any harness, any repo/worktree) share one
small budget of heavy-work permits. Before resource-intensive local work, a
polite agent acquires a permit; everyone else keeps doing light work until an
offer arrives.

## How to call load-lock

Use the first of these that works; they all talk to the same daemon:

1. **load-lock MCP tools** (`acquire`, `wait_for_turn`, `run_with_permit`,
   ...), if your harness lists them. The rest of this skill names them.
2. **`load-lock` on PATH**: check with `load-lock version`.
3. **Pinned npx**: `npx -y @aron98/load-lock@1.7.4 <command>` (Node >= 20).
   It downloads that exact npm package once into the npx cache. Below,
   read `load-lock` as this whole prefix. `npm install -g @aron98/load-lock`
   makes it permanent.

The first call starts the daemon on its own (shared state in
`~/.local/state/load-lock`, or `$XDG_STATE_HOME/load-lock`); you never start
it yourself.

### CLI-only use (no MCP tools)

`load-lock help` lists every command. The safest flow is `load-lock run`,
which acquires a permit, runs the command, and releases it when the command
exits (success or failure):

```sh
load-lock run --reason "full test suite" --op-key test/all -- npm test
```

- Exit code **68** with `queued at position N (request <id>)` means you are
  not allowed to start yet. Keep doing light work. Out of light work? Sleep
  honestly with `load-lock wait --id <request-id> --timeout 600000`: it
  wakes you on your turn, claims the offer, and prints a `permit_token`.
  Then `load-lock run --permit <permit_token> -- npm test`. A `wait` that
  exits 68 again (still queued) is a checkpoint: call it again.
- Exit code **68** with `request <id> is paused` means you missed its offer:
  `load-lock rejoin --id <request-id>`, then `load-lock wait` as above.
- Without `--op-key`, `run` cancels its request before exiting 68: nothing is
  left to wait on. `--no-queue` exits 68 at once when the pool is busy.
- No longer need a queued request: `load-lock cancel --id <request-id>`.
  Your own offers, queue entries and paused requests: `load-lock pending`.

**Identity.** The daemon routes offers and `pending` per agent. The CLI
derives your agent id from your harness session (Claude Code and OpenCode
session env vars; on Linux, otherwise your harness process), so every call
from one session counts as one agent, and other sessions are other agents.
If `pending` does not show a request you made, pin the id yourself: set
`LOAD_LOCK_AGENT=<unique-name>` (or pass `--agent <unique-name>`) on every
call.

Skill-only use has no idle wakeup (nothing tells you an offer arrived while
you sit idle; use `load-lock wait`) and no policy reminder after context
compaction. To get both, install the harness integration once:
`load-lock setup` (or `load-lock install --harness <name>`).

## When to use it

**Heavy** (acquire first): full builds, `cargo build`/`npm run build`, whole
test suites, codegen over the whole repo, bulk compilation, anything that
pins several cores or gobs of RAM for minutes.

**Light** (no permit): file edits, greps, small targeted tests, single-file
checks, reading, planning, git operations, anything sub-second or trivial.

Judge by *expected* CPU/memory/IO impact, not by command name. When unsure,
call `inspect_machine`: it shows the real capacity of the machine and its
current pressure.

## Core flow

1. `acquire(reason, op_key, command)` — idempotent per `op_key`; `command` is
   the one you will run, only to recognise the job. Result is either
   `granted` (you hold a permit; start heavy work now) or `queued`
   (keep doing light work; an offer will arrive).
   When its `next_action` says that the work already runs (exit code 69 from
   `load-lock acquire` or `load-lock wait --id`), do not start it again, even if `granted`.
   Leave the weight at 1, or give 2 to work clearly heavier than an ordinary
   build, such as a full test suite; never more than the capacity of the pool:
   with a capacity of 1, everything weighs 1.
2. While queued: **continue useful light work**. Do not idle-poll.
   Tell your user that the work is queued, and when it is expected to start if
   the answer says it.
   Out of light work? `wait_for_turn(request_id?, timeout_ms?)` — a
   bounded blocking sleep until your turn that auto-claims the offer and
   wakes you with the permit_token (holds no capacity; cancellation
   leaves nothing behind).
3. An offer arrives in the `offers` of a tool result, or in a harness wakeup.
   Claim an offer promptly with `claim`: it expires (default 30s), then
   capacity passes to the next waiter and your request pauses until you
   `rejoin`.
4. Only after `granted`/`claim` succeeds, start the heavy work. In Claude Code,
   the last way below comes first; elsewhere, the first one. Start the work
   through `run_with_permit` (best). Otherwise call `attach_pid` right after
   starting a background process, or `mark_started` right before a command
   that blocks you until it ends: a permit not started within the start
   deadline (2 minutes by default) is taken back, even if the work is running.
   - `run_with_permit(permit_token, command)` — best: spawns it, tracks the
     process group, auto-releases on exit; do NOT release manually.
   - `attach_pid(permit_token, pid)` — for a process you already started
     (e.g. a background shell task). Auto-release when its process
     group exits, or that process alone if the result says `tracks: pid`.
   - `mark_started(permit_token)` — last resort, no process association
     (heartbeat lease applies instead).
   - In Claude Code (Linux, macOS), prefer the Bash tool, the permit tied to its
     shell: `load-lock attach-pid --permit <permit-token> && <command>`, in the
     background when it is long; chain several commands with `&&`, as what follows
     a `;` would start without the permit too. The permission rules of your user then apply to the
     command. Keep `run_with_permit` for work that must outlive your session, or
     when `load-lock` cannot run there, never for a command that was refused.
5. Out of light work while it runs? Sleep with `wait_for_completion`, which
   sees the work started through `run_with_permit` or `attach_pid` only; do
   not guess sleeps or poll `job_status` in a loop.
6. Release with `release` as soon as the work is done, success or failure; a
   permit started through `run_with_permit` or `attach_pid` is released by
   itself once the processes it tracks have ended.
   Use `cancel(request_id)` for queue entries you no longer need. Background
   jobs that outlive your session keep their permit until the *process* exits
   — never release just because a tool call returned a background-task id.

An `acquire` with an explicit `agent_id` makes the request that agent's: give
the same id to `claim`, `cancel`, `rejoin`, `pending` and `wait_for_turn`. The
other tools show the offers of that agent only when they get it too.

## Cleanup rules (why you still see permits released)

- Offers expire (short window) and never auto-recycle: a missed offer pauses
  your request; `rejoin(request_id)` puts you back in the FIFO queue.
- Permits not started are taken back at the start deadline (default 120s) so a
  forgotten claim can't block the queue. Releasing one afterwards says so:
  other heavy work may have overlapped yours.
- Tracked jobs (run_with_permit/attach_pid) hold the permit exactly as long
  as the process (group) lives; completion/failure releases automatically.
- Untracked (mark_started) permits are held under a heartbeat lease — if your
  harness adapter disappears without a trace of the work, the lease reclaims
  the permit. The tradeoff: a still-running but unobserved process could
  overlap with new work. Prefer tracking.
- Never auto-released merely for being held a long time, if the work is
  confirmed running.

## Machine awareness and config

- `inspect_machine` — cores, memory, cgroup/container limits, current pressure,
  suggested capacity (a rule of thumb: nothing applies it by itself).
- `get_config` / `configure(expected_version, changes, reason, author)` —
  compare-and-swap capacity and timing changes; read the version first, always explain why.
- `status` — machine-wide snapshot: holders, offers, queue.
- Anyone may adjust the budget; changes are persisted with rationale+author.

## Recovery

- `pending` — your own offers/queue/holds (check before giving up).
- `load-lock status` / `load-lock recover list` (human CLI) shows orphaned
  permits with process liveness; `load-lock recover force-release --id` is the
  explicit escape hatch (it prints the holder and its job, then releases without asking).
- Daemon restart: running tracked permits and queued/offered/paused requests
  survive (journaled, same request ids); offer tokens do not — wait for a fresh
  offer.
