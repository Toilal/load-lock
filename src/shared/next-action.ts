import type { AcquireResult, EndCause, HolderAhead, OwnerEntrySnapshot, ReleaseResult } from "./protocol.js";
import { fmtDuration } from "./text.js";

/** What to do with a permit just obtained. */
export const START_WORK =
  "Start the heavy work now via run_with_permit (best: it releases the permit itself), or start it yourself with attach_pid right after starting a background process, or mark_started right before a command that blocks you, then release when done.";

/** What to do with a permit already held, whose work may be running. */
export function heldNextAction(entry: Pick<OwnerEntrySnapshot, "phase"> | null): string {
  if (entry?.phase === "running_tracked") return "You hold the permit and its work is already running: do not start it again. Sleep with wait_for_completion(request_id).";
  if (entry?.phase === "running_untracked") return "You hold the permit and its work is marked as started: do not start it again. Release when it has ended.";
  return `You hold the permit. ${START_WORK}`;
}

const ACQUIRE: Record<Exclude<AcquireResult["state"], "granted">, string> = {
  queued: "Keep doing light work. Capacity will be offered to you in FIFO order; check pending() at tool boundaries or pass wait_ms next time.",
  paused: "Your request was paused (offer expired or declined). Call rejoin(request_id) when ready to queue again.",
  denied: "No capacity, or others wait for it, and you are not queued: do not start the heavy work. Retry later, or call acquire without subscribe_if_busy: false to queue.",
};

/** What an agent does next, by the state of its `acquire`. plugins/hermes/tools.py says the same with its own tool names. */
export function acquireNextAction({ state, entry }: Pick<AcquireResult, "state" | "entry">): string {
  return state === "granted" ? heldNextAction(entry) : ACQUIRE[state];
}

/** What is known of the holder expected to end first. It names nobody: the free text of another agent is not quoted. */
export function waitEstimate(ahead: HolderAhead | undefined): string | undefined {
  return ahead && `Estimate for one holder, not for your whole wait: its work usually takes ~${fmtDuration(ahead.usualHoldMs)}, and it has held its permit for ${fmtDuration(ahead.heldForMs)}.`;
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
