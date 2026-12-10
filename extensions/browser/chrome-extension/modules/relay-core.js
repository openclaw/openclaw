import { deriveRelayAuthKeyId } from "./relay-auth-crypto.js";
import {
  extensionRelayListenerKind,
  isRelayListenerAudience,
  storedExtensionRelayAudience,
} from "./relay-listener.js";
import { normalizeRelayQuery } from "./relay-url.js";
import { createSerialQueue } from "./serial-queue.js";

/** Tab group shown to the user; an ACL in selected mode and an ownership marker in all mode. */
export const OPENCLAW_TAB_GROUP_TITLE = "OpenClaw";
export const ACCESS_MODE_ALL = "all";
export const ACCESS_MODE_SELECTED = "selected";
const RELAY_SECRET_PATTERN = /^[0-9a-f]{64}$/;
const PAIRING_STORAGE_KEYS = [
  "relayUrl",
  "gatewayUrl",
  "token",
  "authVersion",
  "listener",
  "pairingSchemaVersion",
  "owner",
  "browserProfile",
  "keyId",
  "localRelayPort",
];
const MINIMUM_KEY = "relayProtocolMinimumV1";
const ROLLBACK_KEY = "relayProtocolRollbackV1";
const DOWNGRADE_HINT =
  "This OpenClaw pairing requires Browser Relay Authentication v3. Restore or update the intended host and obtain its current pairing string. A genuinely separate old host can still be paired.";
export class RelayProtocolMinimumError extends Error {
  constructor() {
    super(DOWNGRADE_HINT);
  }
}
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

function validatePairingFields(relayUrl, token, gatewayUrl, listener, metadata = {}) {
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
    relay.hash
  ) {
    return null;
  }
  const listenerKind = extensionRelayListenerKind(relay);
  if (listener !== undefined && !isRelayListenerAudience(listener, listenerKind)) {
    return null;
  }
  const authVersion = metadata.authVersion ?? (listener ? 3 : 2);
  if (authVersion !== 2 && authVersion !== 3) {
    return null;
  }
  const modern = metadata.pairingSchemaVersion !== undefined;
  if (
    modern &&
    (metadata.pairingSchemaVersion !== 1 ||
      authVersion !== 3 ||
      !/^[0-9a-f]{64}$/.test(metadata.owner ?? "") ||
      typeof metadata.browserProfile !== "string" ||
      !metadata.browserProfile ||
      metadata.browserProfile.length > 128 ||
      !/^[A-Za-z0-9_-]{22}$/.test(metadata.keyId ?? "") ||
      !Number.isInteger(metadata.localRelayPort) ||
      metadata.localRelayPort < 1 ||
      metadata.localRelayPort > 65535 ||
      (relay.searchParams.has("profile") &&
        relay.searchParams.get("profile") !== metadata.browserProfile) ||
      (listenerKind === "relay" && listener !== `relay:${metadata.localRelayPort}`) ||
      !listener)
  ) {
    return null;
  }
  if (
    !modern &&
    [metadata.owner, metadata.browserProfile, metadata.keyId, metadata.localRelayPort].some(
      (value) => value !== undefined,
    )
  ) {
    return null;
  }
  const audience =
    authVersion === 3 ? (listener ?? storedExtensionRelayAudience(relay)) : undefined;
  if (authVersion === 3 && !audience) {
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
    authVersion,
    ...(modern
      ? {
          pairingSchemaVersion: 1,
          owner: metadata.owner,
          browserProfile: metadata.browserProfile,
          keyId: metadata.keyId,
          localRelayPort: metadata.localRelayPort,
        }
      : {}),
    ...(audience ? { listener: audience } : {}),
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
  const allowed = new Set([
    "gateway",
    "profile",
    "listener",
    "schema",
    "auth",
    "owner",
    "browserProfile",
    "keyId",
    "relayPort",
  ]);
  const query = [...parsed.searchParams];
  if (
    query.some(([key]) => !allowed.has(key)) ||
    new Set(query.map(([key]) => key)).size !== query.length
  ) {
    return null;
  }
  const gatewayUrl = parsed.searchParams.get("gateway") ?? undefined;
  const listener = parsed.searchParams.get("listener") ?? undefined;
  const modern = parsed.searchParams.has("schema");
  const metadata = modern
    ? {
        pairingSchemaVersion: Number(parsed.searchParams.get("schema")),
        authVersion: Number(parsed.searchParams.get("auth")),
        owner: parsed.searchParams.get("owner"),
        browserProfile: parsed.searchParams.get("browserProfile"),
        keyId: parsed.searchParams.get("keyId"),
        localRelayPort: Number(parsed.searchParams.get("relayPort")),
      }
    : {};
  if (
    (!modern &&
      ["auth", "owner", "browserProfile", "keyId", "relayPort"].some((key) =>
        parsed.searchParams.has(key),
      )) ||
    (parsed.searchParams.has("gateway") && !gatewayUrl?.trim()) ||
    parsed.searchParams.get("profile") === ""
  ) {
    return null;
  }
  for (const key of allowed) {
    if (key !== "profile") {
      parsed.searchParams.delete(key);
    }
  }
  parsed.searchParams.sort();
  return validatePairingFields(parsed.toString(), token, gatewayUrl, listener, metadata);
}

/** Validate the canonical tuple persisted in chrome.storage.local. */
function parseStoredPairing(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const stored = Object.fromEntries(Object.entries(value).filter(([, entry]) => entry != null));
  const parsed = validatePairingFields(
    stored.relayUrl,
    stored.token,
    stored.gatewayUrl,
    stored.listener,
    stored,
  );
  if (
    !parsed ||
    (stored.authVersion !== undefined && stored.authVersion !== 2 && stored.authVersion !== 3) ||
    (stored.authVersion === 3 && !stored.listener) ||
    parsed.relayUrl !== stored.relayUrl ||
    parsed.token !== stored.token ||
    (parsed.gatewayUrl ?? "") !== (stored.gatewayUrl ?? "")
  ) {
    return null;
  }
  return parsed;
}

async function pairingAliases(pairing) {
  const url = new URL(pairing.relayUrl);
  const keyId = await deriveRelayAuthKeyId(pairing.token);
  if (pairing.keyId && pairing.keyId !== keyId) {
    throw new Error("Pairing key does not match its host descriptor.");
  }
  const listener =
    pairing.listener ??
    storedExtensionRelayAudience(url) ??
    `${extensionRelayListenerKind(url)}:tls:${url.host}`;
  const tuples = [
    ["credential", keyId],
    ["transport", url.toString()],
    ["key", keyId, listener, url.searchParams.get("profile") ?? ""],
    ...(pairing.owner ? [["host", pairing.owner, pairing.browserProfile, listener]] : []),
  ];
  return Promise.all(
    tuples.map(async (tuple) => {
      const bytes = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(tuple)),
      );
      return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    }),
  );
}

function parseMinimumHistory(value) {
  if (value === undefined) {
    return {};
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.entries(value).some(([key, minimum]) => !/^[0-9a-f]{64}$/.test(key) || minimum !== 3)
  ) {
    throw new Error(
      "Browser relay protocol history is unreadable. Restore extension storage before pairing.",
    );
  }
  return value;
}

async function pairingSnapshot(pairing) {
  const keyId = await deriveRelayAuthKeyId(pairing.token);
  if (pairing.keyId && pairing.keyId !== keyId) {
    throw new Error("Pairing key does not match its host descriptor.");
  }
  const target = {
    relayUrl: pairing.relayUrl,
    gatewayUrl: pairing.gatewayUrl ?? "",
    owner: pairing.owner ?? null,
    browserProfile: pairing.browserProfile ?? null,
    keyId,
    listener: pairing.listener ?? null,
    localRelayPort: pairing.localRelayPort ?? null,
    authVersion: pairing.authVersion,
  };
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(target)),
  );
  const snapshot = [...new Uint8Array(bytes)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return { ...target, snapshot };
}

function assertKnownIdentity(current, candidate) {
  if (!current || current.token !== candidate.token) {
    return;
  }
  for (const key of ["owner", "browserProfile"]) {
    if (current[key] !== undefined && current[key] !== candidate[key]) {
      throw new Error("Pairing does not match the saved OpenClaw host and browser profile.");
    }
  }
}

export function createPairingConfigStore({ inspectRelayHost } = {}) {
  const storage = chrome.storage.local;
  const run = createSerialQueue();
  let invalidObserved = false;
  let invalidationRevision = 0;
  let blockedObserved = "";
  const storageKeys = [
    ...PAIRING_STORAGE_KEYS,
    ACCESS_MODE_KEY,
    PAIRING_STATUS_KEY,
    MINIMUM_KEY,
    ROLLBACK_KEY,
    "groupColor",
  ];
  const rollbackIsCurrent = (grant, snapshot) =>
    grant?.snapshot === snapshot &&
    Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt > Date.now();

  async function verifyOlderHost(current, target) {
    if (!inspectRelayHost) {
      throw new Error(
        "Could not verify an older OpenClaw host. Restore the intended host or refresh its pairing.",
      );
    }
    const proof = await inspectRelayHost(current, target);
    if (
      proof?.snapshot !== target.snapshot ||
      proof.authVersion !== 2 ||
      proof.supportsV3 !== false ||
      !/^[A-Za-z0-9_-]{22}$/.test(proof.instanceId ?? "")
    ) {
      throw new Error("The intended host was not verified as an older OpenClaw host.");
    }
    return proof.instanceId;
  }

  async function minimumHistory(pairing, saved, migratedFrom) {
    const history = parseMinimumHistory(saved[MINIMUM_KEY]);
    const aliases = await pairingAliases(pairing);
    if (migratedFrom) {
      aliases.push(...(await pairingAliases(migratedFrom)));
    }
    if (pairing.authVersion === 2 && aliases.some((alias) => history[alias] === 3)) {
      throw new RelayProtocolMinimumError();
    }
    return pairing.authVersion === 3
      ? { ...history, ...Object.fromEntries(aliases.map((alias) => [alias, 3])) }
      : history;
  }

  async function savePairing(candidate, groupColor, accessMode, migratedFrom) {
    const pairing = validatePairingFields(
      candidate.relayUrl,
      candidate.token,
      candidate.gatewayUrl,
      candidate.listener,
      candidate,
    );
    if (!pairing) {
      throw new Error("Invalid browser relay pairing.");
    }
    const saved = await storage.get(storageKeys);
    const history = await minimumHistory(pairing, saved, migratedFrom);
    assertKnownIdentity(parseStoredPairing(saved), pairing);
    await storage.set({
      ...Object.fromEntries(PAIRING_STORAGE_KEYS.map((key) => [key, null])),
      ...pairing,
      gatewayUrl: pairing.gatewayUrl ?? "",
      accessMode: accessMode === ACCESS_MODE_SELECTED ? ACCESS_MODE_SELECTED : ACCESS_MODE_ALL,
      groupColor,
      [MINIMUM_KEY]: history,
      [ROLLBACK_KEY]: null,
      [PAIRING_STATUS_KEY]: null,
    });
  }

  return {
    get invalidationRevision() {
      return invalidationRevision;
    },
    read: () =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const hasPairing = PAIRING_STORAGE_KEYS.some((key) => stored[key] != null);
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
          await storage.remove([...PAIRING_STORAGE_KEYS, ROLLBACK_KEY]).catch(() => undefined);
          if (pairingStatus) {
            await storage.set({ [PAIRING_STATUS_KEY]: pairingStatus }).catch(() => undefined);
          } else if (Object.hasOwn(stored, PAIRING_STATUS_KEY)) {
            await storage.remove([PAIRING_STATUS_KEY]).catch(() => undefined);
          }
        } else {
          invalidObserved = false;
          if (pairing) {
            const repairs = {};
            if (stored.authVersion !== pairing.authVersion) {
              repairs.authVersion = pairing.authVersion;
            }
            if (pairing.listener && stored.listener !== pairing.listener) {
              repairs.listener = pairing.listener;
            }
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
        let usable = pairing;
        let blockedHint = "";
        let rollbackTarget;
        let rollbackAllowed = false;
        if (pairing) {
          try {
            const history = await minimumHistory(pairing, stored);
            if (JSON.stringify(history) !== JSON.stringify(stored[MINIMUM_KEY] ?? {})) {
              await storage.set({ [MINIMUM_KEY]: history });
            }
            if (pairing.authVersion === 3) {
              rollbackTarget = await pairingSnapshot(pairing);
              rollbackAllowed = rollbackIsCurrent(stored[ROLLBACK_KEY], rollbackTarget.snapshot);
            }
          } catch (error) {
            usable = null;
            blockedHint = error instanceof Error ? error.message : String(error);
            if (blockedObserved !== blockedHint) {
              invalidationRevision += 1;
            }
            blockedObserved = blockedHint;
          }
        }
        if (!blockedHint) {
          blockedObserved = "";
        }
        return {
          ...usable,
          relayUrl: usable?.relayUrl ?? "",
          token: usable?.token ?? "",
          gatewayUrl: usable?.gatewayUrl ?? "",
          listener: usable?.listener,
          authVersion: rollbackAllowed ? 2 : usable?.authVersion,
          ...(rollbackTarget ? { rollbackTarget } : {}),
          ...(rollbackAllowed
            ? { rollbackAllowed: true, rollbackExpiresAt: stored[ROLLBACK_KEY].expiresAt }
            : {}),
          accessMode:
            usable && stored[ACCESS_MODE_KEY] === ACCESS_MODE_ALL
              ? ACCESS_MODE_ALL
              : ACCESS_MODE_SELECTED,
          groupColor: typeof stored.groupColor === "string" ? stored.groupColor : "orange",
          pairingStatusHint:
            blockedHint ||
            (pairingStatus === UNSUPPORTED_PROXY_PREFIX_STATUS
              ? UNSUPPORTED_PROXY_PREFIX_HINT
              : ""),
        };
      }),
    save: (candidate, groupColor, accessMode, migratedFrom) =>
      run(() => savePairing(candidate, groupColor, accessMode, migratedFrom)),
    confirmAuthenticated: ({ relayUrl, token, authVersion, listener }) =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const pairing = parseStoredPairing(stored);
        if (
          !pairing ||
          pairing.relayUrl !== relayUrl ||
          pairing.token !== token ||
          (authVersion === 3 && (pairing.authVersion !== 3 || pairing.listener !== listener)) ||
          (authVersion === 2 &&
            pairing.authVersion !== 2 &&
            !rollbackIsCurrent(stored[ROLLBACK_KEY], (await pairingSnapshot(pairing)).snapshot))
        ) {
          return false;
        }
        const history = await minimumHistory(pairing, stored);
        await storage.set({
          [MINIMUM_KEY]: history,
          ...(authVersion === 3 ? { [ROLLBACK_KEY]: null } : {}),
        });
        return true;
      }),
    refresh: (pairingString) =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const current = parseStoredPairing(stored);
        const descriptor = parsePairingString(pairingString);
        if (
          !current ||
          !descriptor ||
          descriptor.authVersion !== 3 ||
          descriptor.token !== current.token ||
          extensionRelayListenerKind(new URL(current.relayUrl)) !==
            extensionRelayListenerKind(new URL(descriptor.relayUrl))
        ) {
          throw new Error(
            "The new pairing must describe the same OpenClaw host and connection type.",
          );
        }
        assertKnownIdentity(current, descriptor);
        await savePairing(
          { ...descriptor, relayUrl: current.relayUrl, gatewayUrl: current.gatewayUrl },
          stored.groupColor ?? "orange",
          stored[ACCESS_MODE_KEY],
          current,
        );
      }),
    allowRollback: (expectedSnapshot) =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const current = parseStoredPairing(stored);
        if (!current || current.authVersion !== 3) {
          throw new Error("Only a saved newer connection can be rolled back.");
        }
        const target = await pairingSnapshot(current);
        if (typeof expectedSnapshot !== "string" || expectedSnapshot !== target.snapshot) {
          throw new Error("The saved connection changed. Review the rollback target again.");
        }
        await verifyOlderHost(current, target);
        await storage.set({
          [ROLLBACK_KEY]: { snapshot: target.snapshot, expiresAt: Date.now() + 60 * 60 * 1000 },
        });
      }),
    verifyRollback: (expectedSnapshot) =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const current = parseStoredPairing(stored);
        if (!current || current.authVersion !== 3) {
          return false;
        }
        const target = await pairingSnapshot(current);
        if (
          target.snapshot !== expectedSnapshot ||
          !rollbackIsCurrent(stored[ROLLBACK_KEY], target.snapshot)
        ) {
          return false;
        }
        try {
          return await verifyOlderHost(current, target);
        } catch {
          await storage.set({ [ROLLBACK_KEY]: null });
          return false;
        }
      }),
    revokeRollback: (expectedSnapshot) =>
      run(async () => {
        const stored = await storage.get(storageKeys);
        const current = parseStoredPairing(stored);
        if (!current || expectedSnapshot !== (await pairingSnapshot(current)).snapshot) {
          throw new Error("The saved connection changed. Review the rollback target again.");
        }
        await storage.set({ [ROLLBACK_KEY]: null });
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
      run(() =>
        storage.remove([
          ...PAIRING_STORAGE_KEYS,
          ACCESS_MODE_KEY,
          PAIRING_STATUS_KEY,
          ROLLBACK_KEY,
        ]),
      ),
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
