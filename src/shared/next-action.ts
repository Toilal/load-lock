import type { AcquireResult, EndCause, ExpectedStart, HolderAhead, OwnerEntrySnapshot, ReleaseResult, WaitsFor } from "./protocol.js";
import { BASH_START } from "./bash-start.js";
import { fmtDuration, roughDuration } from "./text.js";

/** What to do with a permit just obtained. */
export const START_WORK =
  "Start the heavy work now via run_with_permit (best: it releases the permit itself), or start it yourself with attach_pid right after starting a background process, or mark_started right before a command that blocks you, then release when done.";

const START_WORK_IN_BASH = `Start the heavy work now with the Bash tool: ${BASH_START} (several commands: chained with &&, never ;). The permit is released by itself once the work has ended. Before you stop that work yourself, run load-lock mark-stopping --permit <permit-token>, so that its short run is not learnt.`;

/** `inBash`: see startsInBash. */
export const startWork = (inBash = false): string => (inBash ? START_WORK_IN_BASH : START_WORK);

/** What to do with a permit already held, whose work may be running. */
export function heldNextAction(entry: Pick<OwnerEntrySnapshot, "phase"> | null, inBash = false): string {
  if (entry?.phase === "running_tracked") return "You hold the permit and its work is already running: do not start it again. Sleep with wait_for_completion(request_id).";
  if (entry?.phase === "running_untracked") return "You hold the permit and its work is marked as started: do not start it again. Release when it has ended.";
  return `You hold the permit. ${startWork(inBash)}`;
}

const ACQUIRE: Record<Exclude<AcquireResult["state"], "granted">, string> = {
  queued: "Keep doing light work. Capacity will be offered to you in FIFO order; check pending() at tool boundaries or pass wait_ms next time.",
  paused: "Your request was paused (offer expired or declined). Call rejoin(request_id) when ready to queue again.",
  denied: "No capacity, or others wait for it, and you are not queued: do not start the heavy work. Retry later, or call acquire without subscribe_if_busy: false to queue.",
};

/** What an agent does next, by the state of its `acquire`. plugins/hermes/tools.py says the same with its own tool names. */
export function acquireNextAction({ state, entry }: Pick<AcquireResult, "state" | "entry">, inBash = false): string {
  return state === "granted" ? heldNextAction(entry, inBash) : ACQUIRE[state];
}

/** "starts in ~6m". */
function startWords({ at, atLeast, overdue }: ExpectedStart, now: number): string {
  if (overdue || at <= now) return "may start any moment";
  return `${atLeast ? "not before" : "starts in"} ~${roughDuration(at - now)}`;
}

/** The same, for a line of the queue: a "?" marks a start that little is known of. */
export function startText(start: ExpectedStart, now: number): string {
  const sure = start.confidence === "good" || start.atLeast || start.at <= now;
  return startWords(start, now) + (sure ? "" : "?");
}

/** What a request waits for: "another job: ...". */
export const waitsForText = ({ for: what, why }: WaitsFor): string => `${what === "machine" ? "the machine" : "another job"}: ${why}`;

/** What a queued agent is told of its wait: when it should start, else what is known of the holder expected to end first. It names nobody: the free text of another agent is not quoted. */
export function waitEstimate({ entry, ahead }: { entry: Pick<OwnerEntrySnapshot, "expectedStart"> | null; ahead?: HolderAhead }, now = Date.now()): string | undefined {
  const start = entry?.expectedStart;
  if (start) {
    const doubt = start.confidence === "good" ? "" : ", from little that is known of the work ahead";
    return `This request: ${startWords(start, now)}. It is an estimate${doubt}: tell it to your user, but start nothing before you hold the permit.`;
  }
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
export function releaseNote({ releasedNow, entry }: ReleaseResult, inBash = false): string {
  if (releasedNow) return "Permit released; queued agents will be offered capacity.";
  const taken = entry?.endCause && TAKEN_BACK[entry.endCause];
  if (!taken) return "Already released (idempotent).";
  const next = taken.next && inBash ? `start the work with the Bash tool as soon as you have the permit: ${BASH_START}` : taken.next;
  return `This permit had already been taken back: ${taken.why}. Other heavy work may have overlapped yours since.${next ? ` Next time, ${next}.` : ""}`;
}
