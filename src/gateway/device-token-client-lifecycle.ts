import type { DevicePairingCommitReceipt } from "../infra/device-pairing-read.types.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { invalidateGatewayPolicyClient } from "./server/ws-policy-close.js";
import type { GatewayWsClient } from "./server/ws-types.js";

export function retireSupersededDeviceTokenClients(
  clients: Iterable<GatewayWsClient>,
  retired: NonNullable<DevicePairingCommitReceipt["retiredTokens"]>,
): void {
  for (const client of clients) {
    const accepted = client.internal?.operatorDeviceTokenIdentity;
    if (
      !client.isDeviceTokenAuth ||
      !accepted ||
      !retired.some(
        ({ role, identity }) =>
          role === (client.connect.role ?? "operator") &&
          identity.deviceId === accepted.deviceId &&
          identity.key === accepted.key,
      )
    ) {
      continue;
    }
    invalidateGatewayPolicyClient(client, {
      reason: "device-token-replaced",
      code: 4001,
      message: "device credential changed",
      revokeSource: false,
    });
  }
}

/** Retire the connected authority held by replaced or revoked role tokens. */
export function retireDeviceTokenClients(
  context: Pick<GatewayRequestContext, "invalidateClientsForDevice" | "disconnectClientsForDevice">,
  deviceId: string,
  roles: readonly string[],
  reason: "device-token-rotated" | "device-token-revoked",
): void {
  // Fence buffered requests synchronously; defer socket closure so the caller
  // can finish an in-band rotation response in this same synchronous turn.
  for (const role of roles) {
    context.invalidateClientsForDevice?.(deviceId, { role, reason });
  }
  queueMicrotask(() => {
    for (const role of roles) {
      context.disconnectClientsForDevice?.(deviceId, { role });
    }
  });
}
