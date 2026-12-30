# load-lock architecture

load-lock is a cross-harness coordination plugin for parallel coding agents. It
provides a machine-wide counting semaphore: before doing resource-intensive
work (builds, test suites, long compiles), an agent acquires a permit; while
queued it keeps doing light work; when capacity frees up it receives a FIFO
offer, claims it, runs the heavy work, and releases. Coordination is
cooperative and advisory — nothing wraps or rewrites shell commands, and agents
decide for themselves what counts as "heavy".

## Why a small dedicated service (vs extending something existing)

We evaluated the existing landscape before building:

- **WorkOS Airlock** (the closest name match) is a commercial, cloud-hosted
  *authorization* gateway for agents: it approves or denies tool calls
  (agent identity, intent, egress policies) via WorkOS Pipes. It answers "is
  this agent allowed to do this?", not "does this machine have spare capacity
  right now?". It has no machine-local state, no queue, no offers, and no
  process-lifecycle tracking. Smaller GitHub projects named "airlock"
  (an agent type-checker gate, an MCP egress allow-list) are similarly
  unrelated.
- **mic-lock** (npm) provides local sticky locks for shared test resources,
  but it is a single lock with no counting semaphore, no FIFO queue, no
  offer/claim protocol, no harness integration, and no automatic cleanup.
- **flock-wrapper scripts** (advisory lock around a command) cannot work
  across harness tool calls: the acquire step is a short-lived process that
  must exit before the agent does its real work, releasing the lock with it.
  A `flock` held by a process that has already exited protects nothing. (We
  do use an flock-style spawn lock internally — for daemon bootstrapping —
  but never for permits.)

No existing project combines a counting semaphore, FIFO offers with claim
tokens, per-agent identity, automatic permit cleanup tied to real process
lifetimes, and harness instruction/notification adapters. The coordination
state is small and its lifetime is the machine, not a repo — so a small
dedicated daemon plus thin per-harness adapters is the right shape. Extending
a larger system (e.g. a build tool) would couple the budget to one harness
and inherit unrelated constraints.

## Core design

**One daemon, one budget.** A single `load-lock` daemon process per machine
owns all state. Every client — any harness, any repo, any worktree — talks to
the same Unix-domain socket (named pipe `\\.\pipe\load-lock-<user>` on Windows),
so all sessions share one capacity budget
regardless of working directory. The default configuration is one pool
`heavy` with capacity 1; pools, capacity, and timings are changed at runtime
through `configure` (versioned compare-and-swap, persisted with author +
reason). The state directory lives outside any checkout
(`$XDG_STATE_HOME/load-lock`, default `~/.local/state/load-lock`, overridable
via `LOAD_LOCK_STATE_DIR`).

**One daemon per state dir.** The daemon creates `daemon.lock` exclusively
before it touches a socket or a state file, and removes it once it has
stopped. The file holds its pid, its process start time and its socket. Node
has no file locks, so a crash leaves the file behind: the lock is stale when
no daemon with its pid answers on its socket and its process is gone (same check as tracked
jobs). A stale lock is renamed, then read again, and put back if another daemon
had taken it in between. The rest follows from the lock:

- a daemon that finds it held exits and touches nothing else, whichever socket
  it was started for;
- the holder checks it before each write and at every sweep. Once another
  daemon has the lock or its main socket, it exits at once and leaves the
  sockets and files to that daemon;
- when the main socket file was deleted, both sockets are bound again at the next
  sweep, or the daemon stops if it cannot;
- the main socket is still probed before it is replaced, for daemons of earlier
  versions, which take no lock.

Where no process start time is available (Windows), a live pid alone proves a
holder for 15 seconds only, since the pid may have been reused.

**Single-threaded atomicity.** The daemon is one Node process; every state
mutation happens on one event loop turn. There is no interleaving between
"check capacity" and "grant" — acquisition is atomic by construction, and
there is no window in which a release can be missed between a failed check
and queue registration. `acquire` either grants or registers in the queue in
one operation; there is no separate failed-acquire/subscribe sequence that
could miss a wakeup.

**FIFO offers with claim tokens.** When capacity frees, the daemon reserves
it and creates an offer for the head of the queue: an opaque claim token with
an expiry (default 30s). The offer is delivered to the agent (see
notifications below); heavy work starts only after a successful `claim`,
which atomically converts the offer into a permit. Outstanding offers consume
capacity, so an unclaimed offer cannot admit a second agent over budget. A
request is granted at once only when nobody waits in its pool: a light one never
passes a heavier one that does not fit yet. If
the offer expires, capacity passes to the next waiter and the expired request
becomes **paused** — it will not be re-offered until the agent explicitly
`rejoin`s. This prevents endless recycling of offers to absent agents. A
request paused for 1 hour is cancelled, with a `cancelled` event saying why.

**Permit lifecycle (automatic cleanup).** A permit moves through phases:

1. **Claimed, awaiting execution** — has a configurable start deadline
   (default 120s). A permit not started by then, through one of the two
   phases below, is reclaimed.
2. **Running, tracked** — associated with a real OS process via
   `attach_pid`/`run_with_permit` (pid + process-group id + start
   time). The permit lives as long as the associated job: parent shells may
   exit, background children keep the group alive, and the daemon
   auto-releases only on confirmed termination. It is never auto-expired
   merely because time passed. PID reuse is defended by comparing
   start times (`/proc/<pid>/stat` on Linux, `ps` on macOS). For
   `attach_pid`, the daemon resolves the group itself. A job started without
   job control shares the group of what launched it, which may be the harness
   or a shell it keeps open: callers send the groups that outlive the job
   (`ignorePgids`), and a pid in one of them is tracked alone, as it is when
   what started it still runs in its group, on Windows, when no group is
   found, or when the caller sends no `ignorePgids`. The result says so
   (`tracks: "pid"` and a `note`). `load-lock attach-pid` without `--pid` takes the
   shell that runs it, as in `load-lock attach-pid --permit <token> && <command>`; it
   refuses one with job control, as at a prompt, which would hold the permit
   until it is closed.
3. **Running, untracked** — `mark_started` for jobs the daemon cannot
   observe. Held under a lease (default 15 min) kept alive by heartbeats
   (the MCP server and the OpenCode and Hermes plugins heartbeat automatically,
   every 30s or less).
   This is an explicit tradeoff: a lease cannot simultaneously guarantee
   prompt reclamation and never overlap an unobserved surviving process.
   We reclaim when the owner stops heartbeating, and we document the
   residual risk instead of claiming a guarantee we can't make.

Explicit `release` always remains available and is idempotent (a duplicate or
late release is a no-op, not an error). A permit keeps how it ended
(`endCause`), so releasing one that was reclaimed says so, for an hour and
until the daemon restarts; later its token is unknown. A tracked job found dead
at restart ends its permit the same way, with its event. `admin release` /
`recover force-release` exists for humans with holder/job diagnostics.

**Association is atomic.** `run_with_permit` and `load-lock run` share one
helper (`src/shared/run-job.ts`). It asks the daemon whether the permit can
start a job (`permit_info`), and starts nothing when it cannot. It then spawns
the job (its own process group) and associates pid+pgid with the permit in a single daemon
operation; a reclamation racing the start loses cleanly (stale token /
wrong-state error), and a failed start kills the process group immediately.
Background execution is handled honestly: the result comes when the command
exits, and the permit goes with *the whole process group*. When processes the
command left in the background outlive it, the helper does not release: the
result says so, and the daemon's sweep releases the permit once the group is
gone. Windows has no process groups: the permit is released when the command
exits. There the command runs under a small launcher
(`src/shared/windows-launcher.ts`), whose pid is that of the job: it outlives
the helper, and gives the command a hidden console, without which each program
that the command starts opens a window and writes there instead of in the
output. A command run from a terminal shares the console of the terminal
instead, and its launcher outlives the helper too. The launcher runs from
memory, and starts the command only for a caller that is still there.

**The runner tells the end of its job.** A sweep sees that the processes are
gone, not how they ended. When it is the first to find a job of `start_job` gone
and its exit code is not known, it leaves the release, which carries the exit
code, to the runner until the next sweep. That one releases the permit: the
runner is gone too. A job of `attach_pid`, or one whose exit code was told
(`command_exited`), is released by the first sweep.

**A job needs no reader.** The output of a `run_with_permit` job goes to a file
of `<state dir>/jobs`, for the MCP server, the OpenCode plugin and Hermes
(`src/shared/job-output.ts`), so a job that writes goes on when the process that
started it dies. The tools read the last 16 KiB of it, Hermes the last 4000 characters. The file is removed by
the process that started the job, once the job is over, or when that process
exits if the command has exited. A process that is killed leaves the file, and so
does Hermes when it ends before the job and its background processes: a
later job removes it once no process of its job runs and nothing was written to
it for a day. Where no file can be made there, as in a sandbox that does not see the state
dir, the output goes through pipes that the starting process reads, and a job
that writes ends with it. `load-lock run` passes its own output on instead,
except with `--capture`, which Hermes uses: it makes the file and names it in its
`--status-file`, for its caller to read and remove. That file has `tracked: false`
until the daemon has answered to the start of the command, then its `warning`, if any.

**Identity.** Per-agent identity is derived from the harness session
(issues #49/#50): an explicit `agent_id` / `--agent` / `LOAD_LOCK_AGENT`
wins, else a harness session id (OpenCode `sessionID`, Claude Code
`CLAUDE_CODE_SESSION_ID`, hook `session_id`), else the stable harness
ancestor process on Linux and macOS, so every wiring of one session (CLI, MCP
server, hooks) acts as one agent (details in
[COMPATIBILITY.md](COMPATIBILITY.md#session-identity-per-harness)); every entry also records an agent label,
cwd, op key (for idempotent duplicate suppression), and reason. Idempotency:
a duplicate `acquire` from the same agent for the same pending op key returns
the existing request rather than a second one; multiple distinct ops per
agent are supported.

**Free text of a request (issue #12).** The daemon bounds and cleans what
agents write before storing it, and does the same to the journal entries it
restores: reason 500 characters, label and label prefix 100 each (201 for the two restored together), op key 200,
cwd 4096, each control character (C0, DEL, C1) replaced by a space. Nothing is
refused for it. An op key that is cut or cleaned ends with a hash of the
whole, so that two keys stay two requests. `status`, `recover list`
and the dashboard clean what they print too, since the daemon may be older. A
wakeup message (Stop hook, `await-offer`, OpenCode) is read by the model as a
prompt: it has fixed words and what the daemon generated (request id, offer
token, time left), never the text of a request, which `pending` shows.

**Stats (issue #39).** Each permit that ends in the daemon is added to
`src/core/stats.ts`: its operation, its agent, how long it was waited for and
held, and whether it was reclaimed. The operation is the op key, or the reason of
a request nobody can name again (`unnamed`). The last 100 permits of the 200
operations used last are kept, in memory only; a permit whose job ended while the
daemon was down is left out, as its end is not known. `load-lock stats` shows
them, and a `queued` answer gives how long the holder expected to end first usually
holds its permit, by the forecast of its job, else by this median, never the text of its request.

**Forecasts (issue #194).** Each run of a recognised job teaches what it needs
(`src/core/learnt.ts`): its duration, its cores, its memory. `learnt.json` keeps its last 10
runs that teach something, 5 that do not, and a forecast is worked out from them whenever
one is asked for.

- **Memory** is the highest of the runs, each counting in full until two others have
  followed it, then 10% less with each one: a run above the forecast raises it at once, and it
  comes down slowly. Only runs whose memory was read the same way (`pss`, `rss`, `private`)
  as the latest one count.
- **Duration and cores** follow the runs, by half of the gap up and a fifth of it down, and
  less for a run that had another job beside it.
- **A sleep of the machine**, or a change of its clock, shows as a gap between two sweeps of the
  daemon: the jobs that ran then teach their memory only (`untimed`), as those that were lowered.
- **The expected start of a queued request** (`src/core/expected-start.ts`) plays the queue forward by its strict
  FIFO, each permit held for its usual duration. Work of unknown duration, or past its usual one, is taken as
  ending now, then never: when both give the same start it is the expected one, else the first is the earliest
  one. It is worked out when asked, and no permit depends on it.
- **Nothing is learnt** from a run that was stopped (by `job_stop`, a signal or `timeout`),
  whose permit was taken back, or that ended in under half of its usual duration
  (10 s when none is known) without being known to have succeeded: it failed, or nobody told its exit code,
  as for the processes of `attach_pid`. It is kept with its reason (`notLearnt`), for `explain`.
- **A job that never ran** takes the forecast of the jobs of its family, else of its project:
  their middle duration and cores, their highest memory, and `guess` for its confidence.
- **Bounds:** 500 jobs, those that ran the longest ago going first, and 90 days without a run.
- **Variants:** the names of files and the variables set do not count for a job. The client sends
  a digest of them (`variant`), kept with each run, so that `explain --apart` can have one variant learnt
  as a job of its own, with its past runs.
- **Rules:** the ids of a job depend on `RECOGNITION_RULES`, sent with it. A copy of load-lock with other rules
  gives other ids, so that its runs never teach the same forecast.

In a pool whose capacity is fixed, the default, no permit depends on a forecast.

**The auto mode (issue #195).** In a pool whose `mode` is `auto`, `src/core/budget.ts` decides whether the first
of the queue starts, in place of the capacity. The queue stays a strict FIFO: a small job never passes a big one.

1. Nothing is held nor offered in the pool: it starts, whatever it needs and whatever the state of the machine.
2. What it needs is not known from runs of its own, one of which at least was sampled for half of its duration, or it was asked without its command: it runs alone in the pool. Nothing starts beside such a job either.
3. The machine is short of memory, CPU or disk: nothing starts beside another job.
4. Memory: 1.25 times the forecast of each job held or offered, in any pool, and of the next one, less what these jobs
   use already, has to fit in the available memory with 10% of the total left free. A job above that counts for what it uses.
5. Cores: the forecasts of the pool, the next job included, add up to twice the cores at most. A forecast without cores counts for all of them.

The memory and the cores are those that the daemon may use, a limit of a cgroup included. The capacity still pauses the
pool at 0 and refuses a weight above it, but the weights are not added up. The state machine reads nothing itself: the daemon gives it what
`src/core/machine-watch.ts` sees, before each decision and in each sweep, so that a turn also comes when a shortage ends without
any permit ending. The shortage of CPU is that of the time between the last two sweeps: until there were two, nothing starts beside another job. What the jobs use is
kept as it was when the machine was looked at, since the two are only comparable at the same time.
Without these figures, or without the footprints, the fixed capacity applies.

The rules hold for the command that a turn was given for. A repeated `acquire` that gives another one to a request offered or
granted is refused (`wrong_state`) when that command does not fit beside the other jobs, by rules 1, 2, 4 and 5: the request keeps its turn
and the command it had. A job already started with another command goes on, counts for its own forecast, and the answer to `start_job` or
`attach_pid` has a `warning`. A shortage of the machine holds back new turns only, and a command expected to need no more than the one it replaces is always taken.

A queued entry says what it waits for (`waitsFor`), without naming another job. Forecasts are for the
person at the terminal: they go with `jobs: true` only. The expected starts follow the same rules, shortages aside,
and so are always the earliest ones.

**Footprints (issues #43 and #192).** Unless `sampleFootprint` is off, a worker thread
of the daemon (`src/core/footprint-worker.ts`, started by `footprints.ts` through its entry
`footprint-thread.ts`) samples the processes of the tracked jobs: a reading never delays
the daemon nor a permit, and one that fails gives no figure. `footprint.ts` holds the one rule of what a job is: the
descendants of its command, the processes of its group, those that an earlier sample saw
there (by pid and start time), and on Linux those whose environment carries
`LOAD_LOCK_JOB`, a digest of the permit token that `run-job.ts` sets. `process-readers.ts`
holds a reader per system: `/proc`, `ps`, and one PowerShell that lives as long as the
jobs. None counts the daemon itself, which the command of a job may have started. On Linux `cutime` and `cstime` carry the CPU time of a process that ended to the
one that waited for it, so that of short processes is counted.

A sample comes 250 ms after the one before for a young job, and up to 2 s for an old one,
later when the samples would take more than their share of the time: 0.2% of a core on
Linux, plus 0.1% for the proportional memory (`smaps_rollup`, milliseconds for a large
process), which is read less often than the memory backed by no file (`statm`). Processes forked from one
another show what they share as their own: `proportional-memory.ts` takes together those that
have the same stack address, which the kernel draws for each program run and a fork keeps.
Between two readings each counts for its part in the last one and what it gained since, and one
that came for what it has beyond the process it was forked from. Each job lets 0.16 s be spent ahead. The stats, the forecasts and the lowering read these figures. Admission does in the auto mode only.

**Lowering (issue #196).** The same thread makes a job give way while the machine is short of CPU, so that what
talks to systemd never delays the daemon nor a permit. `cpu-shortage.ts` tells whether the CPU runs short, `lowering.ts` decides which
job and when, and `lowering-ways.ts` holds the two ways: `OwnScope`, a scope asked of the systemd of the user through `busctl`
(5 s at most, with numbers and names made by load-lock for its only arguments), and `LowPriority`, `os.setPriority()`. The first process of a job
is moved by systemd, which makes the scope with `Delegate`; the thread then writes the others in its `cgroup.procs`, parents first, and samples again at
once, up to five times, to find those forked meanwhile. Before each move, the start time of the process and its group are read again. The daemon
journals that a job is lowered, and the thread finds the scope again by its name. `docs/OPERATIONS.md` ("When the CPU runs short") has
the thresholds and their measures. The tests turn it off for their daemons (`testutil.ts`) and give it a planted systemd; `scripts/check-lowering.mjs` checks the real one, by hand.

**Ownership.** A request belongs to the agent id that acquired it, and to the
session of the harness process it was acquired from. `claim`, `cancel` and
`rejoin` take the caller's `agentId`, and its `harness` process
(`proc:<pid>:<start time>`): when neither is the request's, the daemon refuses
with `denied`, and the request, or the offer, stays as it was. The harness
process is needed because one Claude Code session can have two ids: after
`/clear` its shells and hooks get another session id, while its MCP server
keeps the one it was started with. The CLI and the MCP server send it unless
the agent id was given (`--agent`, `agent_id`, `LOAD_LOCK_AGENT`), and never
for OpenCode, whose one process serves several sessions. `pending` and
`heartbeat` take it too, and it is journaled with the request.

The CLI, the MCP server, the OpenCode plugin and the Hermes plugin always send
an agent id. A caller that sends none is not checked, since copies up to 1.7.4 do
not. `release`, `decline` and the calls that start a job take the token alone.

Tokens (permits, offers) are opaque. A permit token is given to its owner
only. An offer token is also pushed to a `watch "*"` subscriber, since the
OpenCode plugin routes offers to its sessions from there, and returned by
`offers_for_cwd`, for hooks without a session identity: seeing a token is not
owning the offer.

`cancel --admin` skips the owner check, and on a held permit does what
`recover force-release` does. The agent id and the admin flag are what the
caller declares: they prevent mistakes between cooperating agents, not a
process of the same user that means to cheat. The budget is cooperative.

**Restart behavior.** Config is persisted (atomic write + rename). Held
permits are journaled: on daemon restart, tracked permits are reconciled
against real process liveness (dead ⇒ released, alive ⇒ kept, same tokens
still valid), claimed permits keep the start deadline they were given, untracked
permits get a fresh lease window, and a release arriving late for an entry
that was reconciled is idempotent. Queued *and offered* requests are journaled
too (issue #34): they are re-queued FIFO by the time they last entered the queue, with the
same request ids (idempotent re-acquire keeps working), entries offered at
crash time restart as queued and are re-offered with fresh tokens — so a
restart no longer silently drops a queue position. Paused requests stay paused,
since the time they were; a daemon up to 1.7.4 skips them. The daemon auto-spawns on
the next client connection, but for a heartbeat, the subscription of the OpenCode
plugin or one that reconnects, a dashboard, the start of a session, a compaction, the
status of an OpenCode model call or the cleanup of an ended session, which wait for
another call to start it, and a *self-ordered* restart (version handshake:
a newer client than the daemon) persists the journal and respawns onto the daemon's
own updated copy or the PATH install, when one is at least that new — see the update lifecycle in
[OPERATIONS.md](OPERATIONS.md#update-lifecycle).

**Damaged state (issue #6).** The daemon always starts on what it can read. A
`config.json`, `journal.json` or `learnt.json` that is not valid JSON, or cannot be read, is
kept as `<file>.corrupt` (the latest one only) and the daemon goes on with the
default configuration, or without the lost permits and requests, or learns the jobs again. A bad value in
a valid `config.json` gives way to its default, and a journal entry whose
id, owner, weight, token or time is missing or mistyped is skipped: a permit
without a numeric weight would disable the capacity limit. Its other fields are
left out when mistyped, and the permit is kept. A permit held in a pool that is
no longer configured brings that pool back with capacity 0, saved in the config unless that file has a bad value to repair, so that `status`
shows it and requests can wait in it; a waiting request whose pool does not exist is dropped. When entries are skipped or dropped, the
journal as it was is copied to `journal.json.corrupt`. The files are read once
the lock and the socket are owned, so a daemon that loses the start race does not touch them. Each of these is a `state_recovered` event, a line
in `daemon.log` and an entry of `warnings` in `status`, which `doctor` prints. A
write that fails is logged once and stays in `warnings` until a write succeeds;
`configure` saves the next config before applying it, so a failed save changes
nothing. Files are not fsynced: a file truncated by a power cut is handled at
the next start.

**Persisted format compatibility (issue #51).** Several runtime copies may
share one state dir, so a downgrade is possible: a newer daemon dies and an
older client starts its older copy, which must then load files the newer one
wrote. `config.json` carries a top-level `formatVersion` (absent = 0, the
pre-versioning format); the journal stays a bare JSON array (what every
released daemon reads) with `formatVersion` stamped on each entry. The
promise, in both directions:

- Format changes are **additive**. A reader never rejects a file because its
  `formatVersion` is higher than its own; it uses what it understands.
- Unknown fields are **never dropped destructively**: top-level and
  `config`/pool/guidance fields of `config.json` survive a rewrite (e.g. a
  `configure`), and unknown fields on a journal entry are written back while
  that entry lives. Each writer stamps its *own* `formatVersion`, so readers
  must treat fields from a newer format as possibly stale.
- Unknown journal entry kinds (a `state` this version doesn't know) and
  malformed entries are **skipped**, never fatal; the count is reported in the
  `daemon_recovered` event. A held entry with an unknown `phase` is kept as an
  untracked permit with a fresh lease (capacity stays accounted; the lease
  reclaims it if nobody heartbeats).
- An incompatible change would use a **new file name**, never reinterpret
  `config.json` / `journal.json`.

## Three layers: daemon, runtime copies, harness wiring

load-lock reaches a machine through many entry points (a skill, an MCP
registration, a harness plugin, ACE, `npm i -g` + `load-lock install`), and
users mix them across harnesses and over time. The design rule (issue #47):
**any combination, installed in any order, gives one working budget.** It
holds because load-lock is split into three layers with different
multiplicity:

| Layer | Per machine | What it is | Rule |
| --- | --- | --- | --- |
| **Daemon** | exactly 1 (one socket, one state dir) | the long-lived process that owns all state, started on demand by whichever client connects first (`src/shared/client.ts`) | one copy runs it, whatever contacts it |
| **Runtime copies** | many | installed copies of the npm package: global npm/bun, the npx cache, OpenCode's plugin cache, a git checkout; the Claude Code plugin's launcher picks one of them | copies interoperate in both directions; none "owns" the daemon |
| **Harness wiring** | ideally 1 per harness, possibly several | MCP registrations, hooks, policy text, skill copies, written by a plugin, ACE, `load-lock install` or by hand | duplicates are **harmless**, not merely discouraged |

**Duplicates are harmless.** Each overlap is defused where the singleton
lives, not by hoping the user cleans up:

- *Hooks*: two wirings of the same hook (loose + plugin, two plugins, ACE)
  both fire, but the daemon's `hook_once` lets only the first act — one
  policy injection, one Stop continuation, one idle watcher per session
  (see "Duplicate hook wiring is harmless" below).
- *MCP servers*: two registrations in one session (e.g. ACE's `mcp.json` +
  the plugin's bundled server) are two processes with the **same**
  session-derived identity (see Identity above), so an `acquire` through
  one shows up in `pending` through the other. Both talk to the one daemon.
- *Skill copies*: identical text; the skill only tells the agent how to
  reach the daemon.

Housekeeping is still offered: `load-lock setup` lists every integration
per harness and, with `--yes`, converges each harness to one wiring at its
highest rung (see [OPERATIONS.md](OPERATIONS.md#load-lock-setup-what-is-installed-where)).
Correctness never depends on running it.

**Compatibility promise between copies.** Because several copies of
different versions talk to one daemon and one state dir:

- every client envelope carries its version and package root; a strictly
  newer client makes the daemon persist the journal and respawn onto its own copy
  or the PATH install when one of them is at least that new, and keep
  running otherwise (see "Runtime copies and restarts" below);
- the persisted files are versioned and additive in both directions, so
  an older daemon started after a newer one died reads the newer files
  safely (#51, "Persisted format compatibility" above);
- newer client features degrade against an older daemon instead of
  failing: hooks without `hook_once` act as before, `wait_for_completion`
  falls back to an events-based poll, and without `permit_info` a job is
  spawned first and killed if `start_job` refuses the permit;
- what one side decides on is a code (`endCause`, `cause`, the error codes),
  never the wording of a text, except for the daemons that send no code
  ([ADAPTERS.md](ADAPTERS.md#protocol-quick-reference)).

The **install ladder** built on top of this (skill → MCP server → harness
plugin, plus `npm i -g` + `load-lock install`) is described in
[OPERATIONS.md](OPERATIONS.md#the-install-ladder); which rung each harness
reaches is in [COMPATIBILITY.md](COMPATIBILITY.md#rung-per-harness).

## Recognising a job

An op key names one request, and agents number theirs at each run. A job is
recognised by its command and its project instead (`src/shared/recognise.ts`), as
the `job` of its request: what `acquire` was given, then what was started by
`run`, `run_with_permit` or `attach_pid`. What it needs is learnt from its runs (see
"Forecasts" above).

- **The client does it**, and sends the result: the `job` holds no command, nor
  does anything else that `command` serves for. A `load-lock run` without
  `--op-key` or `--reason` names its request after the name of its job. The paths mean something where the
  client runs, which may be a container. Copies of different versions may
  recognise a job differently, which then counts as two.
- **The project** is the address of the remote `origin` (or of the only remote)
  without its protocol, user and port, else the git directory that its worktrees
  share, else the directory. The files of git are read, `git` is not started.
- **What does not count** is listed with the result: the variables set and the
  wrappers (`timeout`, `env`, `nice`, `uv run`, `npx`…), a `cd` at the start, filters
  of the output (`| tail -5`), redirections, `echo` and the like beside the work,
  the path of the checkout, temporary paths, the names of files. The branch is not looked at.
- **Three levels**, each with an `id` and a `name`: `job`, the same command with the
  same options on as many files; `family`, the same tool and subcommand with any
  options, in the same directory of the project; `tool`, the same tool in the project.
  A directory or a pattern given to a command is a value, kept as the options are, and so
  is a file that may be the script to run, behind an option that is not known.
- **A line that cannot be parsed**, with a loop, a subshell or a here-document, is
  taken as a whole. So is a script or a `make` target: what it does is not looked at.
- **Before a command starts**, a hook takes its line apart (`src/shared/command-parts.ts`) and looks at each part, subshells
  and `{ …; }` groups included. They are opened there only: for a job, such a line stays taken as a whole, and keeps its id.
- **Names hold no value** but the subcommands of known tools and numbers of 6 digits
  at most: any other is shown as `…`, and only counts in the hashes.

The owner of a request sees its `job`, and the person at the terminal those of all
(`load-lock stats`, `explain`, `status` and `top`). The tools of the agents do not give
the jobs of the others, nor do the events, and a sandbox gets nothing of what was learnt.

## Notification honesty

A critical constraint discovered by research: **no harness reliably pushes
MCP-server-initiated notifications into model context.** MCP transports
having a notification mechanism says nothing about whether the harness wakes
an idle agent or injects into context. load-lock therefore uses four
mechanisms, and labels exactly which apply per harness:

1. **Tool-boundary delivery (always available).** Every result of the MCP
   and OpenCode tools, errors and `agent_guide`'s text excepted, carries the
   caller's current offers in `offers` (with claim tokens) — an agent performing light
   work discovers its offer at its next tool call, without polling.
2. **Bounded blocking wait.** `acquire(wait_ms)` blocks briefly (default
   0, capped at `maxWaitMs`) inside the tool call and auto-claims if capacity frees during the
   wait. A client that disconnects meanwhile ends its wait, not its
   request, which stays queued (one that nobody can name again, as that of a
   `run` without `--op-key`, is cancelled); a call that the harness cancels, or that
   times out, gives back what it made or was granted, unless another call
   relies on it. For longer sleeps there is one shared client-side
   implementation, `waitForTurn` (`src/shared/wait-turn.ts`), surfaced as
   the CLI `wait` command, the MCP `wait_for_turn` tool and the OpenCode
   plugin's `load_lock_wait_for_turn` tool: it polls light
   events+pending pulls on the local socket, auto-claims inside the
   offer window, looks again for up to 3 s at a permit that another call
   claimed and no work started under, since that call may give it back
   (`src/shared/give-back.ts`, the rule of the `await-offer` watcher too), returns structured results on every path (granted /
   still_queued with position / paused / cancelled / reclaimed / not_found / aborted), is
   bounded by `timeout_ms` (capped by the `maxTurnWaitMs` config), and —
   being purely client-side — holds no permit, consumes no capacity, and
   can never orphan a daemon-side waiter when the harness cancels the
   tool mid-sleep; an offer it was claiming at that moment is offered
   again. A daemon restart is noticed by its epoch and the
   wait carries on with the same request id. No model-authored busy-polling required.
   The execution phase has its mirror, `wait_for_completion`
   (`src/shared/wait-completion.ts`), surfaced as the same CLI `wait`
   command (`--job`), the MCP/OpenCode `wait_for_completion` tool and
   `run_with_permit(wait: true)`. Two wake mechanisms: for
   adapter-parented jobs (`run_with_permit`) the adapter awaits the
   child's `exit` event directly — exact exit code, no polling; for
   daemon-tracked permits (`attach_pid`) the daemon holds the wait
   server-side and wakes it when the liveness sweep observes the pid
   gone — mirroring `wait_for_turn`'s bounded-sleep shape (checkpoint
   results on every path: finished / still_running / aborted /
   job_unknown / stopped_by_request). Ordering guarantee: the permit is
   released (capacity freed) *before* waiters are woken, except a permit
   that background processes of an adapter-parented job still hold
   (`permit_released: false`). Restarts are
   transparent for tracked permits (journal restore), and against older
   daemons the client degrades to a light events-based poll with the
   same structured results.
3. **Idle wakeup where the harness genuinely supports it.**
   - OpenCode (live-verified): the native plugin watches daemon events and
     calls `ctx.session.synthetic(...)`, delivering the offer (with token)
     to an idle session at its next execution boundary — it never
     interrupts an in-flight shell command.
   - Claude Code (live-verified in Docker with the loose install, and for
     the plugin in a host session, #63): a `Stop` hook checks for the
     session's offers and continues the session with a claim instruction; an async
     `await-offer` watcher with `asyncRewake: true`, armed at session start,
     after `acquire` and `rejoin`, and at every `Stop`, wakes idle sessions.
     A `SessionEnd` hook cancels the requests the session still waits for.
   - Codex CLI (live-verified in Docker): `Stop` hook with `decision: "block"`
     continuation. Note: Codex async background hooks do **not** start a new
     turn — documented as a limitation.
4. **Event identities, per daemon.** Event ids increase from 1 in each
   daemon and are not kept across restarts, nor are the events themselves.
   What identifies the daemon is its `epoch` (its start time), given by
   `hello`, `events` and the `watch_started` push: an event is identified by
   its epoch and its id together. A consumer keeps both as its cursor and
   passes them to `events`, which returns what came after the cursor, or
   every event of the new daemon when the epoch is another one. `truncated: true`
   says that events between the cursor and the first one returned were left
   out: an answer holds the newest 500 at most, and the daemon keeps the last
   2000. With an `agentId` filter, those left out may all be other agents'.
   The waits and the dashboard feed share this logic
   (`src/shared/event-cursor.ts`), as does `LLClient.watch()`, which
   subscribes again by itself (after 250 ms, doubling to 10 s) each time the
   daemon goes away, without starting one itself, so that a stopped daemon
   stays stopped until a request; a daemon that gives no epoch is taken for
   another one when its newest id is below the cursor. A notification NEVER grants permission — only
   `claim(offer_token)` does; expired offers are rejected and stale
   notifications authorize nothing.

## Instruction delivery (policy teaching)

The behavioral policy (acquire before heavy work, keep doing light work
while queued, claim before starting, hold until the process truly finishes,
release promptly, cancel unneeded work, use inspect/configure when the
budget needs adjustment) is delivered per harness using its real mechanism,
and restored after context compaction:

- **OpenCode**: plugin `context` hook injects the brief on every model call
  (compaction-proof, live-verified), plus a registered skill with the full
  guide.
- **Claude Code**: `SessionStart` hook (no matcher, so it also fires after `compact`), from
  either the `load-lock-plugin` plugin or the loose install; the loose
  install adds a `~/.claude/CLAUDE.md` section + skill, the plugin ships
  neither (full guide via the `agent_guide` MCP tool).
- **Codex CLI**: `SessionStart` hook (matcher `compact`) + `SubagentStart`
  hook + `~/.codex/AGENTS.md` section (hooks require the interactive
  hook-trust review once; live-verified in Docker).
- Other harnesses: MCP server `instructions` + a global instructions file
  snippet where the harness supports one (see COMPATIBILITY.md).

The brief and the sections the installers write are assembled from the same
rules in `src/policy/text.ts`. The files that ship as they are (both skills, the
agent guide, the Hermes brief) hold their own copy, which
`src/test/policy.test.ts` compares with those rules.

The status line beside the brief holds fixed text, numbers and pool names of the
form `configure` accepts for a new pool; a pool stored under another name is
"another pool". Hermes adds the number of holders. Who holds what is read with
`status` or `pending`.

The heavy commands a repository declares in `.load-lock.json` stand between the
brief and that line. One reader, `src/shared/heavy-commands.ts`, serves the hooks
and the OpenCode plugin; the Hermes plugin asks the CLI for its text. The file
belongs to whoever wrote the repository, so it is read within bounds (a regular
file of the repository, 64 KiB, 20 entries, a list of 4,000 characters) and given as JSON strings without
control or invisible characters; what is wrong with it is told without quoting it.

A rule read at the start of a session can be forgotten in the middle of it. So a hook
of Claude Code, Codex, OpenCode and Hermes (`src/shared/command-check.ts`) also stops a heavy command that starts without a permit, from what the
repository declares and what was learnt of its job. The client recognises the command, which is not sent to the daemon:
the hook asks it for the configuration, the permits of the session and the forecasts. Whatever cannot be told lets the command start.

Policy is short (one brief, no repeated reminders), reinforced by tool
names/descriptions, and never interrupts ordinary work with approval
prompts: a heavy command is refused to the agent, without asking the user.

**Duplicate hook wiring is harmless (issue #54).** Loose hooks, a plugin
and ACE wiring may all be installed at once, so one harness event can fire
the same load-lock hook several times. The daemon is the singleton, so it
drops duplicates: each hook handler first calls `hook_once` with the key
`(harness, session_id, event, occurrence)`; only the first caller acts, the
rest exit 0 silently. The occurrence separates legitimate repeats:
SessionStart uses its `source` (a later `compact` re-injects the policy),
the heavy commands of the repository have a key of their own, with their digest
(a session resumed in another repository gets the list of that one),
Stop hooks (Claude Code, Codex, Cursor) use the offer token being delivered
(each offer becomes at most one continuation per session, and the Claude Code
watcher marks the one it tells of with the same key). Keys expire on
their own (default 60s) and are never persisted; the `await-offer` watcher
instead *holds* its key for its connection's lifetime, so a session has at
most one live watcher and the key frees when the watcher exits. A Claude Code
process has one session, whose id changes on `/clear`: the watcher and the Stop
hook use the process instead of `session_id` when it is known. Hooks fail
open: no session id, no daemon running, a daemon without `hook_once`
(`unknown method`), or any error means the hook acts exactly as before.

## Failure modes covered

| Failure | Behavior |
| --- | --- |
| Agent disconnects mid-heavy-work | Permit retained; tracked job keeps capacity until the real process finishes; untracked job's lease survives until heartbeats stop |
| Client gone when its `acquire` is answered | The permit of a request that the call made is released at once; a queued request keeps its place, unless nobody can name it again (a `run` without `--op-key`): it is then cancelled. The permit of a request made earlier is offered again, which keeps its turn, unless another call was told of it: it then stays held |
| `acquire`, `claim` or `wait_for_turn` cancelled by the harness, or `acquire` timed out | A permit granted to nobody else is released, or offered again when the request is still wanted; a request that no other call relies on is cancelled, except by `wait_for_turn`, which leaves it in its place |
| Agent process crashes | Tracked permit auto-releases on confirmed process death; untracked reclaims after lease expiry |
| Harness gone without stopping its MCP server | The server exits when its stdin ends. With a `run_with_permit` job still running, it stops its heartbeats and its waits at once, and exits once the command of the job has exited and its permit is released, or left to the daemon with the background processes that hold it (when the output goes through pipes, once nothing writes to them any more). Killed before that, it leaves the job running, and the daemon releases the permit when the job ends. Untracked permits end with their lease, queued requests keep their place until they expire, and the server gives back a permit obtained by a call still under way when its stdin ended |
| Background job outlives the tool call | pgid tracking retains the permit until the whole group exits |
| Daemon crash/restart | Auto-respawn on next connect; journal reconciliation of held permits (conservative: dead ⇒ released, alive ⇒ kept); queued/offered requests re-queued FIFO with same ids, offered entries re-offered with fresh tokens; paused ones stay paused |
| Session over with requests waiting | Cancelled at once where the harness tells (Claude Code, OpenCode, Hermes for the sessions it finalizes); elsewhere the offer expires and the paused request is cancelled after 1 hour |
| Damaged `config.json` / `journal.json` / `learnt.json` | Kept as `<file>.corrupt`; the daemon starts on defaults / without the lost entries / without the forecasts, and says so in `status`, `doctor` and `daemon.log` |
| Several daemons started at once, or over what a crash left | `daemon.lock` lets one serve; the others exit without touching the sockets or the state files |
| State dir not writable, disk full | No daemon can start, and the client says why at once. A running one keeps serving from memory; `status` reports the failed write until one succeeds; `configure` fails and changes nothing |
| Daemon unreachable when an MCP session opens | The MCP server starts anyway; tool calls that need the daemon return an error naming the cause, and connect by themselves once the daemon is up |
| Stale/forged token | Opaque tokens; a claim that names another agent than the owner is `denied`; expired offers rejected with a precise error |
| Forgotten release | start deadline (claimed), process death (tracked), lease expiry (untracked), plus human `recover force-release` |
| PID reuse | `/proc` start-time comparison |
| Config change while offers outstanding | Capacity increase admits queued agents immediately; capacity decrease lets holders finish and delays new admissions; outstanding offers keep their reservations |
| Duplicate claims/releases | Idempotent or precise `stale_token`/`offer_expired` errors, never double effects |

### Runtime copies and restarts

`daemon.json` records the daemon's package root and version, and
`runtimes.json` the copies seen via the handshake (#52) on the main socket.
Both carry a `formatVersion`; the daemon, `doctor` and the plugin launchers
take no path from a file without one, which an earlier version wrote.

When a strictly newer client connects, the daemon looks for code at least as
new as the version the client announces, in this order:

1. its own argv, when the copy that argv names has been updated in place;
2. the first host-wide `load-lock` install on the daemon's PATH that is new
   enough and ships `dist/core/daemon-main.js`. Entries that depend on where
   the daemon was launched from are skipped: relative ones, and
   `node_modules/.bin` directories (a project's, or npx's cache).

It respawns onto the first that qualifies. When none does, it keeps running
and `doctor` shows the skew; `load-lock service restart` from the newer copy
moves the daemon onto that copy. The envelope's `clientRoot` is recorded as a
known copy and is **never executed by the daemon**: only the host's own files
decide what it runs. The `LOAD_LOCK_RESTARTED_FOR` marker, set to the version
respawned onto, keeps a restart from repeating.

### Sockets and what each is trusted for

| Socket | For | `clientVersion` / `clientRoot` |
| --- | --- | --- |
| `<state dir>/daemon.sock` | clients on the host | used for the restart check and `runtimes.json` |
| `<state dir>/sandbox/daemon.sock` | sandboxed clients | ignored |

```
<state dir>/
  daemon.sock      main socket
  config.json  journal.json  learnt.json  daemon.json  runtimes.json  daemon.log
  daemon.lock      held by the running daemon
  jobs/            output of the jobs of run_with_permit
  sandbox/
    daemon.sock    sandbox socket, alone in its directory
```

Both are served by the same daemon and share one budget. The sandbox socket
has a directory of its own so that a sandbox can be granted that directory,
and nothing else: the state files next to the main socket are host-only. A
grant is made on the directory rather than on the socket
file because the socket's inode changes at each daemon start; the daemon never
removes the directory, so mounts on it stay valid.

Both sockets and all the files are the user's alone (`0600`, directories
`0700`; `src/shared/permissions.ts`). A socket takes its mode from the umask
set while it is bound: it is never open to others, and no `chmod` goes through
a path that a sandbox can replace.
`LOAD_LOCK_SOCKET_MODE=0660` lets the group reach the sandbox socket, and
neither the main one, whose clients are trusted, nor the files.

The rule these follow: nothing sent through the sandbox socket, and nothing a
sandbox can write, decides which file the host executes or which process it
signals. `service stop` accordingly signals only the pid the answering daemon
gives in `hello` or, when the socket is gone, the process `daemon.lock` names if
its start time matches. `daemon.json` tells where to ask a daemon that takes no
lock (1.7.4 and earlier): the pid it gives counts only if that daemon answers
with the same one.

A sandbox socket that cannot be opened (a path over the Unix-socket length
limit, for instance) is recorded in `daemon.json`, shown by `doctor`, and
leaves the main socket serving. Windows has no sandbox socket: no sandbox
recipe uses its named pipe.

## Package entry points

What the package exports is frozen: an entry listed here stays under the same
name, since configs, adapters and installed copies resolve them. Any other
path is internal, and importing it is refused. `src/test/package.test.ts`
compares this list with `package.json` and with what is packed.

| Specifier | What it is |
|---|---|
| `@aron98/load-lock` | the OpenCode plugin |
| `@aron98/load-lock/tui` | the OpenCode TUI panel |
| `@aron98/load-lock/shared/client`, `@aron98/load-lock/shared/client.js` | the client of the daemon |
| `@aron98/load-lock/shared/protocol`, `@aron98/load-lock/shared/protocol.js` | the wire types |
| `@aron98/load-lock/policy/text`, `@aron98/load-lock/policy/text.js` | the policy texts |
| `@aron98/load-lock/mcp/server`, `@aron98/load-lock/mcp/server.js` | the MCP server |
| `@aron98/load-lock/core/daemon`, `@aron98/load-lock/core/daemon.js` | the daemon, to run in-process |
| `@aron98/load-lock/dist/core/daemon-main.js` | the daemon's executable |
| `@aron98/load-lock/dist/cli/main.js` | the `load-lock` executable |
| `@aron98/load-lock/dist/mcp/main.js` | the `load-lock-mcp` executable |
| `@aron98/load-lock/dist/adapters/opencode/plugin.js` | the OpenCode plugin, by its file |
| `@aron98/load-lock/dist/adapters/opencode/tui.js` | the OpenCode TUI panel, by its file |
| `@aron98/load-lock/dist/shared/client.js` | the client, by its file |

## Extension points

The protocol carries weights (a request may ask for >1 units of capacity, with
`--weight` or the `weight` of the `acquire` tool; admission is FIFO with head-of-line blocking; a weight above the
pool's capacity is refused, except 1 in a pool of capacity 0, which queues; the auto mode does not add them up) and
multiple pools, each a budget of its own; the machine uses one pool by default.
Adding a second budget (e.g. `network`) is configuration, not code: `configure`
with `create: true`. An op key names one request of an agent, whatever the pool:
`acquire` for another pool while it is live is `invalid`.

The read-only status surface also extends without protocol changes: the
`status` + `events` (cursor and epoch) + `watch` + `inspect` methods are enough
to build live viewers. `load-lock dashboard` (alias `top`) and the OpenCode TUI panel
(`src/dashboard/`) are exactly that — pure view-model shaping over the
library client (`./shared/client`), never CLI-output scraping, and never
acquiring a permit or starting a daemon themselves. Any future harness UI can reuse the same
`src/dashboard/` pipeline.
