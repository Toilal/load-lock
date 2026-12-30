// wait_for_turn (issue #11): bounded, honest "sleep until it is my turn".
//
// One shared client-side implementation serves the CLI `wait` command, the
// MCP `wait_for_turn` tool and the OpenCode plugin's
// `load_lock_wait_for_turn` tool. The wait is deliberately CLIENT-side:
//
//   - it holds no permit and consumes no capacity (light work by design);
//   - cancelling the caller (AbortSignal / MCP cancellation / harness tool
//     timeout) just stops the local loop — there is no daemon-side waiter
//     to orphan, so daemon `pending` stays clean by construction;
//   - it survives transient daemon unavailability (each iteration retries)
//     and daemon restarts: the daemon restores queued and offered requests
//     under the same ids, so the wait carries on within its budget.
//
// No-missed-wakeup registration: we capture the events cursor BEFORE the
// first `pending` snapshot. Every machine transition emits at least one
// event (a request paused by an expired offer emits two), so any state change visible in the snapshot is either already in
// the cursor's past or will be delivered by a subsequent events pull — the
// poll loop can never sleep through its own turn.

import {
  EntrySnapshot,
  EventsResult,
  OwnerEntrySnapshot,
  PendingResult,
  StatusResult,
  WaitForTurnResult,
  WaitForTurnState,
} from "./protocol.js";
import { LLClient } from "./client.js";
import { heldNextAction, startText, startWork, waitsForText } from "./next-action.js";
import { GIVE_BACK_POLL_MS, GiveBackWindow } from "./give-back.js";
import { cursorAt, pullNewEvents, type EventCursor } from "./event-cursor.js";
import { printableJson } from "./text.js";
import { DEFAULT_WAIT_MS, POLL_MS, requestAtWaitStart, sleep, waitBudget, WaitAbortedError } from "./wait-start.js";

export interface WaitForTurnOpts {
  client: LLClient;
  /** Agent identity whose requests we watch. */
  agentId: string;
  /** Its harness process, whose requests are watched too (SessionIdentity.harness). */
  harness?: string;
  /** Explicit request id; defaults to the caller's oldest offered, then queued, then paused request. */
  requestId?: string;
  /** Requested bound (ms). Clamped to the machine's maxTurnWaitMs config. 0 = check-only. */
  timeoutMs?: number;
  /** Default bound when timeout_ms omitted (before clamping). */
  defaultTimeoutMs?: number;
  /** Poll cadence for the light events/pending pulls (default 200ms). */
  pollMs?: number;
  /** Caller cancellation — resolves the wait as soon as it fires. */
  signal?: AbortSignal;
  /** How the caller's surface names an agent id. Defaults to the parameter of the tools. */
  agentOption?: (agentId: string) => string;
  /** See startsInBash. */
  inBash?: boolean;
}

/** What `load-lock wait --id` and the wait_for_turn tools answer. */
export const waitForTurnAnswer = (r: WaitForTurnResult) => ({
  state: r.state,
  request_id: r.requestId,
  auto_claimed: r.autoClaimed,
  permit_token: r.state === "granted" ? r.entry?.permitToken : undefined,
  waited_ms: r.waitedMs,
  effective_wait_ms: r.effectiveWaitMs,
  entry: r.entry,
  queue_position: r.queuePosition,
  queue_length: r.queueLength,
  waits_for: r.state === "still_queued" && r.entry?.waitsFor ? waitsForText(r.entry.waitsFor) : undefined,
  holders: r.holders,
  owner_agent_id: r.ownerAgentId,
  next_action: r.nextAction,
  detail: r.detail,
});

/**
 * Bounded blocking wait for a queued request to reach this caller's turn.
 * Resolves with a STRUCTURED result on every path — granted (with the
 * permit auto-claimed), still_queued (timeout: position + holders), paused,
 * cancelled, reclaimed, or not_found — never with an opaque error where a
 * result is expressible. Only a daemon unreachable when the wait starts
 * rejects; an outage during the wait is ridden out.
 */
export async function waitForTurn(opts: WaitForTurnOpts): Promise<WaitForTurnResult> {
  const client = opts.client;
  const caller = { agentId: opts.agentId, harness: opts.harness };
  // Events are filtered by the agent id of the request, which may not be the caller's.
  let owner = opts.agentId;
  const signal = opts.signal;
  const pollMs = opts.pollMs ?? POLL_MS;
  const start = Date.now();

  if (signal?.aborted) throw new WaitAbortedError();

  // ---- resolve the target request (before anything time-consuming) ----
  let requestId = opts.requestId;
  if (!requestId) {
    const pending = await requestAtWaitStart<PendingResult>(client, "pending", caller, signal);
    // Priority: an outstanding offer (claim window is ticking!), then the
    // head-most queued entry, then the oldest paused entry.
    const offered = pending.offers[0];
    const queued = [...pending.queue].sort((a, b) => (a.position ?? 1) - (b.position ?? 1))[0];
    const paused = pending.paused[0];
    const target = offered ?? queued ?? paused;
    if (!target) {
      return {
        state: "not_found",
        waitedMs: 0,
        nextAction: "No queued, offered or paused request found for this agent — acquire one first.",
      };
    }
    requestId = target.requestId;
    owner = target.agentId;
  }

  // ---- clamp the wait budget to the machine config ----
  const { budget, clamped } = await waitBudget(client, opts.timeoutMs ?? opts.defaultTimeoutMs ?? DEFAULT_WAIT_MS, signal);
  const deadline = budget > 0 ? start + budget : 0; // budget 0 = check-only
  const checkOnly = budget === 0;

  // ---- atomic registration: cursor BEFORE the first pending snapshot ----
  // MAX_SAFE_INTEGER asks for "just the latest cursor" without events.
  let cursor: EventCursor = { id: 0 };
  try {
    const head = (await client.request("events", {
      agentId: owner,
      sinceEventId: Number.MAX_SAFE_INTEGER,
    })) as EventsResult;
    cursor = cursorAt(head);
  } catch {
    /* transient — pending() below still gives us truth */
  }

  const outcome = (
    state: WaitForTurnState,
    nextAction: string,
    extra: Partial<WaitForTurnResult> = {},
  ): WaitForTurnResult => ({
    state,
    requestId,
    waitedMs: Date.now() - start,
    ...clamped,
    ...extra,
    nextAction,
  });

  /** How the request ended, when an event since the cursor says so. */
  const endedByEvent = async (): Promise<WaitForTurnResult | undefined> => {
    const pulled = await pullNewEvents(client, cursor, { agentId: owner });
    cursor = pulled.cursor;
    for (const ev of pulled.events) {
      if (ev.entry?.requestId !== requestId) continue;
      const detail = `request ended via ${ev.type} event while waiting`;
      if (ev.type === "cancelled") {
        return outcome("cancelled", "The request was cancelled. acquire again when you are ready.", { detail });
      }
      if (ev.type === "reclaimed") {
        return outcome("reclaimed", "The permit was reclaimed (start deadline or lease exceeded, or force-released). acquire again.", {
          detail: ev.detail ? `${detail}: ${ev.detail}` : detail,
        });
      }
    }
    return undefined;
  };

  /** The answer for a request that lives under an agent id the caller did not give. */
  const ownedByAnother = async (): Promise<WaitForTurnResult | undefined> => {
    const { pools } = (await client.request("status", {})) as StatusResult;
    const entry = pools
      .flatMap((p) => [...p.offers, ...p.queue, ...p.paused, ...p.holders])
      .find((e) => e.requestId === requestId);
    if (!entry) return undefined;
    const owner = printableJson(entry.agentId);
    const option = opts.agentOption?.(entry.agentId) ?? `agent_id ${owner}`;
    return outcome("not_found", `This request is ${entry.state} under another agent id than yours. If it is yours, wait for it with ${option}.`, {
      ownerAgentId: entry.agentId,
      detail: `the daemon lists this request for agent ${owner}, not for ${printableJson(opts.agentId)}`,
    });
  };

  let lastQueued: OwnerEntrySnapshot | undefined;
  /** The permit last seen, which another call may give back: the answer once that time is over, even from a daemon gone since. */
  let unsettled: WaitForTurnResult | undefined;

  /** What the daemon's own state says of the request; undefined while it is still waiting its turn. */
  const resolvedByState = async (): Promise<WaitForTurnResult | undefined> => {
    // A claim that fails means the offer moved on since the snapshot: look once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const pending = (await client.request("pending", caller)) as PendingResult;
      const entry = [...pending.offers, ...pending.queue, ...pending.paused, ...pending.held].find(
        (e) => e.requestId === requestId,
      );
      if (!entry) {
        const ended = await endedByEvent();
        if (ended) return ended;
        const elsewhere = await ownedByAnother();
        if (elsewhere) return elsewhere;
        if (unsettled) {
          return outcome("not_found", "Another of your calls had the permit, and the request has ended since. See what that call did before you acquire again.", {
            detail: "the permit was claimed by another call, and the daemon no longer lists the request",
          });
        }
        return outcome("not_found", "Request not found — it ended. acquire again, then wait_for_turn.", {
          detail: "the daemon does not list this request for this agent",
        });
      }
      owner = entry.agentId;
      if (entry.state === "held") {
        return outcome("granted", heldNextAction(entry, opts.inBash), {
          autoClaimed: false,
          entry,
        });
      }
      if (entry.state === "paused") {
        return outcome("paused", "The offer expired or was declined and the request is paused. Call rejoin(request_id) when you are ready to wait again.", {
          entry,
        });
      }
      if (entry.state !== "offered") {
        lastQueued = entry;
        return undefined;
      }
      if (signal?.aborted) throw new WaitAbortedError();
      try {
        const claimed = (await client.request("claim", { offerToken: entry.offerToken, ...caller }, { signal })) as { entry: OwnerEntrySnapshot };
        return outcome("granted", `Permit claimed for you. ${startWork(opts.inBash)}`, {
          autoClaimed: true,
          entry: claimed.entry,
        });
      } catch (err) {
        if (signal?.aborted) throw new WaitAbortedError();
        if (attempt > 0) throw err;
      }
    }
    return undefined;
  };

  let failure: unknown;
  const giveBack = new GiveBackWindow();
  while (true) {
    if (signal?.aborted) throw new WaitAbortedError();

    try {
      const ended = await endedByEvent();
      if (ended) return ended;
    } catch {
      /* transient — the daemon's state below is the source of truth */
    }
    try {
      const resolved = await resolvedByState();
      const claimedByAnother = resolved?.autoClaimed === false && resolved.entry?.phase === "claimed";
      if (resolved && !claimedByAnother) return resolved;
      unsettled = resolved;
      failure = undefined;
    } catch (err) {
      if (err instanceof WaitAbortedError) throw err;
      failure = err;
    }

    const remain = deadline - Date.now();
    const over = checkOnly || remain <= 0;
    const startDeadline = unsettled?.entry?.startDeadline;
    if (!giveBack.lookAgain(unsettled !== undefined, startDeadline) || over) {
      const stands = !failure || startDeadline === undefined || Date.now() < startDeadline;
      if (unsettled && stands) return unsettled;
      unsettled = undefined;
    }
    if (over) break;
    await sleep(Math.min(unsettled ? GIVE_BACK_POLL_MS : pollMs, remain), signal);
  }

  // ---- timed out (or check-only) ----
  if (failure || !lastQueued) {
    return outcome("still_queued", "The daemon did not answer; a queued request survives its restart. Check load-lock status, then call wait_for_turn again.", {
      entry: lastQueued,
      queuePosition: lastQueued?.position,
      detail: `state unknown at the end of the wait, any position is the last one seen: ${(failure as Error | undefined)?.message ?? "no answer"}`,
    });
  }
  const entry = lastQueued;

  let holders: EntrySnapshot[] | undefined;
  let queueLength: number | undefined;
  try {
    const st = (await client.request("status", { pool: entry.pool })) as StatusResult;
    const pool = st.pools.find((p) => p.pool === entry.pool);
    holders = pool?.holders;
    queueLength = pool?.queue.length;
  } catch {
    /* best-effort enrichment */
  }
  return outcome(
    "still_queued",
    `Still queued at position ${entry.position ?? "?"} of ${queueLength ?? "?"}${entry.expectedStart ? ` (${startText(entry.expectedStart, Date.now())})` : ""} — call wait_for_turn again to keep sleeping, or cancel to give up. This wait held no capacity.`,
    { entry, queuePosition: entry.position, queueLength, holders },
  );
}
