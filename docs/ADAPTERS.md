# Writing a harness adapter for load-lock

load-lock ships first-class support for OpenCode, Claude Code, Codex CLI and
Hermes Agent, plus a generic MCP fallback that works with any MCP-capable harness. This
guide is for anyone adding support for a *new* harness. The published
package exports the client, the wire types, the policy texts and the MCP server
(the full list: "Package entry points" in ARCHITECTURE.md):

```ts
import { LLClient, withClient } from "@aron98/load-lock/shared/client";
import type * as P from "@aron98/load-lock/shared/protocol";
import { POLICY_BRIEF } from "@aron98/load-lock/policy/text";
import { buildServer } from "@aron98/load-lock/mcp/server";
```

`src/shared/client.ts` and `src/shared/protocol.ts`, named below, are among
them. A helper of any other file under `src/` is internal: it serves the
adapters of this repository. Elsewhere, follow what it does through
`LLClient.request`, or let the CLI do it.

## What a good adapter provides (in priority order)

1. **Tools** — the agent must be able to call acquire / claim / release /
   cancel / pending / status / inspect_machine / get_config / configure, and
   ideally the lifecycle helpers (run_with_permit / job_status / attach_pid /
   mark_started).
2. **Policy at session start** — inject `POLICY_BRIEF` where the harness
   puts per-session instructions, and re-inject after context compaction if
   the harness supports it. This is the part agents actually follow; tools
   without teaching get ignored.
3. **Idle wakeup (if the harness allows it)** — when the daemon emits an
   `offered` event for your session, deliver it to the agent at a safe
   point (execution boundary), including the claim token and expiry, in
   fixed words: name the request by its id, never by its reason, op key or
   label, which another agent may have written. Never interrupt an in-flight
   tool call.
4. **Heartbeats** — every ~30s while the session is alive, so
   `mark_started` (untracked) permits aren't reclaimed while the agent is
   merely quiet. Renew every agent id the adapter took a permit as, not only
   its default one, and stop when the harness is gone, or the session where
   the harness tells. Never start a daemon for a heartbeat: skip it when none
   runs (`spawnDaemon: false`, or `load-lock heartbeat`, with
   `LOAD_LOCK_NO_SPAWN=1` for older CLIs). A daemon that starts gives the
   untracked permits a fresh lease. The same goes for the policy at session
   start and after a compaction, a status shown at each model call, the cleanup
   at the end of a session, the start of an MCP server and a dashboard: a daemon
   stopped on purpose stays so until a tool call or a command.

Pick the tier your harness allows:

## Tier 1 — native plugin (best)

For harnesses with an in-process extension API (this is what the OpenCode
adapter does — see `src/adapters/opencode/plugin.ts` as the worked example).
The tools themselves (names, descriptions, parameters, handlers) are defined
once, in `src/tools/table.ts`: the MCP server and the OpenCode plugin register
that table, and each brings its session identity, its wakeups and its
rendering. Add or change a tool there; `src/test/hermes-plugin.test.ts` holds
the Python copy of the Hermes plugin to the same names and parameters.

- One module-level `LLClient` (it auto-spawns the daemon on the first tool call; a
  machine typically runs one client per plugin host).
- Register tools that translate your harness's tool-call format into
  `client.request(...)`: in this repository, the shared table, with a
  `ToolHost` per call. Give the agent a stable identity (harness session
  id) and pass the session's cwd at acquire time.
- Subscribe `client.watch("*", onEvent, { spawnDaemon: false })` and route `offered` events to the owning
  session via the harness's wake/synthetic-message API. One call is enough:
  `LLClient` subscribes as soon as a tool call has started the daemon, and
  until `close()` it reconnects by itself after a daemon restart,
  subscribes again and delivers the events it missed. Those carry no
  `offerToken` with `"*"`: `standingOffer` (`src/shared/offers.ts`) looks the
  offer up, and tells one that no longer stands.
  A client of your own must do the same: `watch` ends with its connection, so
  send it again on each new one, then pull `events` from your cursor and epoch.
- Inject `POLICY_BRIEF` on session start and after every compaction, followed by
  `heavyCommandsBrief(cwd)` (`src/shared/heavy-commands.ts`), what the repository
  of the session declares as heavy, or nothing.
- When the harness tells that a session is over, cancel what it still waits
  for: `cancelWaiting` (`src/shared/cancel-waiting.ts`). A request it made under
  another agent id may be shared: name the `session` in its `acquire` and
  `rejoin`, then send `cancel` with `endedSession`, which `cancelWaiting` does
  for the requests it is given.
- For heavy work, implement a `run_with_permit` helper following the
  lifecycle contract below — or teach agents to use the CLI
  (`load-lock run --permit ... -- <cmd>`), which already implements it.

## Tier 2 — hooks + MCP

For harnesses with lifecycle hooks but no in-process API (Claude Code and
Codex CLI use this): keep the stock MCP server (`load-lock-mcp` binary,
`load-lock mcp`, or `node .../dist/mcp/main.js`) for tools, and add hook handlers that shell out
to the CLI:

- `load-lock hook <harness> session-start` → prints `POLICY_BRIEF`,
  the heavy commands the repository of `cwd` declares and the
  machine summary for context injection (register for post-compaction too,
  if the harness has a compact matcher).
- `load-lock hook <harness> stop` → checks the offers of the
  session (by cwd when the harness gives no session id) and, if one
  exists, prints the harness's "continue the session" JSON with the claim
  token. Honors any stop-loop flags the harness provides.
- `load-lock hook <harness> check-command` (Claude Code, Codex, Hermes) → before a shell command, prints the refusal
  or the reminder when it is heavy and the session has no permit for it, and
  nothing otherwise. OpenCode calls `checkCommand` (`src/shared/command-check.ts`) in its own process.
- See `src/cli/hook.ts` for the implementation pattern and
  `src/cli/harnesses/` for the config-writing/installer pattern: one
  descriptor per harness, made of parts (MCP server, hooks, marked section,
  rule file) that `install`, `uninstall`, `setup` and `doctor` share.

## Tier 3 — MCP only

Register the MCP server with the harness and put a short policy section in
whatever global instructions file the harness reads (GEMINI.md / rules /
hints...). Offers are surfaced in every tool result (tool-boundary
delivery), so correctness is preserved; what you lose is idle wakeup —
steer agents to `wait_for_turn` (bounded blocking sleep that auto-claims
and returns a `permit_token`) as the primary idle mechanism, and to
`wait_for_completion` (bounded execution-phase sleep) once a job runs.
Document the remaining gap honestly (see docs/COMPATIBILITY.md).

## Shipped adapter: Hermes Agent (plugins/hermes)

The Hermes plugin is a hybrid: **tier-1-style native plugin** (tools, hooks,
slash command, skill, dashboard tab registered in-process) with **tier-2
transport** (each tool shells out to the local `load-lock` CLI in `--json`
mode instead of speaking the socket protocol from Python). Rationale: one
runtime to keep honest (the CLI already implements the lifecycle contract,
exit-code conventions, and `run`), zero Python dependencies, and the same
daemon either way.

What it registers:

- 19 `load_lock_*` tools (the full MCP surface; `agent_guide` also ships as
  the bundled `load-lock:agent-guide` skill), wrapping the CLI with
  `--agent hermes:<session_id>` derived from handler kwargs. CLI exit codes
  (68 not granted / 69 wait-resolution) map into structured JSON results — tools
  never raise. `ok` is false only for a call that failed: a wait that resolves
  as `paused` or `still_running` is an answer, and so is an `acquire`
  or a wait whose work already runs (69, `granted`).
- A local Python job registry for `run_with_permit` mirroring the MCP
  server's semantics: spawn via `load-lock run --permit ... -- <cmd>`,
  output in a file (`--capture`) so that the job outlives Hermes, or through
  pipes with a CLI that has no such flag, watcher/reaper threads, auto-release on exit,
  `job_status` / `job_stop` / `wait_for_completion(job_id)`. A command that was
  refused is told from one that ran by the `--status-file` of `load-lock run`,
  or by the text of the refusal when the CLI has no such flag, and the three
  tools answer it alike, `state: failed`. `job_stop` kills
  after 5 s the process group the daemon tracks for the permit; when the run has
  exited and the daemon does not answer in time, it says that it cannot tell yet
  whether processes are left, and to call again. A run stopped
  before its command started leaves its permit, which the plugin then releases;
  `wait_for_completion(job_id)` waits, within its own timeout, until the daemon
  has seen the end of the processes of a job.
- `pre_llm_call` hook injecting `POLICY_BRIEF` on the first turn and
  re-injecting after compaction (the `post_compaction` hook on 0.23+,
  with a shrinking-history heuristic as the fallback for older builds),
  plus the heavy commands the repository of the session declares, as
  `load-lock hook hermes heavy-commands` prints them (a CLI up to 1.7.4 prints
  nothing), and a best-effort machine status line, or that no daemon runs.
- `on_session_finalize` cancelling the session's waiting requests (those it
  made under another `agent_id` with `load-lock cancel --ended-session`), and a
  background heartbeat thread (every 15 s) so the untracked permits of an
  open session aren't reclaimed. Hermes finalizes no cron run, and not every
  subagent: a permit is renewed for 4 hours at most after the last load-lock
  call of its session. After a restart of Hermes, the thread asks the daemon once
  for the permits a session had marked as started. `on_session_end` is not used: Hermes calls it at the
  end of every turn.
- `pre_tool_call` giving `run_with_permit` the `terminal` tool's
  dangerous-command gate: a command Hermes's detector flags is escalated
  to the human-approval gate via the `approve` directive. It also blocks a heavy command of
  the `terminal` tool that has no permit, as `load-lock hook hermes check-command`
  judges it, and `transform_tool_result` adds the reminder of the setting `remind` to the
  result. Hermes blocks a tool whose hook fails or takes 30 s, so this check catches
  every failure and lasts a few seconds at most.
- A read-only dashboard tab (`dashboard/`): API routes shell out to
  `status` / `inspect` / `events --since`, the frontend polls them. They start
  no daemon: the tab and the pane say that it is not running.
- A desktop half (`desktop/plugin.js`, Hermes Desktop 0.23+): a Load Lock
  tiling pane on the workspace's right edge, an `LL used/total` status-bar
  chip (red when a pool is over its capacity, `LL offline` on a failure), and a command-palette row — all fed by the
  same routes through `ctx.rest`. Polling (2s) stays the source of truth;
  the backend additionally tails `events --follow` and broadcasts
  `plugin.load-lock.state.changed` (0.23+ plugin events) so an attached
  Desktop invalidates instantly.

Runtime resolution, looked up again when the copy in use is gone:
`load_lock_command` setting → `load-lock` on PATH (version-checked) →
newest state-dir copy → optional pinned `npx` fallback (`auto_install`,
off by default).

Known gap, documented honestly: Hermes has no idle-wakeup/synthetic
message hook, so offers are surfaced tool-boundary only (`pending`, in the
results of the tools that act on a request or a permit, `decline` excepted)
and agents are steered to `wait_for_turn` — the same
baseline as tier 3. `docs/COMPATIBILITY.md` labels it live-verified
against Hermes 0.23.0 (agent tools also verified on 0.19.0).

## Protocol quick reference

Wire protocol: NDJSON over a Unix domain socket (named pipe on Windows);
`LLClient` handles
framing, timeouts, auto-spawn, and event subscriptions. Methods an adapter
normally touches:

| Method | Purpose |
| --- | --- |
| `acquire {pool?, agentId, harness?, agentLabel?, labelPrefix?, cwd?, opKey, reason, weight?, waitMs?, subscribeIfBusy?, session?, unnamed?, job?}` | grant / queue, or `denied` with a null entry when `subscribeIfBusy` is false and there is no capacity or others wait for it (idempotent per agent+opKey, and `invalid` when the live request is in another pool; `counted: true` when the daemon takes `givenUp`, see below). A blocked call ends when its client disconnects, and the request stays queued, unless `unnamed: true` said that nobody can name its `opKey` again: it is then cancelled, answered or not, when no other call relies on it (daemons up to 1.7.4 ignore the field); one cancelled meanwhile answers `wrong_state`; labelPrefix composes `prefix:label` holder labels for sandboxed clients (env `LOAD_LOCK_LABEL_PREFIX` is injected by the shared client). Free text is stored bounded and cleaned: compare requests by `requestId`, not by the `opKey` sent. A `queued` answer, of `rejoin` too, has `ahead: {usualHoldMs, heldForMs}` when permits of the operation of a holder have ended before: the median hold of the operation expected to end first, and how long that permit has been held. It is an estimate. A queued entry, here and in `rejoin`, `pending` and `status`, has `expectedStart: {at, confidence, atLeast?, overdue?}` when something is known of the work ahead (daemons up to 1.7.4 never send it): when it should start, in epoch ms, with `atLeast` when that is the earliest only, and `overdue` when what it waits for has passed its usual duration. In a pool whose mode is `auto`, a queued entry has `waitsFor: {for: "job"\|"machine", why}` in the same answers, `why` being a sentence to show as it is. `job` is what the command to run is recognised as, made by the client with `jobOf` (`src/shared/recognise.ts`): never send the command itself. In a pool whose mode is `auto`, a repeated `acquire` whose `job` does not fit beside the others is `wrong_state` once the request is offered or granted: it keeps its turn and the job it had |
| `end_wait {callId}` | ends the wait of the `acquire` sent on this connection in the message of that `id`: it is answered at once, `queued`, even when the request has just been offered: the offer is not claimed for it. Unknown to daemons up to 1.7.4 |
| `claim {offerToken, agentId?, harness?}` | offer → permit (before starting heavy work). For an offer that ended: `offer_expired` when it expired or was declined, `wrong_state` when the request was cancelled, and `details.cause` says which (`expired`, `declined`, `cancelled`); send the `agentId` given to `acquire`: another one is refused with `denied`. `harness`: only when the harness process runs one session, see "Ownership" in ARCHITECTURE |
| `release {permitToken, outcome?, reason?, givenUp?, session?, unused?, exitCode?}` | `outcome` (`success` or `failure`, any text is accepted) and `reason` are the `outcome` and the `detail` of the `released` event, cleaned and bounded; daemons up to 1.7.4 ignore them. Idempotent: `releasedNow` is false for a permit that had already ended, and `entry.endCause` says how (`released`, `job_ended`, `start_deadline`, `lease_expired`, `admin`). `unused: true`: no work started under the permit, which `stats` leaves out, as one `givenUp`. `exitCode`: that of the command, for `stats`. Daemons up to 1.7.4 ignore both |
| `cancel {requestId, agentId?, harness?, admin?, givenUp?, session?, endedSession?}` / `rejoin {requestId, agentId?, harness?, session?}` / `decline {offerToken}` | queue hygiene; `agentId` and `harness` as for `claim`, `admin` skips that check and force-releases a held permit |
| `pending {agentId, harness?}` | the caller's offers/queue/holds (attach to every tool result) |
| `status {pool?, jobs?}` / `inspect` / `get_config` / `configure {expectedVersion, changes, reason, author}` | state + versioned CAS config. In `changes.pools`, `{capacity, create: true}` makes a pool, named with letters, digits, `.`, `_` and `-`, 64 characters at most, `{remove: true}` removes one, and an unknown name without `create` is `invalid`. `mode: "fixed"\|"auto"` goes with `capacity`, or alone for a pool that exists; daemons up to 1.7.4 refuse it. A pool whose mode is `auto` has `mode` in `status`, and `unmeasured`, a reason, while its capacity applies all the same; with `jobs: true` it also has `budget: {memoryBytes, machineMemoryBytes, cores, machineCores}`, what is set aside for its jobs, its queued entries have their `forecast`, and `running.aboveForecast` flags a job that uses more memory than its forecast. `jobs: true` gives each holder whose work has started a `running`: `{id?, name, project, directory?, forecast?, uses?}`, its job, what it is expected to need and what it uses now (`{cores, memoryBytes, highestMemoryBytes, memory}`). It is for what a person reads: do not ask for it in a tool of an agent. Ignored on the sandbox socket and by daemons up to 1.7.4. A holder that was made to give way for want of CPU has `lowered`: `{how: "cpu_weight"\|"nice"\|"priority_class", since, until?}`, `until` once it was given back what it had; the events `lowered` and `priority_restored` go to its agent |
| `stats` | `{since, operations, agents, kept, footprints}`: count, median and longest wait and hold of the permits that ended since the daemon started, by operation and by agent, reclaimed ones apart. An operation also has a `footprint` (`{count, medianCores, highestMemoryBytes, latest}`, `latest` being the last job: `{cores, cpuMs, sampledMs, memoryBytes, memory, durationMs, exitCode?, alone}`) when jobs of it were sampled; `footprints` (`{on, supported, failure?}`) says whether the daemon samples them, whether its platform allows it, and why its last sample failed. Both are absent from older daemons. `jobs`, absent on the sandbox socket and from daemons up to 1.7.4, is what was learnt of each job (`LearntJob` in `src/shared/protocol.ts`), for what a person reads. Unknown to daemons up to 1.7.4 |
| `explain_job {id?, job?}` / `keep_apart {job}` / `forget_job {id?, job?, all?}` | what was learnt of a job, named by the start of its id or as `recogniseJob` gives it: `{learnt?, history, forecast?}`; its variant learnt apart from now on: `{learnt, apartNow}`; its removal, from the disk too: `{forgotten}`. `not_found` for a job that never ran, `denied` on the sandbox socket. Unknown to daemons up to 1.7.4 |
| `permit_info {permitToken}` | read-only `{held, startable, requestId?, phase?}`: whether `start_job` would accept the permit |
| `start_job {permitToken, pid, pgid?, job?}` | atomic permit↔process association (tracked); `job` replaces that of the request. Returns `{entry, warning?}`: `warning`, a sentence to show to the agent as it is, says that in a pool whose mode is `auto` this command, not the one the permit was given for, does not fit beside the other jobs; it runs all the same. Daemons up to 1.7.4 never send it |
| `attach_pid {permitToken, pid, ignorePgids?, holdsCaller?, job?}` | same for a process that already runs; the daemon resolves its process group. `holdsCaller: false` tells that you do not run under that pid: without it, the job is never lowered. Send the groups that outlive the job (the harness's, your server's) in `ignorePgids`: a pid in one of them, in the group of a shell still open that started it, or sent without the field, is tracked alone. Returns `{entry, tracks: "process_group"\|"pid", note?, warning?}`, `warning` as for `start_job`; daemons that return no `tracks` track the pid alone |
| `mark_started {permitToken}` | untracked lease fallback |
| `job_stopping {permitToken}` | the job of the permit is about to be stopped: its run then teaches nothing of what the job needs. Unknown to daemons up to 1.7.4, which learn nothing |
| `command_exited {permitToken, exitCode}` | the command has exited, and processes that it left still hold the permit, which the daemon will release: what it learns of the run then rests on this exit code. Unknown to daemons up to 1.7.4 |
| `heartbeat {agentId, harness?}` | keep untracked leases alive |
| `wait_for_completion {requestId, timeoutMs?}` | held until the tracked job ends or `timeoutMs` (0, the default: answers at once): `{state, cause?, permitReleased?, durationMs?, waitedMs, nextAction, detail?}`. On `cause: "daemon_stopping"`, ask the next daemon |
| `watch {agentId?}` / `events {sinceEventId?, epoch?, agentId?, limit?}` | push/pull event streams (see below), of one agent or, without `agentId`, of all |
| `offers_for_cwd {cwd}` | the offers of any agent whose request has this cwd, for hook scripts without session identity; compared as written, so ask for the path with its links resolved too |
| `hook_once {harness, sessionId, event, occurrence?, ttlMs?, hold?}` | hook dedupe: `{first}` is true only for the first caller per key; keys expire (TTL, default 60s) or, with `hold`, live as long as the connection; in-memory only |

An `acquire` that its caller gave up (timeout, or the `signal` option of
`LLClient.request`), or a `claim` that was aborted, may still be answered. The
client ends the wait of the `acquire` with `end_wait`, so that nothing is
claimed for it any more, then sends back what the late answer brought, with
`givenUp: true`: `release` for the permit of an `acquire` or a `claim`, `cancel`
for a request that `acquire` left waiting. The daemon counts the calls told of each request and decides: a permit another call
was told of stays held, one that nobody has any more is released, or offered
again when the request is still wanted; a request is cancelled only when no
other call relies on it. Send it once per call given up, and for an `acquire`
only when its answer has `counted`: older daemons would release or cancel
whoever else uses it. When the `acquire` named a `session`, name it again: a call
of a session is taken back once, however often it is given up, so a `session` of
its own lets a caller that lost the connection give its call up safely. That is
how `load-lock run --op-key` gives up.

`cancel` with `endedSession` takes back all the calls that `acquire` and
`rejoin` made for that session, and cancels the request when no other call
relies on it; a permit is left as it is. The same rule holds: only after an
answer that has `counted`. `load-lock acquire` and `rejoin` read the session
from `LOAD_LOCK_SESSION`, which older copies ignore; `load-lock help cancel`
names `--ended-session` in those that take it.

To get the `pending` of the agent asking in any result, name that agent beside
`params`: `{id, method, params, agentId}`, the `agentId` option
of `LLClient.request`. Without it, only a result that concerns an agent has a
`pending`, that agent's; daemons that do not know the field do the same. `withOffers` and
`requestWithOffers` (`src/shared/offers.ts`) turn it into the `offers` list of
a tool result.

Decide on codes, never on a text: `message`, `detail` and `nextAction` are for
people and agents, and their wording changes. A method the daemon does not have
is refused with the code `unknown_method`. The daemons up to 1.7.4 answer
`invalid` with a message that contains `unknown method`, and send neither
`endCause` nor `cause`; `isUnknownMethod` (`src/shared/protocol.ts`) and
`endCauseOf` (`src/shared/completion.ts`) hold these fallbacks. `hello` gives the
`protocolVersion`, raised only for a change that is not additive: a difference
is shown by `load-lock doctor` and `service status`, and refuses nothing.

The same words name the same things everywhere:

| Word | Is |
| --- | --- |
| `granted` | the `state` of a result that gives a permit: `acquire`, `claim` (the daemons up to 1.7.4 send no `state` there), `wait_for_turn` |
| `held` | the `state` of an entry that has a permit |
| `claimed`, `running_tracked`, `running_untracked` | the `phase` of a held entry; `claimed`: its work has not started, whether it came from an offer or at once. The event `claimed` is for an offer only, `granted` for a permit given at once |
| `aborted` | the `state` of a wait its caller interrupted, for a turn or a job; what it waited for is untouched |
| `released` | the `state` of an entry whose permit ended, however it did |
| `entry.endCause`, also on the entry of the event | how the permit ended: `released` by its owner, `job_ended`, `start_deadline`, `lease_expired`, `admin` (force-released) |
| `cause` of a completion | the same, plus `stopped` (by `job_stop`) and `daemon_stopping` (the wait ended with its daemon; the job is untouched) |
| `phaseAgeMs` (`admin_list`) | how long the permit has been held, whatever its phase |
| `maxTurnWaitMs` | the longest a single `wait_for_turn` call lasts, or a `wait_for_completion` on a `request_id`; one on a `job_id` is not capped |
| `watch_started` | the push that opens a `watch`: not an event, without id, never in `events` |

Event ids increase from 1 in each daemon. `hello`, `events` and the
`watch_started` push return the daemon's `epoch`: keep it with the last event
id, and send both to resume. When the epoch is not the running daemon's,
`events` starts from its first event; without `epoch`, a restart goes
unnoticed. `limit` keeps the newest events (500 at most, the default), and
`truncated: true` says that some after the cursor were left out. Daemons that
return no `epoch` ignore the one they are sent: take a `latestEventId` below
your cursor for a restart, and pull again from 0.

The daemon checks the params of every request and answers `invalid` with the
field's name on a missing or mistyped one: numbers sent as strings are
refused, not converted. Unknown params are ignored, so newer clients can send
more; unknown keys in `configure`'s `changes` are refused, since they would be
a lost setting. A line over 1 MiB gets an `invalid` error and its connection is
closed.

## Lifecycle contract (the part that must not be improvised)

- TypeScript adapters start jobs with `startJobUnderPermit`
  (`src/shared/run-job.ts`), others through `load-lock run`; both implement
  the rules below.
- Check the permit with `permit_info` *before* spawning, so that nothing runs
  under a token the daemon refuses. `start_job` still decides. An older daemon
  does not know the method (see below): go on without the check.
- A command that cannot start (missing working directory or binary) is an
  error naming the cause, and its permit is released.
- Associate a permit with real execution **atomically**: spawn the job in
  its own process group, then `start_job` with pid+pgid; if association
  fails, kill the group immediately. Register exit listeners *before*
  awaiting the association RPC (a fast-exiting job can otherwise lose its
  release event — this was a real bug here).
- Never release because the shell returned a background-task id; release
  (or auto-release) on actual process-group completion. When processes of the
  group outlive the command, do not send `release`: the daemon's sweep does it.
- Report a job killed by a signal with exit code 128 + the signal's number,
  and name the signal.
- Tell the refusals apart: after `stale_token`, acquire again; after
  `wrong_state` the permit already covers other work, and acquiring again
  returns that same permit.
- Do not auto-release on agent disconnect; that's the whole point of the
  daemon holding ownership.
- Untracked (`mark_started`) permits are only as good as your heartbeats;
  document the tradeoff and steer agents toward tracked paths.

## Testing your adapter

Reuse `src/test/testutil.ts`-style harness spawning (isolated
`LOAD_LOCK_STATE_DIR`/`LOAD_LOCK_SOCKET`, probe the socket, then
`LLClient`), or simply script against the CLI. Concurrency rules to verify:
capacity is never exceeded by held+offered, FIFO order holds, duplicate
acquires are idempotent, and a daemon restart keeps tracked permits
alive. Label your adapter honestly in docs/COMPATIBILITY.md:
implemented / contract-tested / live-verified.
