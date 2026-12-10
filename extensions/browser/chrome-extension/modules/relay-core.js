import {
  deriveRelayAuthKeyId,
  extensionRelayListenerKind,
  isRelayListenerAudience,
} from "./relay-auth-v2-crypto.js";
import { normalizeRelayQuery } from "./relay-url.js";
import { createSerialQueue } from "./serial-queue.js";

/** Tab group shown to the user; an ACL in selected mode and an ownership marker in all mode. */
export const OPENCLAW_TAB_GROUP_TITLE = "OpenClaw";
export const ACCESS_MODE_ALL = "all";
export const ACCESS_MODE_SELECTED = "selected";
const RELAY_SECRET_PATTERN = /^[0-9a-f]{64}$/;
const PAIRING_STORAGE_KEYS = ["relayUrl", "gatewayUrl", "token", "authVersion", "listener"];
const ACCESS_MODE_KEY = "accessMode";
const PAIRING_STATUS_KEY = "pairingStatus";
const UNSUPPORTED_PROXY_PREFIX_STATUS = "proxy-prefix-unsupported";
const UNSUPPORTED_PROXY_PREFIX_HINT =
  "Stored proxy-prefixed browser relay pairing is no longer supported. Re-run `openclaw browser extension pair` with a Gateway URL that has no path prefix.";

export function isLoopbackHost(hostname) {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
  if (normalized === "localhost" || normalized === "::1") {
    return true;
  }
  const ipv4 = /^(\d{1,3})(?:\.\d{1,3}){3}$/.exec(normalized);
  if (ipv4?.[1] === "127") {
    return true;
  }
  // URL canonicalizes mapped loopback addresses to ::ffff:7fxx:xxxx.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  return mapped ? Number.parseInt(mapped[1], 16) >> 8 === 0x7f : false;
}

function isAllowedWebSocketUrl(url) {
  if (url.username || url.password) {
    return false;
  }
  return url.protocol === "wss:" || (url.protocol === "ws:" && isLoopbackHost(url.hostname));
}

/** Wake-up carries only a port; match the relay server's 127.0.0.1 bind address. */
export function directLoopbackRelayPort(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const port = Number(url.port || 80);
  return url.protocol === "ws:" &&
    url.hostname === "127.0.0.1" &&
    url.pathname === "/extension" &&
    port > 0 &&
    !url.username &&
    !url.password &&
    !url.hash &&
    normalizeRelayQuery(url) &&
    url.toString() === raw
    ? port
    : null;
}

function parseGatewayHint(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim();
  if (!value) {
    return null;
  }
  let gateway;
  try {
    gateway = new URL(value);
  } catch {
    return null;
  }
  if (!isAllowedWebSocketUrl(gateway) || gateway.search || gateway.hash) {
    return null;
  }
  return value;
}

function directGatewayUrlFromRelay(relay) {
  if (relay.pathname !== "/browser/extension") {
    return null;
  }
  const gateway = new URL(relay.toString());
  gateway.pathname = "/";
  gateway.search = "";
  return gateway.toString();
}

function isUnsupportedProxyPrefix(raw) {
  if (typeof raw !== "string") {
    return false;
  }
  try {
    const relay = new URL(raw);
    return (
      isAllowedWebSocketUrl(relay) &&
      relay.pathname !== "/browser/extension" &&
      relay.pathname.endsWith("/browser/extension")
    );
  } catch {
    return false;
  }
}

function validatePairingFields(relayUrl, token, gatewayUrl, listener) {
  if (typeof relayUrl !== "string" || typeof token !== "string") {
    return null;
  }
  if (!RELAY_SECRET_PATTERN.test(token)) {
    return null;
  }
  let relay;
  try {
    relay = new URL(relayUrl);
  } catch {
    return null;
  }
  const supportedPath =
    (isLoopbackHost(relay.hostname) && relay.pathname === "/extension") ||
    relay.pathname === "/browser/extension";
  if (
    !isAllowedWebSocketUrl(relay) ||
    !supportedPath ||
    !normalizeRelayQuery(relay) ||
    relay.hash ||
    (listener != null && !isRelayListenerAudience(listener, extensionRelayListenerKind(relay)))
  ) {
    return null;
  }
  const hasGateway = gatewayUrl !== undefined && gatewayUrl !== "";
  const parsedGateway = hasGateway ? parseGatewayHint(gatewayUrl) : undefined;
  if (hasGateway && !parsedGateway) {
    return null;
  }
  const directGateway = directGatewayUrlFromRelay(relay);
  if (directGateway && parsedGateway) {
    const normalizedGateway = new URL(parsedGateway);
    normalizedGateway.pathname = normalizedGateway.pathname.replace(/\/+$/, "") || "/";
    if (normalizedGateway.toString() !== directGateway) {
      return null;
    }
  }
  return {
    relayUrl: relay.toString(),
    token,
    ...(listener ? { listener } : {}),
    ...(parsedGateway ? { gatewayUrl: parsedGateway } : {}),
  };
}

/**
 * Parse a pairing string printed by `openclaw browser extension pair`.
 * Native local and direct-remote pairings use the Gateway route; local manual,
 * browser-node, and legacy local pairings use the host relay route.
 * The additive gateway hint is not a credential; old extensions safely pass
 * it through to the relay while new extensions remove it before connecting.
 */
export function parsePairingString(raw) {
  const trimmed = String(raw ?? "").trim();
  const hashIndex = trimmed.indexOf("#");
  if (hashIndex <= 0) {
    return null;
  }
  const relayUrl = trimmed.slice(0, hashIndex);
  const token = trimmed.slice(hashIndex + 1);
  let parsed;
  try {
    parsed = new URL(relayUrl);
  } catch {
    return null;
  }
  const query = parsed.searchParams;
  const names = [...query.keys()];
  if (
    new Set(names).size !== names.length ||
    names.some((name) => !["gateway", "profile", "listener", "relayPort"].includes(name))
  ) {
    return null;
  }
  const gateway = query.get("gateway");
  const listener = query.get("listener");
  const rawPort = query.get("relayPort");
  const relayPort = Number(rawPort);
  if (
    (gateway !== null && !gateway.trim()) ||
    query.get("profile") === "" ||
    (rawPort !== null &&
      (!listener || !Number.isSafeInteger(relayPort) || relayPort < 1 || relayPort > 65535))
  ) {
    return null;
  }
  for (const name of ["gateway", "listener", "relayPort"]) {
    query.delete(name);
  }
  const pairing = validatePairingFields(parsed.href, token, gateway ?? undefined, listener);
  if (pairing && rawPort !== null) {
    return { ...pairing, localRelayPort: relayPort };
  }
  return pairing;
}

/** Validate the canonical tuple persisted in chrome.storage.local. */
function parseStoredPairing(stored) {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return null;
  }
  const parsed = validatePairingFields(
    stored.relayUrl,
    stored.token,
    stored.gatewayUrl,
    stored.listener,
  );
  if (
    !parsed ||
    (stored.authVersion !== undefined && stored.authVersion !== (parsed.listener ? 3 : 2)) ||
    parsed.relayUrl !== stored.relayUrl ||
    parsed.token !== stored.token ||
    (parsed.gatewayUrl ?? "") !== (stored.gatewayUrl ?? "")
  ) {
    return null;
  }
  return parsed;
}

const MINIMUM_KEY = "relayProtocolMinimumV1";
const OUTDATED_PAIRING =
  "This pairing is out of date. Get a new pairing string from OpenClaw. See Learn more in Settings.";

async function pairingPins(pairing) {
  const urlHash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pairing.relayUrl));
  return [
    await deriveRelayAuthKeyId(pairing.token),
    btoa(String.fromCharCode(...new Uint8Array(urlHash))),
  ];
}

async function checkMinimum(pairing, pinned = []) {
  if (!Array.isArray(pinned)) {
    throw new Error(OUTDATED_PAIRING);
  }
  if (!pairing.listener && pinned.length === 0) {
    return pinned;
  }
  const ids = await pairingPins(pairing);
  if (pairing.listener) {
    return [...new Set([...pinned, ...ids])];
  }
  if (ids.some((id) => pinned.includes(id))) {
    throw new Error(OUTDATED_PAIRING);
  }
  return pinned;
}

/** Own serialized validation and mutation at the extension pairing storage boundary. */
export function createPairingConfigStore() {
  const storage = chrome.storage.local;
  const run = createSerialQueue();
  let invalidObserved = false;
  let invalidationRevision = 0;
  return {
    get invalidationRevision() {
      return invalidationRevision;
    },
    read: () =>
      run(async () => {
        const stored = await storage.get([
          ...PAIRING_STORAGE_KEYS,
          MINIMUM_KEY,
          ACCESS_MODE_KEY,
          PAIRING_STATUS_KEY,
          "groupColor",
        ]);
        const hasPairing = PAIRING_STORAGE_KEYS.some((key) => Object.hasOwn(stored, key));
        const pairing = hasPairing ? parseStoredPairing(stored) : null;
        let pairingStatus =
          stored[PAIRING_STATUS_KEY] === UNSUPPORTED_PROXY_PREFIX_STATUS
            ? UNSUPPORTED_PROXY_PREFIX_STATUS
            : "";
        if (hasPairing && !pairing) {
          if (!invalidObserved) {
            invalidationRevision += 1;
          }
          invalidObserved = true;
          pairingStatus = isUnsupportedProxyPrefix(stored.relayUrl)
            ? UNSUPPORTED_PROXY_PREFIX_STATUS
            : "";
          await storage.remove(PAIRING_STORAGE_KEYS).catch(() => undefined);
          if (pairingStatus) {
            await storage.set({ [PAIRING_STATUS_KEY]: pairingStatus }).catch(() => undefined);
          } else if (Object.hasOwn(stored, PAIRING_STATUS_KEY)) {
            await storage.remove([PAIRING_STATUS_KEY]).catch(() => undefined);
          }
        } else {
          invalidObserved = false;
          if (pairing) {
            const repairs = {};
            if (stored.authVersion === undefined) {
              repairs.authVersion = pairing.listener ? 3 : 2;
            }
            // Pairings created before access modes promised group-only access.
            // Unknown future/corrupt values fail closed without discarding the key.
            if (
              stored[ACCESS_MODE_KEY] !== ACCESS_MODE_ALL &&
              stored[ACCESS_MODE_KEY] !== ACCESS_MODE_SELECTED
            ) {
              repairs[ACCESS_MODE_KEY] = ACCESS_MODE_SELECTED;
            }
            if (Object.keys(repairs).length > 0) {
              await storage.set(repairs);
            }
          }
          if (pairing && pairingStatus) {
            pairingStatus = "";
            await storage.remove([PAIRING_STATUS_KEY]).catch(() => undefined);
          }
        }
        let blocked = false;
        if (pairing && !pairing.listener && stored[MINIMUM_KEY]) {
          try {
            await checkMinimum(pairing, stored[MINIMUM_KEY]);
          } catch {
            blocked = true;
          }
        }
        const usable = blocked ? null : pairing;
        return {
          listener: usable?.listener,
          relayUrl: usable?.relayUrl ?? "",
          token: usable?.token ?? "",
          gatewayUrl: usable?.gatewayUrl ?? "",
          authVersion: usable ? (usable.listener ? 3 : 2) : undefined,
          accessMode: usable
            ? stored[ACCESS_MODE_KEY] === ACCESS_MODE_ALL
              ? ACCESS_MODE_ALL
              : ACCESS_MODE_SELECTED
            : ACCESS_MODE_SELECTED,
          groupColor: typeof stored.groupColor === "string" ? stored.groupColor : "orange",
          pairingStatusHint: blocked
            ? OUTDATED_PAIRING
            : pairingStatus === UNSUPPORTED_PROXY_PREFIX_STATUS
              ? UNSUPPORTED_PROXY_PREFIX_HINT
              : "",
        };
      }),
    save: (pairing, groupColor, accessMode = ACCESS_MODE_ALL) =>
      run(async () => {
        const saved = await storage.get([...PAIRING_STORAGE_KEYS, MINIMUM_KEY]);
        if (
          !pairing.listener &&
          saved.listener &&
          (saved.token === pairing.token || saved.relayUrl === pairing.relayUrl)
        ) {
          throw new Error(OUTDATED_PAIRING);
        }
        const pinned = await checkMinimum(pairing, saved[MINIMUM_KEY]);
        await storage.set({
          relayUrl: pairing.relayUrl,
          token: pairing.token,
          gatewayUrl: pairing.gatewayUrl ?? "",
          [PAIRING_STATUS_KEY]: null,
          authVersion: pairing.listener ? 3 : 2,
          listener: pairing.listener ?? null,
          ...(pairing.listener && { [MINIMUM_KEY]: pinned }),
          accessMode: accessMode === ACCESS_MODE_SELECTED ? ACCESS_MODE_SELECTED : ACCESS_MODE_ALL,
          groupColor,
        });
      }),
    setAccessMode: (accessMode) =>
      run(async () => {
        const stored = await storage.get(PAIRING_STORAGE_KEYS);
        if (!parseStoredPairing(stored)) {
          throw new Error("Pair the extension first.");
        }
        const normalized = accessMode === ACCESS_MODE_ALL ? ACCESS_MODE_ALL : ACCESS_MODE_SELECTED;
        await storage.set({ [ACCESS_MODE_KEY]: normalized });
        return normalized;
      }),
    clear: () =>
      run(() => storage.remove([...PAIRING_STORAGE_KEYS, ACCESS_MODE_KEY, PAIRING_STATUS_KEY])),
  };
}

/** Exponential reconnect backoff: 1s, 2s, 4s ... capped at 30s. */
export function reconnectDelayMs(attempt) {
  const capped = Math.min(Math.max(0, attempt), 5);
  return Math.min(1000 * 2 ** capped, 30_000);
}

export function toRelayTabInfo(tab) {
  return {
    tabId: tab.id,
    url: tab.url ?? "",
    title: tab.title ?? "",
    active: tab.active === true,
  };
}
