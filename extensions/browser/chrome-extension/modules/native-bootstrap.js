import {
  randomRelayBase64Url,
  extensionRelayListenerKind,
  relayListenerAudience,
} from "./relay-auth-v2-crypto.js";
import { ACCESS_MODE_ALL, isLoopbackHost, parsePairingString } from "./relay-core.js";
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

export async function readNativeBootstrapTimeoutMs() {
  let configuredMs;
  try {
    const settings = await chrome.storage?.local?.get?.(["nativeBootstrapTimeoutMs"]);
    configuredMs = settings?.nativeBootstrapTimeoutMs;
  } catch {}
  return Number.isSafeInteger(configuredMs) && configuredMs > 0 && configuredMs <= 2_147_000_000
    ? configuredMs
    : NATIVE_MESSAGE_TIMEOUT_MS;
}

function sendNativeBootstrap(chromeApi, request, timeoutMs) {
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
    const timeoutId = setTimeout(() => finish(reject, NATIVE_MESSAGE_TIMEOUT), timeoutMs);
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

export async function requestRelayEnsure(relayPort, timeoutMs) {
  const nonce = randomRelayBase64Url(crypto, 16);
  await sendNativeBootstrap(chrome, { v: 1, op: "ensure_relay", nonce, relayPort }, timeoutMs);
}

export function createNativeBootstrapController({ getPairing, applyPairing }) {
  const chrome = globalThis.chrome;
  let inFlight = null;
  let disabledNow = false;
  let generation = 0;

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
      const oldPairing = pairing?.relayUrl && pairing.authVersion === 2 ? pairing : null;
      if (
        pairing?.relayUrl &&
        (!refreshExisting || !oldPairing || !isLoopbackHost(new URL(pairing.relayUrl).hostname))
      ) {
        await writeState("ready");
        return { status: "existing" };
      }
      const [state, timeoutMs] = await Promise.all([readState(), readNativeBootstrapTimeoutMs()]);
      if (!isCurrent()) {
        return { status: disabledNow ? "disabled" : "superseded" };
      }
      if (state.state === "manual_required") {
        return { status: "manual_required", code: state.failureCode };
      }
      const bootstrap = async (modern) => {
        const nonce = randomRelayBase64Url(crypto, 16);
        const response = await sendNativeBootstrap(
          chrome,
          { v: 1, op: "bootstrap", nonce, ...(modern && { authVersion: 3 }) },
          timeoutMs,
        );
        return nativeResponse(response, nonce);
      };
      let parsed;
      try {
        parsed = await bootstrap(true);
        if (isCurrent() && parsed.kind === "failure" && parsed.code === "invalid_request") {
          if (oldPairing) {
            return { status: "existing" };
          }
          parsed = await bootstrap(false);
        }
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
      if (parsed.kind === "malformed") {
        return await writeState("manual_required", "malformed_response");
      }
      if (parsed.kind === "failure") {
        return await writeState(
          parsed.code === "pairing_unavailable" ? "retrying" : "manual_required",
          parsed.code,
        );
      }
      let nextPairing = parsed.pairing;
      if (oldPairing) {
        const old = new URL(oldPairing.relayUrl);
        const next = new URL(nextPairing.relayUrl);
        const kind = extensionRelayListenerKind(old);
        const listener =
          kind === "relay" && nextPairing.localRelayPort
            ? relayListenerAudience("relay", nextPairing.localRelayPort)
            : nextPairing.listener;
        if (
          !nextPairing.listener ||
          nextPairing.token !== oldPairing.token ||
          !isLoopbackHost(next.hostname) ||
          listener !==
            relayListenerAudience(kind, Number(old.port || (old.protocol === "wss:" ? 443 : 80))) ||
          (kind === "gateway" &&
            !old.searchParams.has("profile") &&
            next.searchParams.has("profile") &&
            !nextPairing.defaultProfile) ||
          (old.searchParams.has("profile") &&
            old.searchParams.get("profile") !== next.searchParams.get("profile"))
        ) {
          return { status: "existing" };
        }
        nextPairing = {
          ...oldPairing,
          listener,
          defaultProfile:
            kind === "relay" ? next.searchParams.get("profile") : nextPairing.defaultProfile,
        };
      }
      const applied = await applyPairing({
        pairing: nextPairing,
        accessMode: oldPairing?.accessMode ?? ACCESS_MODE_ALL,
        source: oldPairing ? "native-migration" : "native",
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

export async function discardRetiredCopilotState() {
  const chrome = globalThis.chrome;
  await chrome.storage.local.set({ [RETIRED_COPILOT_CUSTODY_BLOCKED_KEY]: true });
  await chrome.storage.session.remove(COPILOT_SESSION_KEYS);
  await chrome.storage.local.remove(COPILOT_LOCAL_KEYS);
  await chrome.storage.local.remove([RETIRED_COPILOT_CUSTODY_BLOCKED_KEY]);
}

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
    await chrome.storage.session.remove(COPILOT_SESSION_KEYS);
    await chrome.storage.local.remove(COPILOT_LOCAL_KEYS);
  } catch {
    return { blocked: true };
  }
  return { blocked: false };
}
