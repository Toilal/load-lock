/**
 * The tools of load-lock, defined once: the MCP server and the OpenCode plugin
 * register this table, each with its own session identity and rendering. The
 * Hermes plugin holds a Python copy of the names and parameters, compared by
 * src/test/hermes-plugin.test.ts.
 */
import { POLICY_BRIEF } from "../policy/text.js";
import { agentGuideText } from "../shared/agent-guide.js";
import { attachPid } from "../shared/attach-pid.js";
import { CONFIGURE_CHANGES_SCHEMA, toConfigChanges } from "../shared/configure.js";
import { BASH_START } from "../shared/bash-start.js";
import { START_FIRST } from "../shared/completion.js";
import { acquireNextAction, heldNextAction, releaseNote, startWork, waitEstimate, waitsForText } from "../shared/next-action.js";
import { requestWithOffers, withOffers } from "../shared/offers.js";
import type { AcquireResult, EntrySnapshot, HolderAhead, OwnerEntrySnapshot, PendingResult } from "../shared/protocol.js";
import { jobOf } from "../shared/recognise.js";
import { JobStartError, jobStatusResult, type PermitJob, startJobUnderPermit, stopJobResult, unknownJobResult } from "../shared/run-job.js";
import { waitForLocalJob, waitForTrackedJob } from "../shared/wait-completion.js";
import { WaitAbortedError } from "../shared/wait-start.js";
import { waitForTurn, waitForTurnAnswer } from "../shared/wait-turn.js";
import { requestPermit } from "../shared/weight.js";
import { defineTool, type Tool, type ToolHost, ToolRefusedError } from "./tool.js";

const text = (description: string) => ({ type: "string", description }) as const;
const requiredText = (description: string) => ({ type: "string", minLength: 1, description }) as const;
const integer = (description: string) => ({ type: "integer", description }) as const;
const flag = (description: string) => ({ type: "boolean", description }) as const;

const ACT_AS = text("The agent_id given to acquire, if any");
const SHOW_OFFERS_OF = text("The agent_id given to acquire, if any: the result shows the offers of that agent");
const PERMIT_TOKEN = requiredText("Permit token from acquire/claim");
const COMMAND = text("The exact command you will run, to recognise the job whatever its op_key; it is neither run nor shown to other agents, and not kept: only a masked name and hashes are. Start it with cd <dir> && when it runs elsewhere than in the directory of your session");
const JOB_ID = requiredText("A job_id from run_with_permit");

interface MaybeAs {
  agent_id?: string;
}

/** Who calls: the agent named in the input, else the session. */
function callerOf(input: MaybeAs, host: ToolHost): { agentId: string; harness?: string } {
  const named = input.agent_id?.trim();
  return named ? { agentId: named } : { agentId: host.agentId, harness: host.harness };
}

const answer = (input: MaybeAs, host: ToolHost, result: Record<string, unknown>, pending?: PendingResult) =>
  withOffers(host.client, callerOf(input, host).agentId, result, pending);

/** The daemon's answer, with the `pending` of the caller, whoever the permit or the request is of. */
const request = (input: MaybeAs, host: ToolHost, method: string, params: Record<string, unknown>) =>
  host.client.request(method, params, { agentId: callerOf(input, host).agentId });

/** The same, for what only the owner of the request may do. */
const requestAs = (input: MaybeAs, host: ToolHost, method: string, params: Record<string, unknown>) =>
  request(input, host, method, { ...params, ...callerOf(input, host) });

const relay = (input: MaybeAs, host: ToolHost, method: string, params: Record<string, unknown>) =>
  requestWithOffers(host.client, callerOf(input, host).agentId, method, params);

const aheadAnswer = (ahead: HolderAhead | undefined) => ahead && { usual_hold_ms: ahead.usualHoldMs, held_for_ms: ahead.heldForMs };

/** Has the adapter renew the lease of the permits of this agent, and know this one as of its session. */
function keepAlive(host: ToolHost, entry?: EntrySnapshot | null): void {
  if (!entry) return;
  host.renewed.add(entry.agentId);
  host.onRequest?.(entry);
}

/** The full guide, or the brief in a copy that ships without docs/. */
export function guideOrBrief(): string {
  try {
    return agentGuideText();
  } catch {
    return POLICY_BRIEF;
  }
}

export const TOOLS: readonly Tool[] = [
  defineTool({
    name: "acquire",
    title: "Acquire heavy-work permit",
    description: `Acquire a machine-wide permit before starting resource-intensive local work (full builds, test suites, big compiles/containers).

Pass a short reason, the command you will run and a stable op_key identifying the pending operation (duplicate acquires for the same op_key and pool return the existing request — do not invent a new key while one is live, unless acquire refuses the command you now give because it does not fit in the turn of the other one). Set wait_ms (default 0, capped at the machine's maxWaitMs) to block briefly for capacity instead of returning queued immediately; keep doing light work while queued. You will receive an offer to claim when capacity frees. Never start heavy work while merely queued.`,
    params: {
      reason: requiredText("Why you need the machine (shown to other agents, e.g. 'cargo test --all in worktree feat-x')"),
      op_key: requiredText("Stable key for the pending operation (idempotency; e.g. 'wt-feat-x/cargo-test')"),
      command: COMMAND,
      agent_id: text("Override agent identity (rarely needed); give the same one to every later call about this request"),
      label_prefix: text("Prefix prepended to your holder label so sandboxed clients are identifiable, e.g. 'omac' -> 'omac:<label>' (or set env LOAD_LOCK_LABEL_PREFIX)"),
      wait_ms: integer("Bounded blocking wait for capacity, clamped by config (default 0)"),
      subscribe_if_busy: flag("false = fail fast instead of queueing (default true)"),
      pool: text("Resource pool (default 'heavy')"),
      weight: {
        type: "integer",
        minimum: 1,
        description:
          "Share of the pool's capacity the work takes: 1 (default) for an ordinary build, 2 for about twice as much, such as a full test suite. Refused above the capacity; a request that exists keeps its own",
      },
    },
    required: ["reason", "op_key"],
    async run(input, host) {
      const asked = {
        pool: input.pool,
        ...callerOf(input, host),
        agentLabel: host.agentLabel,
        labelPrefix: input.label_prefix,
        cwd: host.cwd,
        opKey: input.op_key,
        reason: input.reason,
        waitMs: input.wait_ms,
        session: host.session,
        subscribeIfBusy: input.subscribe_if_busy,
        weight: input.weight,
        job: jobOf(input.command, host.cwd),
      };
      const res: AcquireResult & { pending?: PendingResult } = await requestPermit(host.client, asked, { signal: host.signal });
      keepAlive(host, res.entry);
      if (res.entry) host.onRequest?.(res.entry, res.counted);
      const e: Partial<OwnerEntrySnapshot> = res.entry ?? {};
      const ahead = res.state === "queued" ? res.ahead : undefined;
      return answer(input, host, {
        state: res.state,
        request_id: e.requestId,
        pool: e.pool ?? input.pool ?? "heavy",
        weight: e.weight,
        queue_position: e.position,
        permit_token: e.permitToken,
        start_deadline: e.startDeadline,
        reason: e.reason,
        next_action: acquireNextAction(res, host.inBash),
        waits_for: e.waitsFor && waitsForText(e.waitsFor),
        estimate: res.state === "queued" ? waitEstimate(res) : undefined,
        ahead: aheadAnswer(ahead),
        entry: res.entry,
        pending: res.pending,
      });
    },
  }),

  defineTool({
    name: "claim",
    title: "Claim offered permit",
    description:
      "Claim an offered permit within its claim window (offers expire, default 30s, then capacity passes to the next waiter and your request pauses until you rejoin). Only a successful claim authorizes heavy work. After claiming you MUST begin execution within the start deadline (default 120s) — via run_with_permit (best: full process tracking incl. background jobs), attach_pid, or mark_started — or the permit is reclaimed automatically.",
    params: { offer_token: requiredText("Token from your offer"), agent_id: ACT_AS },
    required: ["offer_token"],
    async run(input, host) {
      const caller = callerOf(input, host);
      const res = await host.client.request("claim", { offerToken: input.offer_token, ...caller }, { agentId: caller.agentId, signal: host.signal });
      keepAlive(host, res.entry);
      const e = res.entry ?? {};
      return answer(
        input,
        host,
        {
          state: "granted",
          request_id: e.requestId,
          permit_token: e.permitToken,
          phase: e.phase,
          start_deadline: e.startDeadline,
          next_action: `Permit claimed. ${startWork(host.inBash)}`,
          entry: res.entry,
        },
        res.pending,
      );
    },
  }),

  defineTool({
    name: "release",
    title: "Release permit",
    description:
      "Release a held permit immediately after the heavy work finishes — success, failure, or termination (idempotent: releasing twice is fine). A permit survives the tool call and session that acquired it; automatic cleanup releases it when a tracked job exits or, for untracked permits, when your adapter stops heartbeating — but do not rely on that: release as soon as the work is done. When the permit had been taken back before (start deadline, lease, force-release), the note says so.",
    params: {
      permit_token: PERMIT_TOKEN,
      outcome: text("How the work ended: 'success' or 'failure', shown in the event log"),
      reason: text("More about how it ended, shown in the event log (e.g. 'tests passed')"),
      agent_id: SHOW_OFFERS_OF,
    },
    required: ["permit_token"],
    async run(input, host) {
      const res = await request(input, host, "release", { permitToken: input.permit_token, outcome: input.outcome, reason: input.reason });
      return answer(
        input,
        host,
        {
          released_now: res.releasedNow,
          request_id: res.entry?.requestId,
          end_cause: res.entry?.endCause,
          note: releaseNote(res, host.inBash),
        },
        res.pending,
      );
    },
  }),

  defineTool({
    name: "cancel",
    title: "Cancel queued request",
    description: "Cancel a queued/offered/paused request you no longer need. Held permits must be released instead.",
    params: { request_id: requiredText("Request to cancel"), agent_id: ACT_AS },
    required: ["request_id"],
    run: async (input, host) => answer(input, host, await requestAs(input, host, "cancel", { requestId: input.request_id })),
  }),

  defineTool({
    name: "decline",
    title: "Decline an offer",
    description: "Explicitly decline an offered permit (e.g. you are mid light-work and will rejoin later). Capacity passes to the next waiter immediately.",
    params: { offer_token: requiredText("Token from the offer you are declining"), agent_id: SHOW_OFFERS_OF },
    required: ["offer_token"],
    run: (input, host) => relay(input, host, "decline", { offerToken: input.offer_token }),
  }),

  defineTool({
    name: "rejoin",
    title: "Rejoin queue after pause",
    description: "Rejoin the FIFO queue after your offer expired or you declined. Paused requests never auto-recycle — rejoining is your explicit choice.",
    params: { request_id: requiredText("Paused request to requeue"), agent_id: ACT_AS },
    required: ["request_id"],
    async run(input, host) {
      const res = await requestAs(input, host, "rejoin", { requestId: input.request_id, session: host.session });
      host.onRequest?.(res.entry, res.counted);
      return answer(
        input,
        host,
        {
          state: res.state,
          request_id: res.entry?.requestId,
          queue_position: res.entry?.position,
          offer_token: res.entry?.offerToken,
          next_action:
            res.state === "offered"
              ? "Capacity was free: you have a new offer — claim(offer_token) now."
              : `Queued at position ${res.entry?.position ?? "?"}; continue light work.`,
          waits_for: res.entry?.waitsFor && waitsForText(res.entry.waitsFor),
          estimate: waitEstimate(res),
          ahead: aheadAnswer(res.ahead),
          entry: res.entry,
        },
        res.pending,
      );
    },
  }),

  defineTool({
    name: "wait_for_turn",
    title: "Sleep until it is your turn",
    description: `Bounded blocking sleep for one of your queued/offered/paused requests: "sleep until it is my turn". Returns a STRUCTURED result on every path — never an error for a normal resolution:
- granted: you hold the permit (permit_token included; auto_claimed: true when this call claimed the offer on your behalf) — follow next_action: start the heavy work now, but never start again work that already runs;
- still_queued: timed out; you are still queued — queue_position, queue_length and holders (who is ahead of you) included; call wait_for_turn again to keep sleeping;
- paused: the offer expired or was declined meanwhile; next_action has rejoin instructions;
- cancelled: the request was cancelled meanwhile;
- reclaimed: the permit was claimed elsewhere, then reclaimed meanwhile; acquire again;
- not_found: the request ended; acquire again — or it belongs to another agent_id, which next_action names;
- aborted: this wait call was aborted/cancelled (harness tool timeout, AbortSignal) — the request keeps its queue position; call again.
Input: request_id (default: your oldest offered, then front-most queued, then oldest paused request), timeout_ms (default 600000, clamped to the machine's maxTurnWaitMs config — get_config shows the cap). timeout_ms 0 = check-only. The wait holds NO permit and NO capacity (it is light work); cancelling this call is safe and never strands anything — you simply stop sleeping and the request keeps its queue position. A daemon restart mid-wait is handled transparently: the request survives it under the same request_id; offer tokens do not.`,
    params: {
      request_id: text("Request to watch (default: your oldest offered/front-most queued/oldest paused request)"),
      timeout_ms: integer("Bounded sleep (ms); default 600000, clamped to the machine's maxTurnWaitMs cap. 0 = check-only."),
      agent_id: ACT_AS,
    },
    async run(input, host) {
      try {
        const r = await waitForTurn({
          client: host.client,
          ...callerOf(input, host),
          requestId: input.request_id,
          timeoutMs: input.timeout_ms,
          signal: host.signal,
          inBash: host.inBash,
        });
        if (r.state === "granted") keepAlive(host, r.entry);
        const result = await answer(input, host, waitForTurnAnswer(r));
        if (r.autoClaimed && host.signal?.aborted) {
          await host.client.request("release", { permitToken: r.entry?.permitToken, givenUp: true });
          throw new WaitAbortedError();
        }
        return result;
      } catch (err) {
        if (!(err instanceof WaitAbortedError)) throw err;
        return answer(input, host, { state: "aborted", detail: "wait cancelled by the harness/caller; the request keeps its queue position" });
      }
    },
  }),

  defineTool({
    name: "pending",
    title: "Your offers/queue/permits",
    description: "List your outstanding offers (claim these NOW — they expire), queue positions, paused and held requests.",
    params: { agent_id: ACT_AS },
    run: (input, host) => host.client.request("pending", callerOf(input, host)),
  }),

  defineTool({
    name: "status",
    title: "Semaphore status",
    description:
      "Machine-wide pool snapshot: capacity, holders, outstanding offers, FIFO queue, paused requests. Check this to see who is building; inspect_machine shows the load of the machine.",
    params: { pool: text("Limit the snapshot to one pool (default: all)"), agent_id: SHOW_OFFERS_OF },
    run: (input, host) => relay(input, host, "status", input.pool ? { pool: input.pool } : {}),
  }),

  defineTool({
    name: "inspect_machine",
    title: "Inspect machine resources",
    description:
      "Honest machine resources: effective CPU cores and memory INCLUDING cgroup/container limits, plus current pressure and a suggested capacity for the heavy pool, a rule of thumb that nothing applies by itself. Do not assume N logical cores = N parallel heavy jobs — quota-limited containers report fewer effective cores.",
    params: { agent_id: SHOW_OFFERS_OF },
    run: (input, host) => relay(input, host, "inspect", {}),
  }),

  defineTool({
    name: "get_config",
    title: "Read config",
    description: "Current config: pools/capacity, offer timeout, heavy-work guidance, and change history with rationale.",
    params: { agent_id: SHOW_OFFERS_OF },
    run: (input, host) => relay(input, host, "get_config", {}),
  }),

  defineTool({
    name: "agent_guide",
    title: "Full agent guide",
    description:
      "The detailed load-lock playbook (same text as `load-lock agent-guide`): heavy-vs-light heuristics, offer claiming, background jobs, configuration and recovery. Read it when the short policy is not enough. No daemon call.",
    params: {},
    run: async () => guideOrBrief(),
  }),

  defineTool({
    name: "configure",
    title: "Update config (CAS)",
    description:
      "Compare-and-swap config update so concurrent agents never silently overwrite each other. Read get_config, pass its version as expected_version, describe changes and a reason. Capacity decreases let current holders finish; increases admit queued requests immediately.",
    params: {
      expected_version: integer("Version from get_config (compare-and-swap)"),
      changes: CONFIGURE_CHANGES_SCHEMA,
      reason: requiredText("Why this change is right for this machine"),
      author: requiredText("Who you are, e.g. 'opencode session abc123'"),
      agent_id: SHOW_OFFERS_OF,
    },
    required: ["expected_version", "changes", "reason", "author"],
    run: async (input, host) =>
      relay(input, host, "configure", {
        expectedVersion: input.expected_version,
        changes: toConfigChanges(input.changes),
        reason: input.reason,
        author: input.author,
      }),
  }),

  defineTool({
    name: "attach_pid",
    title: "Attach pid to permit",
    description:
      "Associate a process you already started (e.g. a harness background task's shell) with your claimed permit. Atomic: fails if the permit was reclaimed. The permit is then released automatically once every process of its process group has exited, background children included. The result's `tracks` says what is watched: `pid` when only that process is, because its group also holds the harness or the shell that started it (no job control), no group is found, or on Windows; the permit is then released when it exits, even if its children still run. A reused pid is told apart by its start time on Linux and macOS. Prefer run_with_permit for full lifecycle ownership.",
    params: { permit_token: PERMIT_TOKEN, pid: { type: "integer", minimum: 1, description: "Process id to attach" }, command: text("The command of the process, when it is not the one given to acquire, with the same cd <dir> && when needed"), agent_id: SHOW_OFFERS_OF },
    required: ["permit_token", "pid"],
    async run(input, host) {
      const client = { request: (method: string, params: Record<string, unknown>) => request(input, host, method, params) };
      return answer(input, host, await attachPid(client, input.permit_token, input.pid, host.outlivingGroups(), jobOf(input.command, host.cwd)));
    },
  }),

  defineTool({
    name: "mark_started",
    title: "Mark execution started (untracked)",
    description:
      "Tell load-lock that the heavy work starts when you cannot associate a process (no run_with_permit, no attach_pid). Call it right before a command that blocks you: called after it, the start deadline may have passed. The permit then runs on a heartbeat lease: your load-lock adapter heartbeats automatically while your session lives; if your agent dies, the lease reclaims the permit. WEAKER GUARANTEE: if your process survives your dead session, another heavy job may overlap it. Prefer run_with_permit whenever possible.",
    params: { permit_token: PERMIT_TOKEN, agent_id: SHOW_OFFERS_OF },
    required: ["permit_token"],
    async run(input, host) {
      const res = await request(input, host, "mark_started", { permitToken: input.permit_token });
      keepAlive(host, res.entry);
      return answer(input, host, res);
    },
  }),

  defineTool({
    name: "run_with_permit",
    title: "Run heavy command under permit",
    description:
      "Run the heavy command you hold a permit for, with full lifecycle ownership: spawns the command in its own process group, atomically associates it with your claimed permit, returns a job_id immediately (background execution — do NOT release the permit merely because this returned), and auto-releases the permit when the job exits (success, failure, or kill), or, when the command leaves background processes, once they end too. Survives this tool call and your session: if the process serving this tool dies, the daemon still watches the job's process group. Set wait:true to sleep through execution in this one call (bounded by wait_timeout_ms; returns still_running on timeout — re-call), otherwise sleep via wait_for_completion(job_id) and quick-check via job_status. Its output goes to a file: a script writes to stderr with >&2, since > /dev/stderr or > /dev/stdout empties that file first. Runs any shell command as your user: approving this tool is approving a shell.",
    params: {
      permit_token: PERMIT_TOKEN,
      command: requiredText("Shell command to run (the heavy work you acquired the permit for — do not pass unrelated light commands)"),
      cwd: text("Working directory (default: the one of your session)"),
      wait: flag("true = sleep through execution in this one call: wake promptly when the job finishes (bounded by wait_timeout_ms), returning exit code + output tail"),
      wait_timeout_ms: integer("Bounded sleep for wait:true (ms); default 600000. Returns still_running (a checkpoint) on timeout — call wait_for_completion again."),
      agent_id: SHOW_OFFERS_OF,
    },
    required: ["permit_token", "command"],
    async run(input, host) {
      let job: PermitJob;
      try {
        const start = startJobUnderPermit(host.client, input.permit_token, input.command, { cwd: input.cwd || host.cwd });
        host.onJobStart?.(start);
        job = await start;
      } catch (err) {
        if (!(err instanceof JobStartError)) throw err;
        throw new ToolRefusedError({ ...(await answer(input, host, {})), error: err.message });
      }
      host.jobs.set(job.id, job);
      const started = { job_id: job.id, pid: job.pid, pgid: job.pid, warning: job.warning };
      if (!input.wait) {
        return answer(input, host, {
          ...started,
          state: "running",
          note: "Background job started under permit. Do NOT release the permit manually — it auto-releases when the job exits. Sleep through the execution with wait_for_completion(job_id); job_status(job_id) for a quick check; job_stop(job_id) to terminate.",
        });
      }
      const r = await waitForLocalJob(job, { timeoutMs: input.wait_timeout_ms, signal: host.signal });
      return answer(input, host, {
        ...started,
        command: job.command,
        state: r.state,
        cause: r.cause,
        exit_code: r.exitCode,
        signal: r.signal,
        output_tail: r.outputTail,
        duration_ms: r.durationMs,
        permit_released: r.permitReleased,
        waited_ms: r.waitedMs,
        next_action: r.nextAction,
        detail: r.detail,
      });
    },
  }),

  defineTool({
    name: "job_status",
    title: "Job status",
    description:
      "Quick check of a job started with run_with_permit (to wait for its end, use wait_for_completion): running/exited, exit code (128 + the signal's number when a signal killed it), recent output. The permit auto-releases when the job and its background processes have ended.",
    params: { job_id: JOB_ID, agent_id: SHOW_OFFERS_OF },
    required: ["job_id"],
    async run(input, host) {
      const job = host.jobs.get(input.job_id);
      return answer(input, host, job ? await jobStatusResult(job) : unknownJobResult(input.job_id));
    },
  }),

  defineTool({
    name: "job_stop",
    title: "Stop job",
    description:
      "Terminate a job started with run_with_permit (SIGTERM to its process group, escalating to SIGKILL), or the background processes it left. stopping is false when nothing of it runs any more. The permit auto-releases once it ends.",
    params: { job_id: JOB_ID, agent_id: SHOW_OFFERS_OF },
    required: ["job_id"],
    async run(input, host) {
      const job = host.jobs.get(input.job_id);
      return answer(input, host, job ? await stopJobResult(job) : unknownJobResult(input.job_id));
    },
  }),

  defineTool({
    name: "wait_for_completion",
    title: "Sleep until the job finishes",
    description: `Bounded blocking sleep for the EXECUTION phase — "sleep honestly until my heavy job finishes", replacing sleep-and-poll cycles. Two mechanisms, selected by identifier:
- job_id of a run_with_permit job (adapter-parented): resolves on the child's exact exit event — no polling, prompt wake, exact exit code + output tail;
- request_id of any daemon-tracked permit (attach_pid etc.): the daemon holds the wait and wakes it when its liveness sweep observes the process gone (worst-case promptness: one sweep interval, default 5s, or two when what ran the job was killed; the permit is released BEFORE you are woken).
Returns a STRUCTURED result on every path — never an error for a normal resolution:
- finished: exit_code, output_tail, duration_ms, permit_released — the command is done, the permit is (being) freed; permit_released false with background processes still running: next_action says how to wait for them;
- still_running: timed out mid-execution — a checkpoint; call wait_for_completion again (long jobs = a handful of long sleeps, not a poll loop);
- aborted: this wait call was aborted/cancelled (harness tool timeout, AbortSignal) — the job is UNTOUCHED; call again;
- job_unknown: no such job/request, or the permit was reclaimed/expired meanwhile;
- stopped_by_request: the job was stopped by job_stop (cause "stopped"), or its permit was force-released by an admin (cause "admin").
cause says how the job or its permit ended: job_ended, released, stopped, admin, start_deadline or lease_expired. With job_unknown, daemon_stopping means that the daemon stopped during the wait and the job is untouched: call again.
Input: job_id OR request_id (one of them), timeout_ms (default 600000, clamped to the machine's maxTurnWaitMs cap for daemon-tracked waits; 0 = check-only). The wait itself holds NO permit and NO capacity. A daemon restart mid-wait is handled transparently (tracked permits survive restarts via the journal); worst case it resolves with job_unknown + re-check instructions.`,
    params: {
      job_id: text("A run_with_permit job_id (adapter-parented; exact exit wake)"),
      request_id: text("A daemon-tracked permit's request_id (attach_pid etc.; liveness-sweep wake)"),
      timeout_ms: integer("Bounded sleep (ms); default 600000. 0 = check-only. still_running on timeout — re-call."),
      agent_id: SHOW_OFFERS_OF,
    },
    async run(input, host) {
      const job = input.job_id ? host.jobs.get(input.job_id) : undefined;
      if (job) {
        const r = await waitForLocalJob(job, { timeoutMs: input.timeout_ms, signal: host.signal });
        return answer(input, host, {
          state: r.state,
          cause: r.cause,
          job_id: job.id,
          request_id: job.requestId,
          exit_code: r.exitCode,
          signal: r.signal,
          output_tail: r.outputTail,
          duration_ms: r.durationMs,
          permit_released: r.permitReleased,
          waited_ms: r.waitedMs,
          started_at: r.startedAt,
          next_action: r.nextAction,
          detail: r.detail,
        });
      }
      // A job_id that another adapter process gave is looked up as a request, and ends as job_unknown.
      const requestId = input.request_id || input.job_id;
      if (!requestId) {
        return answer(input, host, {
          state: "job_unknown",
          waited_ms: 0,
          next_action: "Pass job_id (a run_with_permit job) or request_id (a daemon-tracked permit).",
          detail: "no identifier given",
        });
      }
      const r = await waitForTrackedJob({ client: host.client, requestId, timeoutMs: input.timeout_ms, signal: host.signal });
      return answer(input, host, {
        state: r.state,
        cause: r.cause,
        request_id: r.requestId ?? requestId,
        exit_code: r.exitCode,
        signal: r.signal,
        duration_ms: r.durationMs,
        permit_released: r.permitReleased,
        waited_ms: r.waitedMs,
        effective_wait_ms: r.effectiveWaitMs,
        started_at: r.startedAt,
        next_action: host.inBash && r.nextAction === START_FIRST ? heldNextAction(null, true) : r.nextAction,
        detail: r.detail,
      });
    },
  }),
];

/** What the descriptions say of how to start the work, and what they say instead where it starts with the Bash tool of Claude Code. */
const IN_BASH: Record<string, [from: string, to: string]> = {
  claim: ["via run_with_permit (best: full process tracking incl. background jobs), attach_pid, or mark_started", `with the Bash tool: ${BASH_START}`],
  run_with_permit: ["Run the heavy command you hold a permit for, with full", `For work that must outlive your session, or when load-lock cannot run in the Bash tool; otherwise start it there: ${BASH_START}. Run the heavy command you hold a permit for, with full`],
  attach_pid: ["Prefer run_with_permit for full lifecycle ownership.", `To start the work, use the Bash tool: ${BASH_START}.`],
  mark_started: ["Prefer run_with_permit whenever possible.", `Prefer the Bash tool: ${BASH_START}.`],
};

export function descriptionOf({ name, description }: Tool, inBash: boolean): string {
  const [from, to] = (inBash && IN_BASH[name]) || ["", ""];
  return description.replace(from, () => to);
}
