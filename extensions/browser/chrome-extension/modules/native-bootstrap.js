import { randomRelayBase64Url } from "./relay-auth-crypto.js";
import { verifyLegacyRelayOwner, verifyRelayAuthV2 } from "./relay-connection.js";
import { ACCESS_MODE_ALL, isLoopbackHost, parsePairingString } from "./relay-core.js";
import { extensionRelayListenerKind, relayListenerAudience } from "./relay-listener.js";
import { hasExactKeys } from "./strict-json.js";

const NATIVE_HOST_NAME = "ai.openclaw.browser_bootstrap";
const DISABLED_KEY = "nativeBootstrapDisabled";
const STATE_KEY = "nativeBootstrapState";
const FAILURE_KEY = "nativeBootstrapFailureCode";
const NATIVE_MESSAGE_TIMEOUT_MS = 30_000;
const NATIVE_MESSAGE_TIMEOUT = Symbol("native_message_timeout");
const RETRYABLE_HOST_ERRORS = [
  "native messaging host not found",
  "specified native messaging host not found",
  "failed to start native messaging host",
];

const FAILURE_CODES = new Set([
  "invalid_frame",
  "invalid_utf8",
  "invalid_request",
  "origin_forbidden",
  "manifest_invalid",
  "manual_required",
  "pairing_unavailable",
]);

function nativeResponse(value, nonce) {
  if (
    hasExactKeys(value, ["v", "ok", "nonce", "pairingString"]) &&
    value.v === 1 &&
    value.ok === true &&
    value.nonce === nonce &&
    typeof value.pairingString === "string"
  ) {
    const pairing = parsePairingString(value.pairingString);
    return pairing ? { kind: "success", pairing } : { kind: "malformed" };
  }
  if (
    hasExactKeys(value, ["v", "ok", "code"]) &&
    value.v === 1 &&
    value.ok === false &&
    FAILURE_CODES.has(value.code)
  ) {
    return { kind: "failure", code: value.code };
  }
  return { kind: "malformed" };
}

function isHostMissing(error) {
  const message = String(error?.message ?? error).toLowerCase();
  return RETRYABLE_HOST_ERRORS.some((candidate) => message.includes(candidate));
}

function sendNativeBootstrap(chromeApi, request) {
  return new Promise((resolve, reject) => {
    const port = chromeApi.runtime.connectNative(NATIVE_HOST_NAME);
    let settled = false;
    const finish = (callback, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      port.disconnect();
      callback(value);
    };
    const timeoutId = setTimeout(
      () => finish(reject, NATIVE_MESSAGE_TIMEOUT),
      NATIVE_MESSAGE_TIMEOUT_MS,
    );
    port.onMessage.addListener((response) => finish(resolve, response));
    port.onDisconnect.addListener(() => {
      const message = chromeApi.runtime.lastError?.message;
      finish(reject, new Error(message || "Native messaging host disconnected."));
    });
    try {
      port.postMessage(request);
    } catch (error) {
      finish(reject, error);
    }
  });
}

/** Ask the native host to start the standalone relay daemon when nothing serves the relay port. */
export async function requestRelayEnsure(relayPort) {
  const nonce = randomRelayBase64Url(crypto, 16);
  await sendNativeBootstrap(chrome, { v: 1, op: "ensure_relay", nonce, relayPort });
}

export async function inspectRelayHost(pairing, target) {
  const savedUrl = new URL(pairing.relayUrl);
  if (
    savedUrl.protocol !== "ws:" ||
    savedUrl.hostname !== "127.0.0.1" ||
    savedUrl.pathname !== "/extension" ||
    Number(savedUrl.port || 80) !== target.localRelayPort ||
    target.listener !== relayListenerAudience("relay", target.localRelayPort)
  ) {
    throw new Error(
      "This connection cannot verify an older host directly. Restore the intended host or use its direct local relay pairing.",
    );
  }
  const probeNonce = randomRelayBase64Url(crypto, 16);
  const probe = nativeResponse(
    await sendNativeBootstrap(chrome, {
      v: 1,
      op: "bootstrap",
      nonce: probeNonce,
      authVersion: 3,
    }),
    probeNonce,
  );
  if (probe.kind !== "failure" || probe.code !== "invalid_request") {
    throw new Error("The intended host was not verified as an older OpenClaw host.");
  }
  const legacyNonce = randomRelayBase64Url(crypto, 16);
  const legacy = nativeResponse(
    await sendNativeBootstrap(chrome, { v: 1, op: "bootstrap", nonce: legacyNonce }),
    legacyNonce,
  );
  const legacyUrl = legacy.kind === "success" ? new URL(legacy.pairing.relayUrl) : null;
  if (
    legacy.kind !== "success" ||
    legacy.pairing.authVersion !== 2 ||
    legacy.pairing.token !== pairing.token ||
    !legacyUrl ||
    !["127.0.0.1", "localhost", "[::1]"].includes(legacyUrl.hostname) ||
    (legacyUrl.searchParams.has("profile") &&
      legacyUrl.searchParams.get("profile") !== target.browserProfile)
  ) {
    throw new Error("The intended host was not verified as an older OpenClaw host.");
  }
  const legacyListener = relayListenerAudience(
    extensionRelayListenerKind(legacyUrl),
    Number(legacyUrl.port || (legacyUrl.protocol === "wss:" ? 443 : 80)),
  );
  if (target.listener !== legacyListener) {
    if (target.listener !== relayListenerAudience("relay", target.localRelayPort)) {
      throw new Error("The saved listener does not match the older native host.");
    }
    const ensureNonce = randomRelayBase64Url(crypto, 16);
    const ensured = await sendNativeBootstrap(chrome, {
      v: 1,
      op: "ensure_relay",
      nonce: ensureNonce,
      relayPort: target.localRelayPort,
    });
    if (
      !hasExactKeys(ensured, ["v", "ok", "nonce", "relay"]) ||
      ensured.v !== 1 ||
      ensured.ok !== true ||
      ensured.nonce !== ensureNonce ||
      !["running", "spawned"].includes(ensured.relay)
    ) {
      throw new Error("The saved listener does not match the older native host.");
    }
  }
  const extensionInstanceId = await verifyRelayAuthV2(pairing);
  const instanceId = await verifyLegacyRelayOwner({
    token: pairing.token,
    port: target.localRelayPort,
    profile: target.browserProfile,
  });
  if (instanceId !== extensionInstanceId) {
    throw new Error("The browser relay serving owner changed.");
  }
  return { snapshot: target.snapshot, authVersion: 2, supportsV3: false, instanceId };
}
/** Own coalescing, retry policy, opt-out, and late-response revocation. */
export function createNativeBootstrapController({ getPairing, applyPairing }) {
  const chrome = globalThis.chrome;
  let inFlight = null;
  let disabledNow = false;
  let generation = 0;
  let checkedOldPairing = "";

  async function readState() {
    const stored = await chrome.storage.local.get([DISABLED_KEY, STATE_KEY, FAILURE_KEY]);
    disabledNow ||= stored[DISABLED_KEY] === true;
    return {
      disabled: disabledNow,
      state: ["ready", "retrying", "manual_required", "disabled"].includes(stored[STATE_KEY])
        ? stored[STATE_KEY]
        : "waiting",
      failureCode: typeof stored[FAILURE_KEY] === "string" ? stored[FAILURE_KEY] : "",
    };
  }

  async function writeState(state, failureCode = "") {
    await chrome.storage.local.set({
      [STATE_KEY]: state,
      ...(failureCode ? { [FAILURE_KEY]: failureCode } : {}),
    });
    if (!failureCode) {
      await chrome.storage.local.remove([FAILURE_KEY]);
    }
    return { status: state, ...(failureCode ? { code: failureCode } : {}) };
  }

  async function attempt({ refreshExisting = false } = {}) {
    if (inFlight) {
      return await inFlight;
    }
    const ownedGeneration = generation;
    const isCurrent = () => ownedGeneration === generation && !disabledNow;
    inFlight = (async () => {
      const pairing = await getPairing();
      const oldPairing =
        pairing?.relayUrl && pairing.authVersion === 2 && !pairing.rollbackAllowed ? pairing : null;
      const oldKey = oldPairing ? `${oldPairing.relayUrl}#${oldPairing.token}` : "";
      if (oldPairing && !isLoopbackHost(new URL(oldPairing.relayUrl).hostname)) {
        return { status: "existing" };
      }
      if (
        pairing?.relayUrl &&
        (!oldPairing || (!refreshExisting && checkedOldPairing === oldKey))
      ) {
        await writeState("ready");
        return { status: "existing" };
      }
      const state = await readState();
      if (disabledNow) {
        return { status: "disabled" };
      }
      if (state.state === "manual_required") {
        return { status: "manual_required", code: state.failureCode };
      }
      const nonce = randomRelayBase64Url(crypto, 16);
      let response;
      try {
        response = await sendNativeBootstrap(chrome, {
          v: 1,
          op: "bootstrap",
          nonce,
          authVersion: 3,
        });
      } catch (error) {
        if (!isCurrent()) {
          return { status: "superseded" };
        }
        if (error === NATIVE_MESSAGE_TIMEOUT || isHostMissing(error)) {
          const code = error === NATIVE_MESSAGE_TIMEOUT ? "native_host_timeout" : "host_not_found";
          return await writeState("retrying", code);
        }
        return await writeState("manual_required", "native_host_error");
      }
      if (!isCurrent()) {
        return { status: "superseded" };
      }
      let parsed = nativeResponse(response, nonce);
      if (parsed.kind === "failure" && parsed.code === "invalid_request") {
        const legacyNonce = randomRelayBase64Url(crypto, 16);
        try {
          const legacyResponse = await sendNativeBootstrap(chrome, {
            v: 1,
            op: "bootstrap",
            nonce: legacyNonce,
          });
          if (!isCurrent()) {
            return { status: "superseded" };
          }
          parsed = nativeResponse(legacyResponse, legacyNonce);
        } catch {
          if (!isCurrent()) {
            return { status: "superseded" };
          }
          return await writeState("manual_required", "native_host_error");
        }
      }
      if (parsed.kind === "malformed") {
        return await writeState("manual_required", "malformed_response");
      }
      if (parsed.kind === "failure") {
        return await writeState(
          parsed.code === "pairing_unavailable" ? "retrying" : "manual_required",
          parsed.code,
        );
      }
      const current = await getPairing();
      if (
        !isCurrent() ||
        (current?.relayUrl &&
          (!oldPairing ||
            current.relayUrl !== oldPairing.relayUrl ||
            current.token !== oldPairing.token ||
            current.authVersion !== 2))
      ) {
        return { status: "superseded" };
      }
      let nextPairing = parsed.pairing;
      if (oldPairing) {
        checkedOldPairing = oldKey;
        if (
          parsed.pairing.authVersion !== 3 ||
          parsed.pairing.pairingSchemaVersion !== 1 ||
          oldPairing.token !== parsed.pairing.token
        ) {
          return { status: "existing" };
        }
        const oldUrl = new URL(oldPairing.relayUrl);
        const nextUrl = new URL(parsed.pairing.relayUrl);
        const oldListener = relayListenerAudience(
          extensionRelayListenerKind(oldUrl),
          Number(oldUrl.port || (oldUrl.protocol === "wss:" ? 443 : 80)),
        );
        const expectedListener =
          oldUrl.pathname === "/extension"
            ? relayListenerAudience("relay", parsed.pairing.localRelayPort)
            : parsed.pairing.listener;
        const sameLocalTarget =
          isLoopbackHost(oldUrl.hostname) &&
          isLoopbackHost(nextUrl.hostname) &&
          oldListener === expectedListener &&
          (!oldPairing.listener || oldPairing.listener === expectedListener) &&
          (!oldUrl.searchParams.has("profile") ||
            oldUrl.searchParams.get("profile") === parsed.pairing.browserProfile);
        if (!sameLocalTarget) {
          return { status: "existing" };
        }
        nextPairing = {
          ...parsed.pairing,
          relayUrl: oldPairing.relayUrl,
          gatewayUrl: oldPairing.gatewayUrl,
          listener: expectedListener,
        };
      }
      const applied = await applyPairing({
        pairing: nextPairing,
        accessMode: oldPairing?.accessMode ?? ACCESS_MODE_ALL,
        source: oldPairing ? "native-migration" : "native",
        ...(oldPairing
          ? { expectedPairing: { relayUrl: oldPairing.relayUrl, token: oldPairing.token } }
          : {}),
        isCurrent,
      });
      if (!isCurrent()) {
        return { status: "superseded" };
      }
      if (!applied?.ok) {
        if (applied?.existing) {
          return { status: "existing" };
        }
        return await writeState("manual_required", "pairing_rejected");
      }
      await writeState("ready");
      return { status: "paired" };
    })().finally(() => {
      inFlight = null;
    });
    return await inFlight;
  }

  function disableSynchronously() {
    disabledNow = true;
    generation += 1;
    return chrome.storage.local.set({
      [DISABLED_KEY]: true,
      [STATE_KEY]: "disabled",
    });
  }

  async function enable({ attemptNow = true } = {}) {
    disabledNow = false;
    generation += 1;
    await chrome.storage.local.remove([DISABLED_KEY, STATE_KEY, FAILURE_KEY]);
    return attemptNow ? await attempt() : { status: "enabled" };
  }

  async function status() {
    const pairing = await getPairing();
    const state = await readState();
    return {
      disabled: state.disabled,
      state: pairing?.relayUrl ? "ready" : state.state,
      ...(state.failureCode ? { failureCode: state.failureCode } : {}),
    };
  }

  return { attempt, disableSynchronously, enable, status };
}

const COPILOT_LOCAL_KEYS = [
  "copilotSessionRegistryV1",
  "copilotDeviceIdentitiesV1",
  "copilotDeviceTokensV1",
];
const COPILOT_SESSION_KEYS = ["copilotBrowserInstanceV1", "copilotPanelBindingsV1"];
const RETIRED_COPILOT_CUSTODY_BLOCKED_KEY = "retiredCopilotCustodyBlockedV1";

function canClearRetiredCopilotRegistry(value) {
  return (
    hasExactKeys(value, ["sessions", "pendingArchives"]) &&
    value.sessions !== null &&
    typeof value.sessions === "object" &&
    !Array.isArray(value.sessions) &&
    Object.keys(value.sessions).length === 0 &&
    Array.isArray(value.pendingArchives) &&
    value.pendingArchives.length === 0
  );
}

/** Explicitly discard every retired copilot key. */
export async function discardRetiredCopilotState() {
  const chrome = globalThis.chrome;
  await chrome.storage.local.set({ [RETIRED_COPILOT_CUSTODY_BLOCKED_KEY]: true });
  await chrome.storage.session.remove(COPILOT_SESSION_KEYS);
  await chrome.storage.local.remove(COPILOT_LOCAL_KEYS);
  await chrome.storage.local.remove([RETIRED_COPILOT_CUSTODY_BLOCKED_KEY]);
}

/** Clear harmless retired state, or preserve custody and fail closed. */
export async function prepareRetiredCopilotState() {
  const chrome = globalThis.chrome;
  let stored;
  try {
    stored = await chrome.storage.local.get([
      RETIRED_COPILOT_CUSTODY_BLOCKED_KEY,
      COPILOT_LOCAL_KEYS[0],
    ]);
  } catch {
    return { blocked: true };
  }
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    return { blocked: true };
  }
  if (Object.hasOwn(stored, RETIRED_COPILOT_CUSTODY_BLOCKED_KEY)) {
    return { blocked: true };
  }
  if (
    Object.hasOwn(stored, COPILOT_LOCAL_KEYS[0]) &&
    !canClearRetiredCopilotRegistry(stored[COPILOT_LOCAL_KEYS[0]])
  ) {
    return { blocked: true };
  }
  try {
    // No custody remains, so partial cleanup is safe to retry on the next worker.
    // Reserve the durable marker for explicit discard of potentially live custody.
    await chrome.storage.session.remove(COPILOT_SESSION_KEYS);
    await chrome.storage.local.remove(COPILOT_LOCAL_KEYS);
  } catch {
    return { blocked: true };
  }
  return { blocked: false };
}
