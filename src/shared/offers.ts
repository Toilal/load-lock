/** The offers an agent can claim: in the results of its tools, and behind the events a watcher gets. */
import { setTimeout as delay } from "node:timers/promises";
import type { RequestOptions } from "./client.js";
import type { MachineEvent, OwnerEntrySnapshot, PendingResult } from "./protocol.js";

interface OfferSource {
  request(method: string, params: Record<string, unknown>, opts?: RequestOptions): Promise<any>;
}

/** Longest a tool result waits for the offers: starting or reaching a daemon can take much longer. */
const ASK_OFFERS_MS = 2_000;

/** A tool result with the agent's outstanding offers, if any. Without `pending`, the daemon is asked for them. */
export async function withOffers(
  client: OfferSource,
  agentId: string,
  result: Record<string, unknown>,
  pending = result.pending as PendingResult | undefined,
): Promise<Record<string, unknown>> {
  const offers = pending ? pending.offers : await askOffers(client, agentId);
  return offers?.length ? { ...result, offers } : result;
}

/** What the daemon answers the agent, as a tool result with its offers. */
export async function requestWithOffers(
  client: OfferSource,
  agentId: string,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { pending, ...result } = await client.request(method, params, { agentId });
  return withOffers(client, agentId, result, pending);
}

/** Undefined when the daemon does not answer in time. */
async function askOffers(client: OfferSource, agentId: string): Promise<OwnerEntrySnapshot[] | undefined> {
  const asked = client.request("pending", { agentId }).then(
    (res: PendingResult) => res.offers,
    () => undefined,
  );
  const answered = new AbortController();
  const late = delay(ASK_OFFERS_MS, undefined, { signal: answered.signal }).catch(() => undefined);
  return Promise.race([asked, late]).finally(() => answered.abort());
}

/**
 * The offer of an `offered` event. A pushed one carries its token; one caught
 * up on after a disconnection does not, and may be claimed or expired since:
 * undefined when it no longer stands. Starts no daemon.
 */
export async function standingOffer(
  client: OfferSource,
  ev: MachineEvent,
): Promise<Pick<OwnerEntrySnapshot, "offerToken" | "offerExpiresAt"> | undefined> {
  if (ev.offerToken) return { offerToken: ev.offerToken, offerExpiresAt: ev.entry?.offerExpiresAt };
  const { offers } = (await client.request("pending", { agentId: ev.targetAgent }, { spawnDaemon: false })) as PendingResult;
  return offers.find((o) => o.requestId === ev.entry?.requestId);
}
