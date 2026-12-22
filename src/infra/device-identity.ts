import crypto from "node:crypto";
import {
  resolveDeviceIdentityStore,
  type DeviceIdentityStoreOptions,
} from "./device-identity-store-options.js";
import {
  generateStoredDeviceIdentity,
  insertStoredDeviceIdentityIfAbsent,
  readStoredDeviceIdentity,
  readStoredDeviceIdentityReadOnly,
  type DeviceIdentity,
  type StoredDeviceIdentity,
} from "./device-identity-store.js";
import { normalizeEd25519PublicKeyBase64Url, verifyEd25519Signature } from "./ed25519-signature.js";
import { pathMayExistSync } from "./path-existence.js";

export type { DeviceIdentity } from "./device-identity-store.js";
export {
  normalizeEd25519PublicKeyBase64Url as normalizeDevicePublicKeyBase64Url,
  publicKeyRawBase64UrlFromEd25519Pem as publicKeyRawBase64UrlFromPem,
  signEd25519Payload as signDevicePayload,
} from "./ed25519-signature.js";

function toDeviceIdentity(stored: StoredDeviceIdentity): DeviceIdentity {
  return {
    deviceId: stored.deviceId,
    publicKeyPem: stored.publicKeyPem,
    privateKeyPem: stored.privateKeyPem,
  };
}

export function loadOrCreateDeviceIdentity(
  options: DeviceIdentityStoreOptions = {},
): DeviceIdentity {
  const resolved = resolveDeviceIdentityStore(options);
  const resolvedOptions: DeviceIdentityStoreOptions = {
    ...options,
    path: resolved.databasePath,
    identityKey: resolved.identityKey,
  };
  const existing = pathMayExistSync(resolved.databasePath)
    ? readStoredDeviceIdentity(resolvedOptions)
    : null;
  if (existing) {
    return toDeviceIdentity(existing);
  }

  const candidate = generateStoredDeviceIdentity();
  return toDeviceIdentity(insertStoredDeviceIdentityIfAbsent(candidate, resolvedOptions));
}

export function loadDeviceIdentityIfPresent(
  options: DeviceIdentityStoreOptions = {},
): DeviceIdentity | null {
  const stored = readStoredDeviceIdentityReadOnly(options);
  if (stored) {
    return toDeviceIdentity(stored);
  }
  return null;
}

export function deriveDeviceIdFromPublicKey(publicKey: string): string | null {
  try {
    const normalized = normalizeEd25519PublicKeyBase64Url(publicKey);
    if (!normalized) {
      return null;
    }
    const raw = Buffer.from(normalized, "base64url");
    return crypto.createHash("sha256").update(raw).digest("hex");
  } catch {
    return null;
  }
}

export function verifyDeviceSignature(
  publicKey: string,
  payload: string,
  signatureBase64Url: string,
): boolean {
  return verifyEd25519Signature({ publicKey, payload, signatureBase64Url });
}
