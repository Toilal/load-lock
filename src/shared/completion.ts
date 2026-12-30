/** What a wait for the end of a job answers, for the daemon and for the clients of daemons without `wait_for_completion`. */
import type { EndCause, EntrySnapshot, MachineEvent, WaitForCompletionResult } from "./protocol.js";

/** A completion result, without the times of the wait that got it. */
type CompletionOutcome = Omit<WaitForCompletionResult, "waitedMs">;

export const JOB_DONE_NEXT_ACTION = "job finished and the permit is released — capacity is free; proceed with the next step";

/** The `nextAction` for a permit that no work started under. */
export const START_FIRST = "permit is held but no process is attached yet — start the job first via run_with_permit, or start it yourself and call attach_pid";

const WHEN_HELD: Record<Exclude<NonNullable<EntrySnapshot["phase"]>, "running_tracked">, string> = {
  claimed: START_FIRST,
  running_untracked:
    "permit is running untracked (no process association) — completion is not observable; check on your work directly, and release when it has ended",
};

/** The checkpoint of a job that still runs; `waited` is false for a check-only call. */
export function stillRunning(waited: boolean): Pick<WaitForCompletionResult, "state" | "nextAction" | "detail"> {
  return waited
    ? { state: "still_running", nextAction: "job still running — call wait_for_completion again to keep sleeping honestly", detail: "wait budget elapsed" }
    : {
        state: "still_running",
        nextAction: "job still running — call wait_for_completion again (with a timeout) to sleep until it finishes",
        detail: "check-only",
      };
}

/** How the job of a request ended, or why no end can be seen; undefined while it runs. `detail` is the text of its last event. */
export function completionOutcome(
  entry: Pick<EntrySnapshot, "requestId" | "state" | "phase" | "since" | "startedAt" | "endCause">,
  detail?: string,
): CompletionOutcome | undefined {
  const { requestId, startedAt, endCause: cause } = entry;
  const unknown = (nextAction: string, why = detail): CompletionOutcome => ({ state: "job_unknown", cause, requestId, startedAt, nextAction, detail: why });

  if (entry.state === "held") {
    if (entry.phase === "running_tracked") return undefined;
    return unknown(WHEN_HELD[entry.phase ?? "claimed"], `held permit in phase "${entry.phase}"`);
  }
  if (entry.state === "cancelled") return unknown("the request was cancelled — re-acquire before running more heavy work");
  if (entry.state !== "released") {
    return unknown(
      "no tracked job is running for this request id — verify the id or acquire + start a job first",
      `request is in state "${entry.state}"`,
    );
  }
  switch (cause) {
    case "released":
    case "job_ended":
      return {
        state: "finished",
        cause,
        requestId,
        startedAt,
        durationMs: startedAt !== undefined ? entry.since - startedAt : undefined,
        permitReleased: true,
        nextAction: JOB_DONE_NEXT_ACTION,
        detail,
      };
    case "admin":
      return {
        state: "stopped_by_request",
        cause,
        requestId,
        startedAt,
        nextAction: "the permit was force-released by an admin — re-acquire before running more heavy work",
        detail,
      };
    default:
      return unknown("the permit was reclaimed before completion could be observed — re-acquire before running more heavy work");
  }
}

/** How the permit of an event ended. Daemons up to 1.7.4 send no `endCause`, and tell a force-release in the text only. */
export function endCauseOf({ type, entry, detail }: MachineEvent): EndCause | undefined {
  if (entry?.endCause) return entry.endCause;
  if (type === "released") return "released";
  if (type === "auto_released") return "job_ended";
  return type === "reclaimed" && detail?.includes("admin") ? "admin" : undefined;
}
