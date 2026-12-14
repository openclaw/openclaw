import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";

export function invalidatePrReader(connId: string, broadcast: GatewayBroadcastToConnIdsFn): void {
  broadcast("sessions.changed", { reason: "profile-identity" }, new Set([connId]));
}

export function enqueuePrDelivery(
  owner: { delivery?: Promise<void> },
  deliver: () => Promise<void>,
): Promise<void> {
  const delivery = (owner.delivery ?? Promise.resolve()).then(deliver).finally(() => {
    if (owner.delivery === delivery) {
      delete owner.delivery;
    }
  });
  owner.delivery = delivery;
  return delivery;
}
