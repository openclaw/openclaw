/// <reference lib="es2026.typedarrays" />

import { getSafeLocalStorage } from "../../local-storage.ts";
import { base64ToBytes } from "../bytes-base64.ts";
import {
  DEVICE_IDENTITY_STORAGE_KEY,
  readStoredDeviceIdentity,
  type DeviceIdentity,
} from "./device-storage.ts";
export {
  loadDeviceAuthToken,
  loadCurrentDeviceAuthToken,
  storeDeviceAuthToken,
  clearDeviceAuthToken,
} from "./device-storage.ts";
export type {
  DeviceTokenSummary,
  PairedDevice,
  PendingDevice,
} from "../../../../src/gateway/device-pairing-list.types.js";
type StoredIdentity = DeviceIdentity & { version: 1; createdAtMs: number };

function base64UrlEncode(bytes: Uint8Array): string {
  return bytes.toBase64({ alphabet: "base64url", omitPadding: true });
}

function base64UrlDecode(input: string): Uint8Array {
  const normalized = input.replaceAll("-", "+").replaceAll("_", "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  return base64ToBytes(padded);
}

async function fingerprintPublicKey(publicKey: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    const hash = await subtle.digest("SHA-256", publicKey.slice().buffer);
    return new Uint8Array(hash).toHex();
  }
  const { sha256 } = await import("@noble/hashes/sha2.js");
  return sha256(publicKey).toHex();
}

async function generateIdentity(): Promise<DeviceIdentity> {
  const privateKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const { getPublicKeyAsync } = await import("./device-signing.runtime.ts");
  const publicKey = await getPublicKeyAsync(privateKey);
  const deviceId = await fingerprintPublicKey(publicKey);
  return {
    deviceId,
    publicKey: base64UrlEncode(publicKey),
    privateKey: base64UrlEncode(privateKey),
  };
}

export function peekStoredDeviceIdentityId(): string | null {
  return (
    activeDeviceIdentityId ?? readStoredDeviceIdentity(getSafeLocalStorage())?.deviceId ?? null
  );
}

let sessionDeviceIdentity: DeviceIdentity | null = null;
let activeDeviceIdentityId: string | null = null;

export async function loadOrCreateDeviceIdentity(): Promise<DeviceIdentity> {
  let started = false;
  try {
    const locks = globalThis.navigator?.locks;
    if (locks) {
      return await locks.request(DEVICE_IDENTITY_STORAGE_KEY, () => {
        started = true;
        return loadOrCreateDeviceIdentityUnlocked();
      });
    }
  } catch (error) {
    if (started) {
      throw error;
    }
  }
  return loadOrCreateDeviceIdentityUnlocked();
}

async function loadOrCreateDeviceIdentityUnlocked(): Promise<DeviceIdentity> {
  const storage = getSafeLocalStorage();
  const parsed = readStoredDeviceIdentity(storage);
  try {
    if (parsed) {
      const derivedId = await fingerprintPublicKey(base64UrlDecode(parsed.publicKey));
      if (derivedId !== parsed.deviceId) {
        const updated: StoredIdentity = {
          ...parsed,
          deviceId: derivedId,
        };
        storage?.setItem(DEVICE_IDENTITY_STORAGE_KEY, JSON.stringify(updated));
      }
      activeDeviceIdentityId = derivedId;
      return {
        deviceId: derivedId,
        publicKey: parsed.publicKey,
        privateKey: parsed.privateKey,
      };
    }
  } catch {}

  if (sessionDeviceIdentity) {
    activeDeviceIdentityId = sessionDeviceIdentity.deviceId;
    return sessionDeviceIdentity;
  }
  const identity = await generateIdentity();
  const stored: StoredIdentity = {
    version: 1,
    ...identity,
    createdAtMs: Date.now(),
  };
  try {
    storage?.setItem(DEVICE_IDENTITY_STORAGE_KEY, JSON.stringify(stored));
  } catch {}
  sessionDeviceIdentity = identity;
  activeDeviceIdentityId = identity.deviceId;
  return identity;
}

export async function signDevicePayload(privateKeyBase64Url: string, payload: string) {
  const { signAsync } = await import("./device-signing.runtime.ts");
  const key = base64UrlDecode(privateKeyBase64Url);
  const data = new TextEncoder().encode(payload);
  const sig = await signAsync(data, key);
  return base64UrlEncode(sig);
}
