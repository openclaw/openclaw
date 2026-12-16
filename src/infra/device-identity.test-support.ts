import type { DeviceIdentityStoreOptions } from "./device-identity-store-options.js";
import { readStoredDeviceIdentityReadOnly, type DeviceIdentity } from "./device-identity-store.js";

export function loadDeviceIdentityIfPresent(
  options: DeviceIdentityStoreOptions = {},
): DeviceIdentity | null {
  const stored = readStoredDeviceIdentityReadOnly(options);
  if (stored) {
    return {
      deviceId: stored.deviceId,
      publicKeyPem: stored.publicKeyPem,
      privateKeyPem: stored.privateKeyPem,
    };
  }
  return null;
}
