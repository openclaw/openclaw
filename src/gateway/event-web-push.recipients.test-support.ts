import type { PairedDevice } from "../infra/device-pairing.types.js";
import type { BoundWebPushSubscription } from "../infra/push-web.js";

export function makeSubscription(
  deviceId: string,
  userProfileId: string,
  devicePreferences: BoundWebPushSubscription["devicePreferences"] = {
    enabled: true,
    label: "",
    categories: { scheduledTaskFailed: true },
  },
): BoundWebPushSubscription {
  return {
    subscriptionId: `subscription-${deviceId}`,
    endpoint: `https://push.example.test/${deviceId}`,
    keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
    createdAtMs: 1,
    updatedAtMs: 1,
    deviceId,
    userProfileId,
    devicePreferences,
  };
}

export function pairedOperator(deviceId: string, scopes: string[]) {
  return {
    deviceId,
    roles: ["operator"],
    approvedScopes: scopes,
    tokens: { operator: { role: "operator", scopes } },
  };
}

export function pairingSnapshot(
  readPaired: () => readonly PairedDevice[],
): typeof import("../infra/device-pairing-worker.js").withCurrentDevicePairingSnapshot {
  return async (_stateDir, prepare, preparePublication, withPublication) => {
    await preparePublication?.();
    const paired = readPaired();
    const start = () => ({ value: prepare(paired)?.start() });
    return (withPublication ? await withPublication(start) : start()).value;
  };
}
