# load-lock agent guide

load-lock coordinates heavy work across all coding agents on this machine.
Every session — any harness, any repo, any worktree — shares one machine-
wide capacity budget. Before resource-intensive work, acquire a permit. The
whole thing is cooperative: you decide what is heavy; the budget only works
if everyone participates.

This guide is also available as the `agent_guide` tool, as
`load-lock agent-guide`, and as a skill in supported harnesses.

## 0. How to reach load-lock

Use the first of these that works; they all talk to the same daemon:

1. **load-lock tools** in your harness (MCP tools, or `load_lock_*` in
   OpenCode). The rest of this guide names the tools.
2. **`load-lock` on PATH** (check with `load-lock version`).
3. **Pinned npx**: `npx -y @aron98/load-lock@<version> <command>`, with the
   version the load-lock skill pins (Node >= 20). Read `load-lock` below as
   this whole prefix.

The first call starts the shared daemon; you never start it yourself.

**CLI only (skill-only install, no tools).** Prefer `load-lock run`: it
acquires, runs the command, and releases when it exits, success or failure
(or when the background processes it left have ended):

```sh
load-lock run --reason "full test suite" --op-key test/all -- npm test
```

Exit code **68** means "not granted yet": don't start the work. The message on
stderr gives the request id and the next commands. A request stays in the
queue only when you named it with `--op-key`; without it, `run` cancels its
request before exiting. Keep doing light work; when you run out,
`load-lock wait --id <request-id>` sleeps until your turn, claims the offer
and prints a `permit_token` for `load-lock run --permit <permit_token> -- <cmd>`.
A `wait` that exits 68 again is a checkpoint: call it again. When the message
says that the request is paused (you missed its offer), `load-lock rejoin --id
<request-id>` puts it back in the queue. `--no-queue` never queues: a busy pool
is an immediate 68. Your own
requests and offers: `load-lock pending`.

Your agent id is derived from your harness session, so all calls from one
session count as one agent. If `pending` doesn't show a request you made,
pin the id yourself with `LOAD_LOCK_AGENT=<unique-name>` (or `--agent`) on
every call. Without tools nothing wakes you while you sit idle and nothing
re-teaches the policy after context compaction; `load-lock setup` shows how
to add the harness integration that does.

## 1. Deciding heavy vs light

Judge by **expected** CPU/memory/IO cost, not by name:

- **Heavy** (acquire first): builds, test suites, `cargo build`/`cargo
  test`, `npm test`, container builds, migration runs, anything you expect
  to saturate cores or memory for more than a few seconds.
- **Light** (no permit): file edits, greps, reads, git status/diff, short
  shell snippets, install/status probes, anything bounded and cheap.

When unsure, call `inspect_machine`: it shows the real capacity of the machine
and its current pressure. Its cores and memory *include container/cgroup
limits* (the machine may have 8 logical cores but a 2-core cgroup quota —
never assume "N cores means N jobs"). Use `get_config`/`configure` when the
budget genuinely needs adjustment.

**How heavy** is the `weight` of `acquire` (`--weight` of `load-lock acquire`
and `load-lock run`): the share of the capacity that the work takes. Leave the
weight at 1, or give 2 to work clearly heavier than an ordinary build, such as
a full test suite; never more than the capacity of the pool: with a capacity of
1, everything weighs 1. In a pool of capacity 4, two requests of weight 2 run
together and a third one waits. A weight above the capacity is refused.

## 2. Core flow

```
acquire(reason, op_key, command)
  ├─ granted  → you hold a permit → do the heavy work now
  ├─ queued   → keep doing LIGHT work; offers reach you at your next
  │             load-lock tool call, or via a wakeup message
  │             no light work left? wait_for_turn() = "sleep until it
  │             is my turn" (bounded; auto-claims the offer for you)
  ├─ paused   → you missed the offer → rejoin(request_id) when ready
  └─ denied   → only with subscribe_if_busy: false: no capacity, or others
                wait for it, and you are not queued → retry later, or acquire to queue
offer arrives (token, expiry) → claim(token) BEFORE the window closes
claim → held → start the heavy work, within the start deadline
  in Claude Code: load-lock attach-pid --permit <permit-token> && <command>
                                                  # with the Bash tool, see
                                                  # section 3; else, as elsewhere:
  best:  run_with_permit(permit_token, command)   # daemon tracks the process
  else:  attach_pid(permit_token, pid)            # right after starting it
  else:  mark_started(permit_token)               # right before a blocking
                                                  # command; lease, weaker
work finishes → release(permit_token)
no longer needed while queued → cancel(request_id)
offer arrived but you won't make it → decline(offer_token)
```

Rules, in order of importance:

1. **Acquire immediately before** the heavy work — not at the start of a
   long task.
2. **While queued, continue useful light work** — read code, write plans,
   make edits. Do not sleep or spin; offers are delivered to you.
   Tell your user that the work is queued, and when it is expected to start if
   the answer says it. Its `estimate` comes from how long the work before yours
   in the queue usually takes, or, when that is not known, tells of one holder
   only. It authorizes nothing.
3. **Claim before starting.** Heavy work starts only after `acquire` returned
   granted (or `claim` succeeded). A notification alone never authorizes work.
   Claim an offer promptly with `claim`: it expires (default 30s), then
   capacity passes to the next waiter and your request pauses until you
   `rejoin`.
4. **Tell load-lock that it started.** Start the work through
   `run_with_permit` (best). Otherwise call `attach_pid` right after starting
   a background process, or `mark_started` right before a command that blocks
   you until it ends: a permit not started within the start deadline (2
   minutes by default) is taken back, even if the work is running. Another
   heavy job may then overlap yours. In Claude Code, on Linux and macOS, the Bash
   tool comes first: see section 3.
5. **Hold until the process truly finishes** — including background
   execution. If the shell returned but the job still runs, you still hold
   the permit (that is the point).
6. **Release promptly.** Release with `release` as soon as the work is done,
   success or failure; a permit started through `run_with_permit` or
   `attach_pid` is released by itself once the processes it tracks have ended.
   Releasing twice is safe. When the permit had been taken back before, the
   answer says so (`end_cause`: `start_deadline`, `lease_expired` or `admin`):
   other heavy work may have overlapped yours. After an hour or a daemon
   restart, the release fails instead: the token is unknown, and the permit
   may have been taken back.
7. **Cancel** queued requests you no longer need, so someone else can have
   the capacity.

Notes on the details:

- `op_key` makes duplicate acquires idempotent: if your pending request for
  the same op already exists, `acquire` returns it instead of a second one;
  name the same pool again, another one is refused. It keeps the weight it
  has, which the answer shows.
  Use a stable key per distinct operation (e.g. `build/auth-module`), and
  different keys for different operations. When the work of that key already
  runs, the answer is still `granted`, but its `next_action` says not to start
  it again, and `load-lock acquire`, like `load-lock wait --id`, exits 69. Wait with `wait_for_completion`
  for work started through `run_with_permit` or `attach_pid`; for work marked
  with `mark_started`, check it yourself and release the permit once it is over.
- `command` is the exact command you will run (`--command` on the CLI), so that
  the job is recognised from one run to the next, whatever its `op_key` and its
  worktree. Start it with `cd <dir> &&` when it runs elsewhere than in the
  directory of your session, or than `--cwd` for `load-lock acquire`. This does
  not run it, and it is neither kept nor shown to other agents: the daemon gets
  hashes and a name where any value but a number is masked, as in
  `pytest -q -k … (3 files)`. Work started through
  `run_with_permit` or `load-lock run` gives its own; give it to `attach_pid`
  when the process runs another command than the one given to `acquire`.
  In a pool in the auto mode, a turn holds for the command it was given for:
  `acquire` refuses a heavier one that does not fit beside the other jobs, and
  the answer has a `warning` when you started such a command all the same.
- `wait_ms` makes `acquire` wait for capacity: default 0, capped at the
  machine's `maxWaitMs`. `wait_for_turn` sleeps longer.
- An `acquire` with an explicit `agent_id` (`--agent` on the CLI) makes the
  request that agent's: give the same id to `claim`, `cancel`, `rejoin`,
  `pending` and `wait_for_turn`, or they refuse it or do not find it. The
  other tools of the MCP server and of OpenCode take it too, and then show that
  agent's offers: without it, they show those of your session only.
- The daemon keeps 500 characters of a `reason` and 200 of an `op_key` (a
  key it changes ends with a hash, and still finds its request), on one line. A
  wakeup message names your request by its id: `pending` shows its `op_key`
  and `reason`.
- Offers have a **claim window** (default 30s). If it lapses, the request
  becomes **paused** — capacity moves on and your request waits until you
  explicitly `rejoin(request_id)`, for up to an hour: it is cancelled then. If you know you can't start in time,
  `decline` instead of letting it expire.

### Sleeping until your turn (`wait_for_turn`)

Rule 2 says keep doing light work while queued — but sometimes there is
nothing useful left. `wait_for_turn(request_id?, timeout_ms?)` is the honest
way to idle: a **bounded blocking sleep** over one of your queued, offered
or paused requests (default: your most urgent one). When capacity reaches
you mid-sleep, the offer is **auto-claimed inside the claim window** and
you wake holding the permit (`granted`, `permit_token` + `auto_claimed:
true` in the response).

Every resolution is a structured result, never an opaque error:

- `granted` — you hold the permit; follow `next_action`, and do not start
  again work that already runs.
- `still_queued` — the bound expired; you get your queue position, queue
  length and who is holding the capacity. Call it again to keep sleeping.
- `paused` — your offer expired or was declined meanwhile; `next_action`
  has the rejoin instructions.
- `cancelled` — the request was cancelled meanwhile.
- `reclaimed` — the permit was claimed elsewhere, then reclaimed meanwhile;
  acquire again.
- `not_found` — the daemon does not know the request: it ended; acquire
  again, unless `next_action` says that another of your calls had the permit
  and may have done the work. Or it is live under another agent id: `next_action` names it, to
  wait with when the request is yours.
- `aborted` — this wait call was aborted/cancelled; the request keeps its
  queue position. Call again.

The sleep is bounded and **safe by construction**: it holds no permit and
no capacity, cancelling the tool call just stops the local sleep (nothing
is orphaned — your request keeps its queue position), and it carries on
through a daemon restart: the request survives it under the same request id,
while offer tokens do not. `timeout_ms`
defaults to 600000 (10 minutes) and is clamped to the machine's
`maxTurnWaitMs` cap (`get_config` shows it; `configure` can set it, valid
range 1000–3600000 ms). `timeout_ms: 0` means check-only. The CLI form is
`load-lock wait --id <request-id> --timeout <ms>`, which prints the same result.

### Sleeping through execution (`wait_for_completion`)

The queue phase has `wait_for_turn`; the execution phase has its counterpart.
Out of light work while it runs? Sleep with `wait_for_completion`, which sees
the work started through `run_with_permit` or `attach_pid` only; do not guess
sleeps or poll `job_status` in a loop. It is one bounded call that **wakes
promptly when the job finishes**. There are two mechanisms, and the identifier
picks the right one:

- **`job_id` of a `run_with_permit` job** (the job belongs to your adapter
  process): the wake is the child's exact `exit` event — no polling, prompt,
  with the exact exit code and an output tail. The same thing in one call:
  `run_with_permit(..., wait: true)` starts the job and sleeps through it.
- **`request_id` of a daemon-tracked permit** (`attach_pid` etc. — the daemon
  is not the parent): the daemon holds the wait server-side and wakes it when
  its liveness sweep observes the process gone (worst case one sweep interval,
  default 5s, or two when what ran the job was killed). The permit is **released before you are woken**, so a woken
  agent sees the capacity freed. The CLI form is
  `load-lock wait --job <request-id> --timeout <ms>`.

Every resolution is a structured result, never an opaque error:

- `finished` — exit code (128 + the signal's number when a signal killed the
  job, with the signal's name in `signal`), output tail, duration, and the permit-release
  state (`permit_released`; if the release round-trip was still in flight
  the `detail` says so — verify with `status` if in doubt).
- `still_running` — the bound expired mid-execution; this is a **checkpoint**,
  not a failure. Call again; a long job is a handful of long sleeps, not a
  poll loop.
- `aborted` — this wait call was aborted/cancelled (harness tool timeout,
  AbortSignal). The job is untouched; call again.
- `job_unknown` — no such job/request, or the permit was reclaimed/expired
  meanwhile (e.g. the daemon or adapter restarted); re-check before
  proceeding.
- `stopped_by_request` — the job was stopped by `job_stop` (`cause:
  "stopped"`), or its permit was force-released by an admin (`cause:
  "admin"`); re-acquire before running more heavy work.

`cause` says how the job or its permit ended: `job_ended`, `released`,
`stopped`, `admin`, `start_deadline` or `lease_expired`. With `job_unknown`,
`daemon_stopping` means that the daemon stopped during the wait and the job is
untouched: call again. It is absent when nothing ended. The end of a job that finished while the daemon was down is
seen when the daemon is back: its duration then counts until that moment.

The sleep is bounded and safe by construction: it holds no permit and no
capacity itself, and for daemon-tracked waits `timeout_ms` is clamped to the
machine's `maxTurnWaitMs` cap (same as `wait_for_turn`; adapter-parented
waits default to 600000). `timeout_ms: 0` means check-only. A daemon restart
mid-wait is handled transparently (tracked permits survive restarts via the
journal); against an older daemon the client falls back to a light
events-based poll with the same structured results. Cancelling the call
never kills the job. If someone calls `job_stop` while you are waiting, you
wake with `stopped_by_request`.

## 3. Running heavy work (lifecycle options)

How you start the work determines how reliably the permit cleans up after
you — pick the best available:

1. **`run_with_permit(permit_token, command)`** — the helper spawns your
   command in its own process group, atomically associates it with the
   permit, and auto-releases when the process group *actually finishes*
   (including background children: the result then says
   `permit_released: false`, and `wait_for_completion(request_id)` sleeps until
   they end). Sleep through the execution with
   `wait_for_completion(job_id)` (or pass `wait: true` to fire-and-wait in
   one call); quick-check with `job_status(job_id)`; kill with
   `job_stop(job_id)`. Do **not** manually release a permit you handed to
   `run_with_permit`. The output goes to a file, as with `cmd >log 2>&1`: in a
   script, write to stderr with `>&2`, since `> /dev/stderr` or
   `> /dev/stdout` first empties what the job wrote so far.
2. **`attach_pid(permit_token, pid)`** — you spawned the process yourself;
   the daemon tracks its process group and releases once every process in it
   has exited. Works for `... &` background jobs whose parent shell exits. The
   result's `tracks` says what is watched: `process_group`, or `pid` with a
   `note` saying why, when the group also holds your harness or a shell still
   open that started the process (no job control), no group is found, or on
   Windows. With `pid`, the permit is released when that one process exits, even if its
   children still run: attach a process that lasts as long as the work.
3. **`mark_started(permit_token)`** — no process you can name: a command that
   blocks your shell tool until it ends (call it before the command), or an
   external service. The permit is held under a lease (default 15 min)
   that is kept alive by heartbeats from your harness integration. Honest
   limitation: if your agent process dies silently, the lease eventually
   frees the capacity, but during that window nobody can guarantee the
   unseen work has stopped. Prefer 1 or 2 whenever possible.

**In Claude Code**, on Linux and macOS, start the work with the Bash tool instead,
the permit tied to its shell:

```sh
load-lock attach-pid --permit <permit-token> && npm test
```

Run it in the background when it is long: Claude Code tells you when it ends, and
its whole output stays readable. The permission rules of your user then apply to
the command. When the permit was taken back, `attach-pid` fails and the command
does not start: chain several commands with `&&`, as what follows a `;` would start
all the same. The daemon releases the permit once the shell and what it left
running have ended. Before you stop the work yourself, run
`load-lock mark-stopping --permit <permit-token>`: load-lock does not see how such work
ended, and would learn its short run as an ordinary one. Use `run_with_permit` for work that must outlive your
session, or when `load-lock` cannot run there (not on the PATH, a version that asks
for `--pid`, a sandbox), never for a command that was refused.

One of these is mandatory: running the command in your own shell tells the
daemon nothing, and the permit is taken back at the start deadline.

The equivalent CLI forms exist for shell-driven flows:

```sh
# prints JSON
load-lock acquire --reason "cargo test" --op-key "test/core" --command "cargo test --quiet"
# tracks + releases
load-lock run --permit <permit-token> -- cargo test --quiet
# or acquire+run in one go:
load-lock run --reason "nightly build" -- npm run build
# sleep until your turn → auto-claim
load-lock wait --id <request-id> --timeout 120000
# one-screen usage of every command
load-lock help
```

`run`, `release`, `attach-pid`, `mark-started` and `mark-stopping` also take the permit from the
`LOAD_LOCK_PERMIT` environment variable, which keeps it out of the process list;
`--permit` wins when both are given. What they start does not inherit it.

Flags come before the command given to `run`: `--`, or the first word that is
not a flag, starts that command, which gets the rest as typed. An unknown flag,
a malformed value or a word the command does not expect exits 64, names the flag
or the word and does nothing else; `load-lock <command> -h` prints what a command
takes.

## 4. Reading state

- `status(pool?)` — snapshot of the pools, not of the machine's load: holders
  (with phase, reason, age), outstanding offers, queue depth, paused requests.
- `pending()` — *your* requests and offers (with claim tokens).
- `inspect_machine()` — cores/memory incl. cgroup limits, pressure, suggested
  capacity (a rule of thumb: nothing applies it by itself).
- `get_config()` / `configure(expected_version, changes, reason, author)` —
  versioned CAS budget changes; every change is recorded with author and
  rationale. A new pool needs `create: true` beside its capacity, and a name of
  letters, digits, `.`, `_` and `-`, 64 characters at most; `remove: true`
  removes one without live requests. On `version_conflict`, re-read and retry with the fresh
  version.
- `load-lock events` (CLI only, no tool): the event log. Event ids increase
  from 1 in each daemon. After a reconnect or a restart, run
  `load-lock events --since <id> --epoch <epoch>` rather than assuming,
  with the last id you saw and the `epoch` printed with it: after a restart
  it prints all the events of the new daemon. `truncated: true` means older
  events were left out; `status` and `pending` give the current state.

## 5. Cleanup and failure etiquette

| Situation | Do this |
| --- | --- |
| Work finished (success or failure) | `release` |
| Queued request no longer needed | `cancel` |
| Claim window will lapse before you can start | `decline` the offer |
| Offer already expired (`offer_expired`) | `rejoin` when actually ready |
| Your harness session is about to end with a live tracked job | Nothing — `run_with_permit`/`attach_pid` jobs release themselves when done |
| You suspect a stuck holder | `status` → `recover list` diagnostics, and discuss with the operator before `force-release` |

Never force-release someone else's permit without checking `recover list`
first — a long hold with a live tracked process is working as intended.

## 6. Suggested internal parallelism

When you hold the permit, you own a share of the machine — bound your own
work too: prefer e.g. `cargo test -j 2` or a bounded test-worker count over
unbounded parallelism, and publish what you did via
`configure(... guidance ...)` notes if it should become convention.

## 7. Keeping load-lock itself current

If load-lock tells you its adapter copy is newer than the installed CLI
(`load-lock: this load-lock adapter copy (vX) is newer than the installed
CLI (vY). Run \`load-lock update\` ...`), run it **as an ordinary command**
(CLI: `load-lock update`; MCP/plugin: spawn the CLI or tell the user) —
never try to install anything behind the notice; it is notify-only.
`load-lock update --check` is the safe dry run: exit 0 = up to date,
1 = update available (or this copy cannot self-apply it — repo checkouts
and opencode-managed copies are refused honestly), 70 = failure. A
successful apply restarts the service itself; you do not need to.
