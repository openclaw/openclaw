import type { InternalSessionEntry } from "./types.js";

// Inspection and settlement must identify the same delivery, including after
// a rollover or replacement of the pending intent within one session.
export function findPendingFinalDelivery(
  entry: InternalSessionEntry | undefined,
  input: { sessionId: string; intentId: string; deliveryId: string },
) {
  const pending = entry?.pendingFinalDelivery;
  const deliveries = pending?.deliveries;
  if (entry?.sessionId !== input.sessionId || pending?.intentId !== input.intentId || !deliveries) {
    return undefined;
  }
  const index = deliveries.findIndex(({ id }) => id === input.deliveryId);
  return index < 0 ? undefined : { pending, deliveries, index };
}
