/** What a watcher needs to claim the offer an event announces. */
import type { MachineEvent, OwnerEntrySnapshot, PendingResult } from "./protocol.js";

interface OfferSource {
  request(method: string, params: Record<string, unknown>): Promise<any>;
}

/**
 * The offer of an `offered` event. A pushed one carries its token; one caught
 * up on after a disconnection does not, and may be claimed or expired since:
 * undefined when it no longer stands.
 */
export async function standingOffer(
  client: OfferSource,
  ev: MachineEvent,
): Promise<Pick<OwnerEntrySnapshot, "offerToken" | "offerExpiresAt"> | undefined> {
  if (ev.offerToken) return { offerToken: ev.offerToken, offerExpiresAt: ev.entry?.offerExpiresAt };
  const { offers } = (await client.request("pending", { agentId: ev.targetAgent })) as PendingResult;
  return offers.find((o) => o.requestId === ev.entry?.requestId);
}
