/** What an ended session leaves behind: its requests that hold no permit. */
import type { RequestOptions } from "./client.js";
import type { OwnerEntrySnapshot, PendingResult } from "./protocol.js";

interface Requester {
  request(method: string, params: Record<string, unknown>, opts: RequestOptions): Promise<any>;
}

/** A request a session made under another agent id than its own. */
export interface RequestAs {
  requestId: string;
  agentId: string;
}

/**
 * Cancels the queued, paused and offered requests of an agent, never a held
 * permit, nor what another harness process acquired under the same agent id:
 * a session can be open in two, and a harness started from it inherits its id.
 * Of `made`, whose calls named this agent id as their session, a request that
 * another session relies on keeps its place.
 * Starts no daemon: without one, the requests stay in the journal.
 */
export async function cancelWaiting(client: Requester, owner: { agentId: string; harness?: string }, made: RequestAs[] = []): Promise<void> {
  const pending = (of: { agentId: string; harness?: string }): Promise<PendingResult> => client.request("pending", of, { spawnDaemon: false });
  const elsewhere = (harness?: string) => harness !== undefined && owner.harness !== undefined && harness !== owner.harness;
  const own = pending(owner).then(({ queue, paused, offers }) => {
    const cancels = (entries: OwnerEntrySnapshot[]) => entries.filter((e) => !elsewhere(e.harness)).map(({ requestId }) => ({ ...owner, requestId }));
    return { waiting: cancels([...queue, ...paused]), offered: cancels(offers) };
  });
  const others = [...new Set(made.map((r) => r.agentId))].map(async (agentId) => {
    const { queue, paused, offers } = await pending({ agentId });
    const ids = new Set(made.filter((r) => r.agentId === agentId).map((r) => r.requestId));
    const cancels = (entries: OwnerEntrySnapshot[]) => entries.filter((e) => ids.has(e.requestId)).map(({ requestId }) => ({ agentId, requestId, endedSession: owner.agentId }));
    return { waiting: cancels([...queue, ...paused]), offered: cancels(offers) };
  });
  const found = await Promise.all([own, ...others]);
  // Offers last: the capacity one frees goes to the head of the queue, which must not be of this session.
  const cancels = [...found.flatMap((f) => f.waiting), ...found.flatMap((f) => f.offered)];
  await Promise.allSettled(cancels.map((params) => client.request("cancel", params, { spawnDaemon: false })));
}
