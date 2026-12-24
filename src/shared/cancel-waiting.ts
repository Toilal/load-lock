/** What an ended session leaves behind: its requests that hold no permit. */
import type { PendingResult } from "./protocol.js";

interface Requester {
  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>;
}

/** Cancels the queued, paused and offered requests of an agent, never a held permit. */
export async function cancelWaiting(client: Requester, owner: { agentId: string; harness?: string }, timeoutMs?: number): Promise<void> {
  const { queue, paused, offers } = (await client.request("pending", owner, timeoutMs)) as PendingResult;
  // Offers last: the capacity one frees goes to the head of the queue, which must not be of this agent.
  const cancels = [...queue, ...paused, ...offers].map(({ requestId }) => client.request("cancel", { ...owner, requestId }, timeoutMs));
  await Promise.allSettled(cancels);
}
