import type { PairedDeviceMetadataPatch } from "./device-pairing-core.types.js";
import type { DeviceAuthToken, PairedDevice } from "./device-pairing.types.js";

export type DevicePairingAccessIdentity = Pick<PairedDevice, "publicKey" | "approvedAtMs">;

const ACTIVITY_INTERVAL_MS = 60_000;

export function deviceTokenActivityDue(entry: DeviceAuthToken, usedAtMs: number, nowMs = usedAtMs) {
  const last = entry.lastUsedAtMs;
  if (
    last === undefined ||
    last > Math.max(usedAtMs, nowMs) ||
    usedAtMs - last >= ACTIVITY_INTERVAL_MS
  ) {
    return "due";
  }
  return entry.rotatedAtMs !== undefined && last <= entry.rotatedAtMs && last < usedAtMs
    ? "rotation"
    : undefined;
}

export function pairedDeviceMetadataChanged(
  device: PairedDevice,
  patch: Partial<PairedDeviceMetadataPatch>,
): boolean {
  return (
    ["displayName", "operatorLabel", "platform", "clientId", "clientMode", "remoteIp"] as const
  ).some((key) => key in patch && device[key] !== patch[key]);
}

export function preparePairedDeviceAccessPatch(
  device: PairedDevice,
  patch: Partial<PairedDeviceMetadataPatch>,
): Partial<PairedDeviceMetadataPatch> | undefined {
  if (
    !pairedDeviceMetadataChanged(device, patch) &&
    (patch.lastSeenAtMs === undefined ||
      patch.lastSeenAtMs - (device.lastSeenAtMs ?? 0) < ACTIVITY_INTERVAL_MS)
  ) {
    return undefined;
  }
  return patch;
}
