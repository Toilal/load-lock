import type { AcquireResult } from "./protocol.js";

const ACQUIRE: Record<AcquireResult["state"], string> = {
  granted: "You hold the permit. Start the heavy work now via run_with_permit (best), attach_pid, or mark_started; release when done.",
  offered: "You have a reserved offer: call claim(offer_token) NOW — it expires and capacity passes to the next waiter.",
  queued: "Keep doing light work. Capacity will be offered to you in FIFO order; check pending() at tool boundaries or pass wait_ms next time.",
  paused: "Your request was paused (offer expired or declined). Call rejoin(request_id) when ready to queue again.",
  denied: "No capacity, and you are not queued: do not start the heavy work. Retry later, or call acquire without subscribe_if_busy: false to queue.",
};

/** What an agent does next, by the state of its `acquire`. plugins/hermes/tools.py says the same with its own tool names. */
export function acquireNextAction(state: AcquireResult["state"]): string {
  return ACQUIRE[state];
}
