/** What an ended session leaves behind: its requests that hold no permit. */
import type { PendingResult } from "./protocol.js";

interface Requester {
  request(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<any>;
}

/**
 * Cancels the queued, paused and offered requests of an agent, never a held
 * permit, nor what another harness process acquired under the same agent id:
 * a session can be open in two, and a harness started from it inherits its id.
 */
export async function cancelWaiting(client: Requester, owner: { agentId: string; harness?: string }, timeoutMs?: number): Promise<void> {
  const { queue, paused, offers } = (await client.request("pending", owner, timeoutMs)) as PendingResult;
  // Offers last: the capacity one frees goes to the head of the queue, which must not be of this agent.
  const elsewhere = (harness?: string) => harness !== undefined && owner.harness !== undefined && harness !== owner.harness;
  const own = [...queue, ...paused, ...offers].filter((e) => !elsewhere(e.harness));
  const cancels = own.map(({ requestId }) => client.request("cancel", { ...owner, requestId }, timeoutMs));
  await Promise.allSettled(cancels);
}
