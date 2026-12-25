// wait_for_completion (issue #36): bounded, honest "sleep until the job
// finishes" — the execution-phase counterpart of wait_for_turn.
//
// One shared client-side implementation serves the CLI `wait --job` command,
// the MCP `wait_for_completion` tool and the OpenCode plugin tool. Two
// mechanisms share the same result semantics:
//
//  - waitForLocalJob: adapter-parented jobs (run_with_permit children of the
//    MCP server / OpenCode plugin). The adapter awaits the child's exit
//    event directly — no polling, exact exit code + output tail on wake.
//  - waitForTrackedJob: daemon-tracked jobs (tracked by pid, daemon not the
//    parent). The daemon holds the call server-side (mirroring
//    wait_for_turn's bounded-sleep shape) and wakes it when the liveness
//    sweep observes the pid gone — always after the permit was released, so
//    the woken agent sees the pool freed. Old daemons without the method
//    degrade gracefully to a light client-side poll loop (same wire events,
//    same classification); a daemon restart mid-wait is retried within the
//    budget because tracked permits are reconciled from the journal.
//
// The wait holds no extra capacity, never blocks unbounded (bounded timeout
// + still_running checkpoints), and every resolution path returns a
// STRUCTURED result, not an error.

import {
  EntrySnapshot,
  EventsResult,
  GetConfigResult,
  MachineEvent,
  ProtocolError,
  StatusResult,
  WaitForCompletionResult,
  isUnknownMethod,
} from "./protocol.js";
import { completionOutcome, endCauseOf, JOB_DONE_NEXT_ACTION, stillRunning } from "./completion.js";
import { LLClient } from "./client.js";
import { cursorAt, pullNewEvents, type EventCursor } from "./event-cursor.js";
import { requestAtWaitStart } from "./wait-start.js";

/**
 * What adapters expose for a run_with_permit job so it can be waited on.
 * `exitPromise` must resolve when the child exits, and the exit handler must
 * assign `releasePromise` BEFORE resolving it, so a woken waiter can observe
 * the permit-release round-trip.
 */
export interface WaitableAdapterJob {
  id: string;
  /** The permit's request id, when known (for cross-referencing with the daemon). */
  requestId?: string;
  startedAt: number;
  exited: boolean;
  exitedAt?: number;
  exitCode?: number | null;
  /** The signal that killed the child, if one did. */
  signal?: string;
  output: string[];
  /** Set by job_stop before killing — a later wake reports stopped_by_request, cause "stopped". */
  stopRequested?: boolean;
  /** True once the daemon confirmed the release RPC. */
  permitReleased?: boolean;
  /** True when the child's process group outlived it: the daemon releases the permit once the group is gone. */
  heldByBackground?: boolean;
  /** Asks the daemon whether it still holds a permit left to background processes; rejects when it is unreachable. */
  refreshHold?: () => Promise<void>;
  /** Why the release RPC failed, when it did. */
  releaseError?: Error;
  /** Resolves with the child's exit code when it exits. */
  exitPromise?: Promise<number | null>;
  /** The permit-release round-trip started by the exit handler. */
  releasePromise?: Promise<unknown>;
}

export interface WaitForTrackedJobOpts {
  client: LLClient;
  /** The request id whose daemon-tracked job to wait for. */
  requestId: string;
  /**
   * Requested bound (ms), clamped to the machine's maxTurnWaitMs config.
   * 0 = check-only (immediate return). Default 600_000.
   */
  timeoutMs?: number;
  /** Poll cadence for the old-daemon fallback loop (default 200ms). */
  pollMs?: number;
  /** Caller cancellation — resolves as { state: "aborted" }; the job is untouched. */
  signal?: AbortSignal;
}

export interface WaitForLocalJobOpts {
  /**
   * Bound for this call (ms). 0 = check-only. Default 600_000. NOT clamped
   * by machine config — the adapter already has the exit event, so the wait
   * is bounded only by the caller's own budget (documented divergence).
   */
  timeoutMs?: number;
  /** Caller cancellation — resolves as { state: "aborted" }; the job is untouched. */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_POLL_MS = 200;
/** Slack on top of the wait budget for the daemon RPC round-trip itself. */
const RPC_SLACK_MS = 15_000;
/** Retry cadence while the daemon is unreachable mid-wait. */
const RETRY_MS = 500;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("wait aborted by caller"));
    };
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

/** Race an RPC against caller cancellation. Never rejects on abort. */
async function withAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (!signal) return { aborted: false, value: await p };
  if (signal.aborted) return { aborted: true };
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ aborted: true });
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function isUnavailable(err: unknown): boolean {
  return err instanceof ProtocolError && (err.code === "unavailable" || err.code === "internal");
}

/** Whether the wait ended with its daemon. Those up to 1.7.4 send no `cause`. */
function isGoodbye(res: WaitForCompletionResult): boolean {
  return res.state === "job_unknown" && (res.cause ? res.cause === "daemon_stopping" : /daemon stopping/i.test(res.detail ?? ""));
}

function abortedResult(job: { id?: string; requestId?: string; startedAt?: number }, waitedMs: number): WaitForCompletionResult {
  return {
    state: "aborted",
    jobId: job.id,
    requestId: job.requestId,
    startedAt: job.startedAt,
    waitedMs,
    nextAction:
      "the wait was cancelled — the job is untouched; call wait_for_completion again to keep sleeping until it finishes",
    detail: "aborted by caller (AbortSignal / harness tool timeout)",
  };
}

// ---------------------------------------------------------------------------
// Daemon-tracked jobs

/**
 * Bounded blocking wait for a daemon-tracked job. Uses the daemon's
 * server-side wait_for_completion hold when available; falls back to a light
 * client-side poll against the SAME wire events on old daemons; retries
 * through transient daemon unavailability (tracked permits survive
 * restarts via the journal). Returns a structured result on every path,
 * except that it rejects when the daemon is unreachable as the wait starts.
 */
export async function waitForTrackedJob(opts: WaitForTrackedJobOpts): Promise<WaitForCompletionResult> {
  const { client, requestId, signal } = opts;
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const start = Date.now();

  // ---- clamp the wait budget to the machine config (as wait_for_turn does)
  let budget = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let clamped = false;
  try {
    const cfg = await requestAtWaitStart<GetConfigResult>(client, "get_config", {}, signal);
    const cap = cfg.config?.maxTurnWaitMs;
    if (typeof cap === "number" && budget > cap) {
      budget = cap;
      clamped = true;
    }
  } catch (err) {
    if (err instanceof ProtocolError && err.code === "unavailable") throw err;
    /* config unreadable right now — proceed with the caller's budget */
  }
  const deadline = budget > 0 ? start + budget : 0; // budget 0 = check-only
  const effective = clamped ? { effectiveWaitMs: budget } : {};

  while (true) {
    const remaining = deadline ? Math.max(0, deadline - Date.now()) : 0;
    let rpc: Promise<unknown>;
    try {
      rpc = client.request("wait_for_completion", { requestId, timeoutMs: remaining }, { timeoutMs: remaining + RPC_SLACK_MS });
    } catch (err) {
      // Synchronous connect failures surface here too — same retry path.
      if (isUnavailable(err)) {
        if (Date.now() >= deadline) break;
        try {
          await sleep(RETRY_MS, signal);
        } catch {
          return { ...abortedResult({ requestId }, Date.now() - start), ...effective };
        }
        continue;
      }
      throw err;
    }
    let raced: { aborted: true } | { aborted: false; value: unknown };
    try {
      raced = await withAbort(rpc, signal);
    } catch (err) {
      if (isUnknownMethod(err)) {
        // Old daemon without the server-side hold: degrade to the honest
        // client-side poll loop over the same wire events.
        return await waitForTrackedJobViaPoll(client, requestId, { start, deadline, pollMs, signal, effective });
      }
      if (isUnavailable(err)) {
        if (Date.now() >= deadline) break;
        try {
          await sleep(RETRY_MS, signal);
        } catch {
          return { ...abortedResult({ requestId }, Date.now() - start), ...effective };
        }
        continue;
      }
      throw err;
    }
    if (raced.aborted) {
      // The daemon-side timer bounds the dangling RPC; the job is untouched.
      return { ...abortedResult({ requestId }, Date.now() - start), ...effective };
    }
    const res = raced.value as WaitForCompletionResult;
    if (isGoodbye(res)) {
      // Transient: the daemon shut down mid-wait and said goodbye. Tracked
      // permits survive restarts via journal restore, so re-issue against
      // the next daemon rather than resolving — restart transparency must
      // not depend on whether the goodbye response gets delivered.
      if (deadline && Date.now() < deadline) {
        try {
          await sleep(RETRY_MS, signal);
        } catch {
          return { ...abortedResult({ requestId }, Date.now() - start), ...effective };
        }
        continue;
      }
      // Check-only or budget exhausted: fall through with the honest goodbye.
    }
    return {
      ...res,
      requestId: res.requestId ?? requestId,
      waitedMs: Date.now() - start, // cumulative across the whole call
      ...effective,
    };
  }

  // Budget exhausted while the daemon was unreachable — we can no longer
  // observe the job, so claim nothing: job_unknown, not still_running.
  return {
    state: "job_unknown",
    requestId,
    waitedMs: Date.now() - start,
    ...effective,
    nextAction: "the daemon stayed unreachable for the whole wait budget — check load-lock status, then wait_for_completion again",
    detail: "daemon unreachable for the entire wait budget",
  };
}

/**
 * Old-daemon fallback: wait-turn-style light poll over the same wire events.
 * status() holders are the per-iteration truth; the events pull classifies
 * how the request ended (no missed wakeups: the cursor is registered before
 * the first status pull).
 */
async function waitForTrackedJobViaPoll(
  client: LLClient,
  requestId: string,
  o: { start: number; deadline: number; pollMs: number; signal?: AbortSignal; effective: { effectiveWaitMs?: number } },
): Promise<WaitForCompletionResult> {
  const { start, deadline, pollMs, signal, effective } = o;

  // ---- no-missed-wakeup registration: cursor BEFORE the first status pull
  let cursor: EventCursor = { id: 0 };
  let sawDaemon = false; // any successful observation this call
  try {
    const head = (await client.request("events", { sinceEventId: Number.MAX_SAFE_INTEGER })) as EventsResult;
    sawDaemon = true;
    cursor = cursorAt(head);
  } catch {
    /* transient — status() below still gives us truth */
  }

  while (true) {
    if (signal?.aborted) return { ...abortedResult({ requestId }, Date.now() - start), ...effective };

    // 1) Authoritative truth: is the request still a held tracked job?
    let held: EntrySnapshot | undefined;
    let statusOk = false;
    try {
      const st = (await client.request("status", {})) as StatusResult;
      statusOk = true;
      sawDaemon = true;
      for (const pool of st.pools) {
        const h = pool.holders.find((e) => e.requestId === requestId);
        if (h) {
          held = h;
          break;
        }
      }
    } catch {
      /* transient — retry on next iteration */
    }
    if (!statusOk) {
      // Truth unavailable this iteration — do not classify anything.
    } else if (held !== undefined) {
      const outcome = completionOutcome(held);
      if (outcome) return { ...outcome, waitedMs: Date.now() - start, ...effective };
    } else {
      // 2) Absent from holders: classify from events since the cursor.
      let newest: MachineEvent | undefined;
      let eventsOk = false;
      try {
        const pulled = await pullNewEvents(client, cursor);
        cursor = pulled.cursor;
        eventsOk = true;
        sawDaemon = true;
        newest = pulled.events.findLast((ev) => ev.entry?.requestId === requestId);
      } catch {
        /* transient — retry on next iteration */
      }
      if (newest?.entry) {
        const outcome = completionOutcome({ ...newest.entry, endCause: endCauseOf(newest) }, newest.detail);
        if (outcome) return { ...outcome, waitedMs: Date.now() - start, ...effective };
      } else if (eventsOk) {
        // Absent with no classifying event: nothing observable to wait on.
        return {
          state: "job_unknown",
          requestId,
          waitedMs: Date.now() - start,
          ...effective,
          nextAction: "no tracked job is running for this request id — it ended without a traceable event (or the daemon restarted)",
          detail: "request absent from holders with no classifying event",
        };
      }
    }

    // 3) Still running: bounded sleep, then loop (check-only breaks here).
    if (!deadline) break; // budget 0 = check-only
    const remain = deadline - Date.now();
    if (remain <= 0) break;
    try {
      await sleep(Math.min(pollMs, remain), signal);
    } catch {
      return { ...abortedResult({ requestId }, Date.now() - start), ...effective };
    }
  }

  if (!sawDaemon) {
    // The whole budget passed without one successful observation — we cannot
    // claim the job is still running. Claim nothing.
    return {
      state: "job_unknown",
      requestId,
      waitedMs: Date.now() - start,
      ...effective,
      nextAction: "the daemon stayed unreachable for the whole wait budget — check load-lock status, then wait_for_completion again",
      detail: "daemon unreachable for the entire wait budget",
    };
  }
  return {
    ...stillRunning(deadline > 0),
    requestId,
    waitedMs: Date.now() - start,
    ...effective,
  };
}

// ---------------------------------------------------------------------------
// Adapter-parented jobs

/**
 * Bounded, event-driven wait for a run_with_permit child the adapter owns.
 * No polling: the child's exit event wakes the waiter directly, with the
 * exact exit code and output tail. The permit-release round-trip is awaited
 * before reporting finished, so permitReleased is truthful (the daemon
 * releases the permit before adapter waits wake by construction of the
 * adapters' exit handlers).
 */
export async function waitForLocalJob(job: WaitableAdapterJob, opts: WaitForLocalJobOpts = {}): Promise<WaitForCompletionResult> {
  const budget = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = opts.signal;
  const start = Date.now();

  const summarize = (): WaitForCompletionResult => {
    const exitedAt = job.exitedAt ?? Date.now();
    let permitReleased = job.permitReleased === true;
    let detail = job.exited ? undefined : "job had no exit promise to await";
    if (job.releasePromise) {
      // Awaited by the caller below; reflect what we know now.
    } else if (!permitReleased) {
      detail = "job exited; the permit-release round-trip had not completed when the wait resolved — verify with status if in doubt";
    }
    const stopped = job.stopRequested === true;
    let nextAction = stopped
      ? "the job was stopped via job_stop — the permit is released; re-run when you actually need the work"
      : JOB_DONE_NEXT_ACTION;
    if (job.heldByBackground) {
      const wait = job.requestId ? `wait_for_completion(request_id: "${job.requestId}")` : "wait_for_completion(request_id)";
      detail = "the command exited, but processes it left in the background hold the permit; the daemon releases it when they end";
      nextAction = `the command exited but its background processes still run under the permit — sleep until they end with ${wait}, or end them with job_stop(job_id)`;
    } else if (job.releaseError) {
      detail = `job exited; releasing the permit failed: ${job.releaseError.message}`;
      nextAction = "the job ended but the release of its permit is not confirmed — check status, and release the permit if it is still held";
    } else if (!permitReleased) {
      nextAction = `${stopped ? "the job was stopped via job_stop" : "job finished"} and its permit is being released — check status before counting on the capacity`;
    }
    return {
      state: stopped ? "stopped_by_request" : "finished",
      cause: stopped ? "stopped" : "job_ended",
      jobId: job.id,
      requestId: job.requestId,
      exitCode: job.exitCode ?? null,
      signal: job.signal,
      outputTail: job.output.slice(-20).join(""),
      durationMs: exitedAt - job.startedAt,
      permitReleased,
      waitedMs: Date.now() - start,
      startedAt: job.startedAt,
      nextAction,
      detail,
    };
  };

  const checkOnly = budget === 0;
  if (signal?.aborted) return abortedResult(job, 0);
  if (job.exited) await job.refreshHold?.().catch(() => {});
  if (checkOnly) {
    if (job.exited) return summarize();
    return {
      ...stillRunning(false),
      jobId: job.id,
      requestId: job.requestId,
      startedAt: job.startedAt,
      waitedMs: 0,
    };
  }
  if (job.exited) {
    // Already done: still await the release round-trip for truthfulness.
    if (job.releasePromise) {
      try {
        await job.releasePromise;
      } catch {
        /* release failed — summarize reports permitReleased as known */
      }
    }
    return summarize();
  }
  if (!job.exitPromise) {
    return {
      state: "job_unknown",
      jobId: job.id,
      requestId: job.requestId,
      startedAt: job.startedAt,
      waitedMs: Date.now() - start,
      nextAction: "this job has no exit hook to wait on — poll job_status instead, or re-run it via run_with_permit",
      detail: "job object carries no exitPromise",
    };
  }

  // The exit handler assigns releasePromise BEFORE resolving exitPromise, so
  // once exitPromise settles, releasePromise (if any) is visible here.
  const onExit = (async () => {
    try {
      await job.exitPromise!;
    } catch {
      /* treat a rejected exit promise as an exit */
    }
    const rp = job.releasePromise;
    if (rp) {
      try {
        await rp;
      } catch {
        /* release failed — summarize reports what we know */
      }
    }
  })();

  return await new Promise<WaitForCompletionResult>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      resolve(abortedResult(job, Date.now() - start));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    // Bounded: the budget elapsed -> still_running checkpoint (never hang).
    timer = setTimeout(() => {
      cleanup();
      resolve({
        ...stillRunning(true),
        jobId: job.id,
        requestId: job.requestId,
        startedAt: job.startedAt,
        waitedMs: Date.now() - start,
      });
    }, budget);
    onExit.then(
      () => {
        cleanup();
        resolve(summarize());
      },
      () => {
        cleanup();
        resolve(summarize());
      },
    );
  });
}
