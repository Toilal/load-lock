/**
 * load-lock native plugin for OpenCode V2.
 *
 * Installed to ~/.config/opencode/plugins/load-lock/ (see cli/install.ts).
 * Provides:
 *  - native tools in the `load_lock` namespace (acquire/claim/release/...)
 *  - run_with_permit / job_status / job_stop / wait_for_completion:
 *    full execution lifecycle incl. honest execution-phase sleeping
 *  - automatic policy injection on every model call via the session
 *    "context" hook (compaction-proof by construction)
 *  - idle wakeup: daemon watch -> ctx.session.synthetic when an offer
 *    targets an OpenCode session
 *  - automatic per-session heartbeats (untracked leases never lapse while
 *    the OpenCode service lives; the model never has to remember)
 *  - a registered skill with the detailed agent guide
 */
import { Plugin } from "@opencode/plugin";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LLClient } from "../../shared/client.js";
import { acquireNextAction, releaseNote, START_WORK } from "../../shared/next-action.js";
import { requestWithOffers, standingOffer, withOffers } from "../../shared/offers.js";
import type { AcquireResult, MachineEvent, PendingResult } from "../../shared/protocol.js";
import { POLICY_BRIEF } from "../../policy/text.js";
import { waitForTurn, WaitAbortedError } from "../../shared/wait-turn.js";
import { waitForLocalJob, waitForTrackedJob } from "../../shared/wait-completion.js";
import { JobStartError, jobStatusResult, type PermitJob, startJobUnderPermit, stopJobResult, unknownJobResult } from "../../shared/run-job.js";
import { cancelWaiting } from "../../shared/cancel-waiting.js";
import { attachPid } from "../../shared/attach-pid.js";
import { processGroup } from "../../shared/identity.js";
import { CONFIGURE_CHANGES_SCHEMA, toConfigChanges } from "../../shared/configure.js";
import { detectCliDrift } from "../../shared/drift.js";
import { packageVersion } from "../../shared/version.js";

const client = new LLClient();
const knownSessions = new Set<string>();
const jobs = new Map<string, PermitJob>();

async function statusBrief(): Promise<string> {
  try {
    const st = (await client.request("status", {})) as any;
    const parts = st.pools.map(
      (p: any) => `pool "${p.pool}": ${p.used}/${p.capacity} in use${p.queue.length ? `, ${p.queue.length} queued` : ""}`,
    );
    return `load-lock now: ${parts.join("; ")}.`;
  } catch {
    return `load-lock daemon unreachable; it auto-starts on the next load_lock tool call.`;
  }
}

const ACQUIRED_AS = { type: "string", description: "The agent id given when the request was acquired (e.g. by the CLI with --agent), if not this session" };

const j = (v: unknown) => JSON.stringify(v, null, 2);

/** A tool result for the session calling, with its offers. */
const answer = (context: any, result: Record<string, unknown>, pending?: PendingResult) => withOffers(client, context.sessionID, result, pending);
/** The answer has the session's `pending`, whoever the permit or the request is of. */
const request = (context: any, method: string, params: Record<string, unknown>) => client.request(method, params, undefined, context.sessionID);
/** The same, for the tools that act on a request of the session, or of the agent they are given. */
const agentOf = (input: any, context: any): string => input.agent_id || context.sessionID;
const answerAs = (input: any, context: any, result: Record<string, unknown>, pending?: PendingResult) => withOffers(client, agentOf(input, context), result, pending);
const requestAs = (input: any, context: any, method: string, params: Record<string, unknown>) =>
  client.request(method, { ...params, agentId: agentOf(input, context) }, undefined, agentOf(input, context));
const relay = (context: any, method: string, params: Record<string, unknown>) => requestWithOffers(client, context.sessionID, method, params);

function toolContent(v: unknown) {
  return { content: [{ type: "text" as const, text: j(v) }] };
}

export default Plugin.define({
  id: "load-lock",
  setup(ctx) {
    // Drift notice (issue #38): when this adapter copy is NEWER than the
    // `load-lock` CLI that PATH resolves to (opencode refreshed its cache
    // copy but the global install was never updated), surface one clear
    // notice naming the exact command — on stderr at init, and once in the
    // injected context. Notify only: nothing is ever auto-installed. Note
    // the honest limitation (docs/OPERATIONS.md): a harness session that
    // was already running keeps the OLD adapter code in memory until the
    // harness itself restarts — this fires from the NEW copy at its init.
    const cliDrift = detectCliDrift(packageVersion());
    if (cliDrift) process.stderr.write(cliDrift.message + "\n");
    const DRIFT_NOTE = cliDrift ? "\n\n" + cliDrift.message : "";

    // ------------------------------------------------------------- tools
    ctx.tool.transform((editor) => {
      editor.namespace({
        name: "load_lock",
        description:
          "Machine-wide heavy-work budget shared by all agents on this machine. Acquire before heavy work; claim offers promptly; release when done.",
      });

      const add = (
        name: string,
        description: string,
        input: Record<string, unknown>,
        execute: (input: any, context: any) => unknown,
      ) =>
        editor.add({
          name,
          description,
          input: { type: "object", properties: input, ...inputSchemaBase(input) },
          options: { namespace: "load_lock" },
          execute: async (input: any, context: any) => {
            knownSessions.add(context.sessionID);
            const r = await execute(input, context);
            return toolContent(r);
          },
        });

      add(
        "acquire",
        "Acquire a machine-wide permit before resource-intensive local work (full builds, test suites). Returns granted (start heavy work now), queued (do light work meanwhile; you'll get an offer), or, with subscribe_if_busy: false, denied (no capacity, or others wait for it, and you are not queued: no offer will come). Idempotent per op_key: name the same pool again. After a grant you MUST start execution within the start deadline via run_with_permit / attach_pid / mark_started.",
        {
          reason: { type: "string", description: "Why you need the machine (shown to other agents)" },
          op_key: { type: "string", description: "Stable key for the pending operation (idempotency)" },
          wait_ms: { type: "number", description: "Bounded blocking wait for capacity (default 0, capped at the machine's maxWaitMs)" },
          subscribe_if_busy: { type: "boolean", description: "false = fail fast instead of queueing (default true)" },
          pool: { type: "string", description: "Resource pool (default 'heavy')" },
        },
        async (input, context) => {
          const res = await client.request("acquire", {
            pool: input.pool,
            agentId: context.sessionID,
            agentLabel: "opencode:" + (context.agent?.name ?? "agent"),
            cwd: ctx.location.directory,
            opKey: input.op_key,
            reason: input.reason,
            waitMs: input.wait_ms,
            subscribeIfBusy: input.subscribe_if_busy,
          });
          return answer(context, {
            state: res.state,
            request_id: res.entry?.requestId,
            queue_position: res.entry?.position,
            offer_token: res.entry?.offerToken,
            offer_expires_at: res.entry?.offerExpiresAt,
            permit_token: res.entry?.permitToken,
            start_deadline: res.entry?.startDeadline,
            next_action: acquireNextAction(res as AcquireResult),
            entry: res.entry,
            pending: res.pending,
          });
        },
      );

      add(
        "claim",
        "Claim an offered permit within its claim window (offers expire, default 30s). Only a successful claim authorizes heavy work. Then start execution (run_with_permit / attach_pid / mark_started) before the start deadline.",
        { offer_token: { type: "string" }, agent_id: ACQUIRED_AS },
        async (input, context) => {
          const res = await requestAs(input, context, "claim", { offerToken: input.offer_token });
          return answerAs(
            input,
            context,
            {
              state: "held",
              request_id: res.entry?.requestId,
              permit_token: res.entry?.permitToken,
              phase: res.entry?.phase,
              start_deadline: res.entry?.startDeadline,
              next_action: `Permit claimed. ${START_WORK}`,
              entry: res.entry,
            },
            res.pending,
          );
        },
      );

      add(
        "release",
        "Release a held permit when the heavy work finishes (idempotent). Auto-release also happens when a tracked job exits — but release promptly yourself.",
        { permit_token: { type: "string" } },
        async (input, context) => {
          const res = await request(context, "release", { permitToken: input.permit_token });
          return answer(
            context,
            {
              released_now: res.releasedNow,
              request_id: res.entry?.requestId,
              end_cause: res.entry?.endCause,
              note: releaseNote(res),
            },
            res.pending,
          );
        },
      );

      add(
        "cancel",
        "Cancel a queued/offered/paused request you no longer need.",
        { request_id: { type: "string" }, agent_id: ACQUIRED_AS },
        async (input, context) => answerAs(input, context, await requestAs(input, context, "cancel", { requestId: input.request_id })),
      );

      add(
        "rejoin",
        "Rejoin the FIFO queue after your offer expired or you declined (paused requests never auto-recycle).",
        { request_id: { type: "string" }, agent_id: ACQUIRED_AS },
        async (input, context) => answerAs(input, context, await requestAs(input, context, "rejoin", { requestId: input.request_id })),
      );

      add(
        "wait_for_turn",
        "Sleep until it is your turn (bounded blocking wait for a queued request). Returns a structured result on every path: granted (offer auto-claimed for you — permit_token in entry), still_queued (timed out; queue_position + holders shown), paused (rejoin instructions), cancelled, reclaimed (acquire again), or not_found (the request ended — acquire again). The request survives a daemon restart and the wait carries on; offer tokens do not. Holds NO permit and NO capacity; cancelling this call is safe and never strands anything — the request keeps its queue position.",
        {
          request_id: { type: "string", description: "Request to watch (default: your oldest offered/front-most queued/oldest paused request)" },
          timeout_ms: { type: "number", description: "Bounded sleep in ms (default 600000, clamped to the machine's maxTurnWaitMs cap; 0 = check-only)" },
        },
        async (input, context) => {
          try {
            const r = await waitForTurn({
              client,
              agentId: context.sessionID,
              requestId: input.request_id,
              timeoutMs: input.timeout_ms,
              signal: context.signal as AbortSignal | undefined,
            });
            return answer(context, {
              state: r.state,
              request_id: r.requestId,
              auto_claimed: r.autoClaimed,
              permit_token: r.state === "granted" ? r.entry?.permitToken : undefined,
              waited_ms: r.waitedMs,
              effective_wait_ms: r.effectiveWaitMs,
              entry: r.entry,
              queue_position: r.queuePosition,
              queue_length: r.queueLength,
              holders: r.holders,
              next_action: r.nextAction,
              detail: r.detail,
            });
          } catch (err) {
            if (err instanceof WaitAbortedError) {
              return answer(context, { state: "aborted", detail: "wait cancelled by the harness/caller; the request keeps its queue position" });
            }
            throw err;
          }
        },
      );

      add(
        "pending",
        "Your outstanding offers (claim NOW — they expire), queue positions, paused and held requests.",
        {},
        (_input, context) => client.request("pending", { agentId: context.sessionID }),
      );

      add("status", "Machine-wide pool snapshot: capacity, holders, offers, queue.", { pool: { type: "string" } }, (input, context) =>
        relay(context, "status", input.pool ? { pool: input.pool } : {}),
      );

      add("inspect_machine", "Honest machine resources incl. cgroup/container limits and current pressure.", {}, (_input, context) =>
        relay(context, "inspect", {}),
      );

      add("get_config", "Current config and change history.", {}, (_input, context) => relay(context, "get_config", {}));

      add(
        "configure",
        "Compare-and-swap config update (capacity, offer timeout, start deadline, lease, guidance). Read get_config first; pass its version as expected_version; explain your reason.",
        {
          expected_version: { type: "number" },
          changes: CONFIGURE_CHANGES_SCHEMA,
          reason: { type: "string" },
        },
        (input, context) =>
          relay(context, "configure", {
            expectedVersion: input.expected_version,
            changes: toConfigChanges(input.changes),
            reason: input.reason,
            author: "opencode:" + context.sessionID,
          }),
      );

      add(
        "run_with_permit",
        "Run the heavy command you hold a permit for, with full lifecycle ownership: spawns it in its own process group, atomically associates it with the permit, returns a job_id immediately (background), and auto-releases the permit when the job exits, or, when the command leaves background processes, once they end too. Do NOT release manually for these jobs. Set wait:true to sleep through execution in this one call; otherwise sleep via wait_for_completion(job_id), quick-check via job_status. Runs any shell command as your user: approving this tool is approving a shell.",
        {
          permit_token: { type: "string" },
          command: { type: "string", description: "The heavy shell command (not unrelated light commands)" },
          cwd: { type: "string" },
          wait: { type: "boolean", description: "true = sleep through execution in this one call; wake promptly when the job finishes (bounded by wait_timeout_ms)" },
          wait_timeout_ms: { type: "number", description: "Bounded sleep for wait:true (ms, default 600000); still_running checkpoint on timeout" },
        },
        async (input, context) => {
          let job: PermitJob;
          try {
            job = await startJobUnderPermit(client, input.permit_token, input.command, { cwd: input.cwd || ctx.location.directory });
          } catch (err) {
            if (err instanceof JobStartError) return answer(context, { error: err.message });
            throw err;
          }
          jobs.set(job.id, job);
          if (!input.wait) {
            return answer(context, { job_id: job.id, pid: job.pid, state: "running", note: "auto-releases when the job exits; sleep via wait_for_completion(job_id), quick-check via job_status" });
          }
          const r = await waitForLocalJob(job, { timeoutMs: input.wait_timeout_ms, signal: context.signal });
          return answer(context, {
            job_id: job.id,
            pid: job.pid,
            command: job.command,
            state: r.state,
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
      );

      add("job_status", "Quick check of a run_with_permit job (to wait for its end, use wait_for_completion): running/exited, exit code (128 + the signal's number when a signal killed it), output tail.", { job_id: { type: "string" } }, async (input, context) => {
        const job = jobs.get(input.job_id);
        return answer(context, job ? await jobStatusResult(job) : unknownJobResult(input.job_id));
      });

      add("job_stop", "Terminate a run_with_permit job (SIGTERM then SIGKILL to its process group), or the background processes it left. stopping is false when nothing of it runs any more.", { job_id: { type: "string" } }, async (input, context) => {
        const job = jobs.get(input.job_id);
        return answer(context, job ? await stopJobResult(job) : unknownJobResult(input.job_id));
      });

      add(
        "wait_for_completion",
        "Sleep honestly through the EXECUTION phase (replaces sleep-and-poll): bounded blocking wait that wakes promptly when the heavy job finishes. Pass job_id (run_with_permit job; exact exit-code wake) or request_id (daemon-tracked permit; liveness-sweep wake, permit released before you are woken). Structured result on every path: finished (exit_code/output_tail/duration/permit_released), still_running (checkpoint — call again), timeout (wait aborted, job untouched), job_unknown, stopped_by_request. timeout_ms bounds one call (default 600000; 0 = check-only).",
        {
          job_id: { type: "string", description: "A run_with_permit job_id" },
          request_id: { type: "string", description: "A daemon-tracked permit's request_id" },
          timeout_ms: { type: "number", description: "Bounded sleep (ms, default 600000); still_running checkpoint on timeout — re-call" },
        },
        async (input, context) => {
          if (!input.job_id && !input.request_id) {
            return answer(context, {
              state: "job_unknown",
              waited_ms: 0,
              next_action: "Pass job_id (a run_with_permit job) or request_id (a daemon-tracked permit).",
              detail: "no identifier given",
            });
          }
          if (input.job_id && jobs.has(input.job_id)) {
            const job = jobs.get(input.job_id)!;
            const r = await waitForLocalJob(job, { timeoutMs: input.timeout_ms, signal: context.signal });
            return answer(context, {
              state: r.state,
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
          const requestId = input.request_id ?? input.job_id;
          const r = await waitForTrackedJob({ client, requestId, timeoutMs: input.timeout_ms, signal: context.signal });
          return answer(context, {
            state: r.state,
            request_id: r.requestId ?? requestId,
            exit_code: r.exitCode,
            signal: r.signal,
            duration_ms: r.durationMs,
            permit_released: r.permitReleased,
            waited_ms: r.waitedMs,
            effective_wait_ms: r.effectiveWaitMs,
            started_at: r.startedAt,
            next_action: r.nextAction,
            detail: r.detail,
          });
        },
      );

      add(
        "attach_pid",
        "Associate a process you already started (e.g. a background shell task) with your claimed permit. Atomic; auto-releases once every process of its process group has exited, or when that process exits if the result says `tracks: pid` (its group also holds OpenCode or the shell that started it, no group is found, or on Windows).",
        { permit_token: { type: "string" }, pid: { type: "number" } },
        async (input, context) =>
          answer(context, await attachPid({ request: (method, params) => request(context, method, params) }, input.permit_token, input.pid, [processGroup(process.pid)])),
      );

      add(
        "mark_started",
        "Tell load-lock that the work starts when no process can be associated: right before a command that blocks you, since the start deadline may have passed once it ends. Weaker guarantee: heartbeat lease applies (see docs). Prefer run_with_permit.",
        { permit_token: { type: "string" } },
        async (input, context) => answer(context, await request(context, "mark_started", { permitToken: input.permit_token })),
      );
    });

    // ------------------------------------------- policy on every model call
    void ctx.session.hook("context", async (event) => {
      event.system.push({ type: "text", text: POLICY_BRIEF + "\n\n" + (await statusBrief()) + DRIFT_NOTE });
    });

    // -------------------------------------------------- idle wakeup via watch
    void client
      .watch("*", async (raw) => {
        const ev = raw as unknown as MachineEvent;
        if (ev.type !== "offered" || !ev.targetAgent) return;
        if (!knownSessions.has(ev.targetAgent)) return; // not an OpenCode session we serve
        try {
          const offer = await standingOffer(client, ev);
          if (!offer) return;
          const seconds = Math.max(0, Math.round(((offer.offerExpiresAt ?? Date.now()) - Date.now()) / 1000));
          await ctx.session.synthetic({
            sessionID: ev.targetAgent,
            text:
              `load-lock: capacity was reserved for your request (${ev.entry?.requestId}). ` +
              `It expires in ~${seconds}s. Call load_lock_claim with offer_token "${offer.offerToken}" now, then start your heavy work.`,
            description: "load-lock permit offer",
          });
        } catch {
          /* the session or the daemon may be gone */
        }
      })
      .catch(() => {});

    // ---------------------------------------------------- deleted sessions
    const unloaded = new AbortController();
    void (async () => {
      for await (const ev of ctx.event.subscribe({ signal: unloaded.signal })) {
        if (ev.type === "session.deleted") void cancelWaiting(client, { agentId: ev.data.sessionID }).catch(() => {});
      }
    })().catch(() => {});

    // -------------------------------------------- automatic heartbeats
    const hb = setInterval(() => {
      for (const s of knownSessions) {
        void client.request("heartbeat", { agentId: s }).catch(() => {});
      }
    }, 30_000);
    hb.unref?.();

    // ------------------------------------------------------------ skill
    try {
      const skillContent = SKILL_CONTENT();
      const skillFile = path.join(os.tmpdir(), "load-lock-skill.md");
      try {
        if (fs.readFileSync(skillFile, "utf8") !== skillContent) {
          fs.writeFileSync(skillFile, skillContent);
        }
      } catch {
        fs.writeFileSync(skillFile, skillContent);
      }
      ctx.skill.transform((editor) => {
        editor.add({
          id: "load-lock" as any,
          name: "load-lock coordination" as any,
          description:
            "Detailed guide for the machine-wide heavy-work semaphore: heavy-vs-light heuristics, offer claiming, background jobs, configuration and recovery.",
          path: skillFile as any,
          content: skillContent,
        });
      });
    } catch {
      /* skill API optional */
    }

    return () => {
      clearInterval(hb);
      unloaded.abort();
      client.close();
    };
  },
});

function inputSchemaBase(input: Record<string, unknown>): Record<string, unknown> {
  const required = Object.entries(input)
    .filter(([, v]) => (v as any)?.required === true)
    .map(([k]) => k);
  return required.length ? { required } : {};
}

function SKILL_CONTENT(): string {
  // The full guide ships in docs/AGENT_GUIDE.md next to the package dist.
  try {
    const p = path.join(import.meta.dirname ?? ".", "..", "..", "docs", "AGENT_GUIDE.md");
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  } catch {
    /* fall through */
  }
  return POLICY_BRIEF;
}
