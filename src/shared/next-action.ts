import type { AcquireResult, EndCause, ReleaseResult } from "./protocol.js";

/** What to do with a permit just obtained. */
export const START_WORK =
  "Start the heavy work now via run_with_permit (best: it releases the permit itself), or start it yourself with attach_pid right after starting a background process, or mark_started right before a command that blocks you, then release when done.";

const ACQUIRE: Record<AcquireResult["state"], string> = {
  granted: `You hold the permit. ${START_WORK}`,
  offered: "You have a reserved offer: call claim(offer_token) NOW — it expires and capacity passes to the next waiter.",
  queued: "Keep doing light work. Capacity will be offered to you in FIFO order; check pending() at tool boundaries or pass wait_ms next time.",
  paused: "Your request was paused (offer expired or declined). Call rejoin(request_id) when ready to queue again.",
  denied: "No capacity, and you are not queued: do not start the heavy work. Retry later, or call acquire without subscribe_if_busy: false to queue.",
};

/** What an agent does next, by the state of its `acquire`. plugins/hermes/tools.py says the same with its own tool names. */
export function acquireNextAction(state: AcquireResult["state"]): string {
  return ACQUIRE[state];
}

const TAKEN_BACK: Partial<Record<EndCause, { why: string; next?: string }>> = {
  start_deadline: {
    why: "it was not started within the start deadline",
    next: "start the work via run_with_permit, or call attach_pid right after starting a background process, or mark_started right before a command that blocks you",
  },
  lease_expired: {
    why: "no heartbeat of its agent came in time",
    next: "start the work via run_with_permit or attach_pid, which hold the permit as long as the processes run",
  },
  admin: { why: "it was force-released through load-lock's recovery command" },
};

/** What a `release` did. Daemons up to 1.7.4 send no `endCause`. */
export function releaseNote({ releasedNow, entry }: ReleaseResult): string {
  if (releasedNow) return "Permit released; queued agents will be offered capacity.";
  const taken = entry?.endCause && TAKEN_BACK[entry.endCause];
  if (!taken) return "Already released (idempotent).";
  return `This permit had already been taken back: ${taken.why}. Other heavy work may have overlapped yours since.${taken.next ? ` Next time, ${taken.next}.` : ""}`;
}
