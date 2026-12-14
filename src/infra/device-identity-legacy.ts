import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  validateStoredDeviceIdentity,
  type StoredDeviceIdentity,
} from "./device-identity-store.js";
import {
  decodeCanonicalBase64OrBase64Url,
  deriveEd25519PrivateKeyRaw,
  deriveEd25519PublicKeyRaw,
  ed25519PrivateKeyPemFromRaw,
  ed25519PublicKeyPemFromRaw,
} from "./ed25519-signature.js";

export type NormalizedLegacyDeviceIdentity = StoredDeviceIdentity;

function normalizeLegacyCreatedAtMs(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : Date.now();
}

function normalizeLegacyKeyPair(params: {
  createdAtMs: number;
  privateKeyPem: string;
  publicKeyPem: string;
}): NormalizedLegacyDeviceIdentity | null {
  try {
    const publicKeyRaw = deriveEd25519PublicKeyRaw(params.publicKeyPem);
    const privateKeyRaw = deriveEd25519PrivateKeyRaw(params.privateKeyPem);
    const publicKeyPem = ed25519PublicKeyPemFromRaw(publicKeyRaw);
    const privateKeyPem = ed25519PrivateKeyPemFromRaw(privateKeyRaw);
    const normalized = {
      deviceId: createHash("sha256").update(publicKeyRaw).digest("hex"),
      publicKeyPem,
      privateKeyPem,
      createdAtMs: params.createdAtMs,
    };
    validateStoredDeviceIdentity(normalized);
    return normalized;
  } catch {
    return null;
  }
}

export function normalizeLegacyDeviceIdentity(
  value: unknown,
): NormalizedLegacyDeviceIdentity | null {
  if (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.deviceId === "string" &&
    typeof value.publicKeyPem === "string" &&
    typeof value.privateKeyPem === "string"
  ) {
    return normalizeLegacyKeyPair({
      createdAtMs: normalizeLegacyCreatedAtMs(value.createdAtMs),
      privateKeyPem: value.privateKeyPem,
      publicKeyPem: value.publicKeyPem,
    });
  }
  if (
    isRecord(value) &&
    !("version" in value) &&
    typeof value.deviceId === "string" &&
    typeof value.publicKey === "string" &&
    typeof value.privateKey === "string"
  ) {
    try {
      const publicKeyRaw = decodeCanonicalBase64OrBase64Url(value.publicKey);
      const privateKeyRaw = decodeCanonicalBase64OrBase64Url(value.privateKey);
      return normalizeLegacyKeyPair({
        createdAtMs: normalizeLegacyCreatedAtMs(value.createdAtMs),
        privateKeyPem: ed25519PrivateKeyPemFromRaw(privateKeyRaw),
        publicKeyPem: ed25519PublicKeyPemFromRaw(publicKeyRaw),
      });
    } catch {
      return null;
    }
  }
  return null;
}
