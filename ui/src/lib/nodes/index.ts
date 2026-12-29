/// <reference lib="es2026.typedarrays" />

import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import {
  DEVICE_AUTH_STORAGE_KEY_PREFIX,
  LEGACY_DEVICE_AUTH_STORAGE_KEY,
} from "../../../../src/shared/control-ui-storage.js";
import {
  type DeviceAuthEntry as SharedDeviceAuthEntry,
  type DeviceAuthStore as SharedDeviceAuthStore,
  normalizeDeviceAuthRole,
  normalizeDeviceAuthScopes,
} from "../../../../src/shared/device-auth.js";
import { getSafeLocalStorage } from "../../local-storage.ts";
import { base64ToBytes } from "../bytes-base64.ts";

export type {
  DeviceTokenSummary,
  PairedDevice,
  PendingDevice,
} from "../../../../src/gateway/device-pairing-list.types.js";

type StoredIdentity = DeviceIdentity & {
  version: 1;
  createdAtMs: number;
};

type DeviceIdentity = {
  deviceId: string;
  publicKey: string;
  privateKey: string;
};

type DeviceAuthEntry = SharedDeviceAuthEntry & { confirmOnBoot?: true };
type DeviceAuthStore = Omit<SharedDeviceAuthStore, "tokens"> & {
  tokens: Record<string, DeviceAuthEntry>;
};

const DEVICE_IDENTITY_STORAGE_KEY = "openclaw-device-identity-v1";

function deviceAuthStorageKey(gatewayUrl: string): string {
  return `${DEVICE_AUTH_STORAGE_KEY_PREFIX}${gatewayCredentialScope(gatewayUrl)}`;
}

function removeLegacyDeviceAuthStore(storage: Storage | null) {
  try {
    storage?.removeItem(LEGACY_DEVICE_AUTH_STORAGE_KEY);
  } catch {}
}

function parseDeviceAuthStore(raw: string | null): DeviceAuthStore | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as DeviceAuthStore;
    if (!parsed || parsed.version !== 1) {
      return null;
    }
    if (!parsed.deviceId || typeof parsed.deviceId !== "string") {
      return null;
    }
    if (!parsed.tokens || typeof parsed.tokens !== "object") {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

const unpersistedStores = new Map<string, DeviceAuthStore>();

function readStore(gatewayUrl: string): DeviceAuthStore | null {
  const unpersisted = unpersistedStores.get(deviceAuthStorageKey(gatewayUrl));
  if (unpersisted) {
    return unpersisted;
  }
  try {
    const storage = getSafeLocalStorage();
    const scopedKey = deviceAuthStorageKey(gatewayUrl);
    const scopedStore = parseDeviceAuthStore(storage?.getItem(scopedKey) ?? null);
    if (scopedStore) {
      removeLegacyDeviceAuthStore(storage);
      return scopedStore;
    }

    const legacyStore = parseDeviceAuthStore(
      storage?.getItem(LEGACY_DEVICE_AUTH_STORAGE_KEY) ?? null,
    );
    if (!legacyStore) {
      return null;
    }

    try {
      storage?.setItem(scopedKey, JSON.stringify(legacyStore));
      removeLegacyDeviceAuthStore(storage);
    } catch {}
    return legacyStore;
  } catch {
    return null;
  }
}

function writeStore(gatewayUrl: string, store: DeviceAuthStore) {
  const key = deviceAuthStorageKey(gatewayUrl);
  unpersistedStores.set(key, store);
  try {
    const storage = getSafeLocalStorage();
    storage?.setItem(key, JSON.stringify(store));
    if (storage) {
      unpersistedStores.delete(key);
    }
    removeLegacyDeviceAuthStore(storage);
  } catch {}
}

function canonicalDeviceAuthTokens(tokens: DeviceAuthStore["tokens"]) {
  const canonical: DeviceAuthStore["tokens"] = {};
  for (const [rawRole, entry] of Object.entries(tokens)) {
    const role = normalizeDeviceAuthRole(rawRole);
    if (!role || !entry || typeof entry.token !== "string") {
      continue;
    }
    canonical[role] = {
      token: entry.token,
      confirmOnBoot: entry.confirmOnBoot === true ? true : undefined,
      role,
      scopes: normalizeDeviceAuthScopes(Array.isArray(entry.scopes) ? entry.scopes : undefined),
      updatedAtMs: Number.isFinite(entry.updatedAtMs) ? entry.updatedAtMs : 0,
    };
  }
  return canonical;
}

export function loadDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role: string;
}): DeviceAuthEntry | null {
  const store = readStore(params.gatewayUrl);
  if (!store || store.deviceId !== params.deviceId) {
    return null;
  }
  const role = normalizeDeviceAuthRole(params.role);
  return canonicalDeviceAuthTokens(store.tokens)[role] ?? null;
}

export function loadCurrentDeviceAuthToken(
  gatewayUrl: string,
): Pick<DeviceAuthEntry, "token" | "confirmOnBoot"> | null {
  const identity = readStoredDeviceIdentity(getSafeLocalStorage());
  if (!identity) {
    return null;
  }
  const entry = loadDeviceAuthToken({
    deviceId: identity.deviceId,
    gatewayUrl,
    role: "operator",
  });
  return entry?.scopes.includes("operator.read") ? entry : null;
}

export function storeDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role: string;
  token: string;
  scopes?: string[];
  confirmOnBoot?: boolean;
}): DeviceAuthEntry {
  const existing = readStore(params.gatewayUrl);
  const role = normalizeDeviceAuthRole(params.role);
  const tokens =
    existing?.deviceId === params.deviceId ? canonicalDeviceAuthTokens(existing.tokens) : {};
  const entry: DeviceAuthEntry = {
    token: params.token,
    confirmOnBoot: (params.confirmOnBoot ?? tokens[role]?.confirmOnBoot) || undefined,
    role,
    scopes: normalizeDeviceAuthScopes(params.scopes),
    updatedAtMs: Date.now(),
  };
  writeStore(params.gatewayUrl, {
    version: 1,
    deviceId: params.deviceId,
    tokens: { ...tokens, [role]: entry },
  });
  return entry;
}

export function clearDeviceAuthToken(params: {
  deviceId: string;
  gatewayUrl: string;
  role: string;
}) {
  const store = readStore(params.gatewayUrl);
  if (!store || store.deviceId !== params.deviceId) {
    return;
  }
  const role = normalizeDeviceAuthRole(params.role);
  const tokens = canonicalDeviceAuthTokens(store.tokens);
  if (!tokens[role]) {
    return;
  }
  delete tokens[role];
  writeStore(params.gatewayUrl, { ...store, tokens });
}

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

function readStoredDeviceIdentity(storage: Storage | null): StoredIdentity | null {
  try {
    const raw = storage?.getItem(DEVICE_IDENTITY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredIdentity;
      if (
        parsed?.version === 1 &&
        typeof parsed.deviceId === "string" &&
        typeof parsed.publicKey === "string" &&
        typeof parsed.privateKey === "string"
      ) {
        return parsed;
      }
    }
  } catch {}
  return null;
}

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
