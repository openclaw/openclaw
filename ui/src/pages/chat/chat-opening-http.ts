import {
  buildChatSendHttpProof,
  CHAT_REPLY_HTTP_PATH,
  CHAT_SEND_HTTP_PATH,
} from "../../../../src/shared/chat-send-http-proof.js";
import { isPersonDeviceAuthToken } from "../../../../src/shared/device-auth.js";
import { roleScopesAllow } from "../../../../src/shared/operator-scope-compat.js";
import {
  loadDeviceAuthToken,
  loadOrCreateDeviceIdentity,
  peekStoredDeviceIdentityId,
  signDevicePayload,
} from "../../lib/nodes/index.ts";
import { isUiGlobalSessionKey } from "../../lib/sessions/session-key.ts";
import type { OpeningEntry } from "./chat-opening-outbox.ts";

type OpeningHttpInput = {
  gatewayUrl: string;
  sessionKey: string;
  row: OpeningEntry;
  isCurrent: () => boolean;
};

export function canUseOpeningChatHttpCredential(gatewayUrl: string, deviceId: string): boolean {
  return !isPersonDeviceAuthToken(
    loadDeviceAuthToken({ gatewayUrl, deviceId, role: "operator" })?.token,
  );
}

async function requestOpeningChat(
  input: OpeningHttpInput,
  path: typeof CHAT_SEND_HTTP_PATH | typeof CHAT_REPLY_HTTP_PATH,
  signal?: AbortSignal,
): Promise<unknown> {
  const reading = path === CHAT_REPLY_HTTP_PATH;
  const { row, sessionKey, gatewayUrl, isCurrent } = input;
  const binding = row.binding;
  const retained = binding?.http;
  let reason = "binding-missing";
  try {
    if (!binding || !retained) {
      throw new Error();
    }
    reason = "secure-crypto-missing";
    if (!globalThis.crypto?.subtle) {
      throw new Error();
    }
    reason = "gate-false";
    if (signal?.aborted || !isCurrent()) {
      throw new Error();
    }
    reason = "invalid-gateway-url";
    const url = new URL(gatewayUrl);
    if (url.protocol !== "wss:" && url.protocol !== "ws:") {
      throw new Error("Invalid Gateway URL");
    }
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    reason = "origin-mismatch";
    if (
      url.origin !== location.origin ||
      url.username ||
      url.password ||
      (reading && url.protocol !== "https:")
    ) {
      throw new Error("Opening send requires the same Gateway origin");
    }
    url.pathname = url.pathname.replace(/\/$/u, "") + path;
    url.search = "";
    url.hash = "";
    reason = "identity-missing";
    const storedDeviceId = peekStoredDeviceIdentityId();
    if (!storedDeviceId) {
      throw new Error();
    }
    reason = "identity-changed";
    if (storedDeviceId !== retained.deviceId) {
      throw new Error("Opening send device changed");
    }
    reason = "identity-load-failed";
    const identity = await loadOrCreateDeviceIdentity();
    reason = "identity-changed";
    if (identity.deviceId !== retained.deviceId) {
      throw new Error();
    }
    const token = loadDeviceAuthToken({
      deviceId: identity.deviceId,
      gatewayUrl,
      role: "operator",
    });
    reason = "device-token-scope";
    if (
      token &&
      (isPersonDeviceAuthToken(token.token) ||
        !roleScopesAllow({
          role: "operator",
          requestedScopes: [reading ? "operator.sessions.read" : "operator.sessions.write"],
          allowedScopes: token.scopes,
        }))
    ) {
      throw new Error("No scoped paired credential");
    }
    reason = "proof-preparation-failed";
    const body = JSON.stringify({
      expectedProfileId: retained.profileId,
      sessionKey,
      ...(isUiGlobalSessionKey(sessionKey) ? { agentId: binding.agentId } : {}),
      sessionId: binding.sessionId,
      ...(!reading
        ? { expectedSessionId: binding.sessionId, message: row.message, deliver: false }
        : {}),
      idempotencyKey: row.id,
    });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const nonce = crypto.randomUUID().replaceAll("-", "");
    const timestamp = Date.now();
    reason = "signing-failed";
    const signature = await signDevicePayload(
      identity.privateKey,
      buildChatSendHttpProof({
        path,
        audience: url.origin,
        deviceId: identity.deviceId,
        timestamp,
        nonce,
        sessionKey,
        idempotencyKey: row.id,
        bodySha256: Array.from(new Uint8Array(digest), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join(""),
      }),
    );
    reason = "gate-false-after-signing";
    if (signal?.aborted || !isCurrent()) {
      throw new Error();
    }
    reason = "fetch-threw";
    const response = await fetch(url, {
      method: "POST",
      credentials: token ? "omit" : "same-origin",
      redirect: "error",
      cache: "no-store",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(12_000)])
        : AbortSignal.timeout(12_000),
      headers: {
        ...(token
          ? { authorization: `Bearer ${token.token}` }
          : { "x-openclaw-device-id": identity.deviceId }),
        "content-type": "application/json",
        "x-openclaw-device-timestamp": String(timestamp),
        "x-openclaw-device-nonce": nonce,
        "x-openclaw-device-signature": signature,
      },
      body,
    });
    reason = "http-non-2xx";
    if (!response.ok) {
      throw new Error("Opening send not acknowledged over HTTP");
    }
    reason = "response-decode-failed";
    return await response.json();
  } catch {
    // Fixed codes only: never log the URL, credential, signature or message.
    if (!signal?.aborted) {
      console.debug(`opening-chat-http ${reason}`);
    }
    throw new Error(`Opening HTTPS ${reading ? "reply" : "send"}: ${reason}`);
  }
}

export async function sendOpeningChatOverHttp(input: OpeningHttpInput): Promise<void> {
  const reply = (await requestOpeningChat(input, CHAT_SEND_HTTP_PATH)) as {
    ok?: boolean;
    payload?: { runId?: string; status?: string };
  } | null;
  if (
    !reply?.ok ||
    reply.payload?.runId !== input.row.id ||
    !["started", "in_flight", "ok"].includes(reply.payload?.status ?? "")
  ) {
    throw new Error("Opening send not acknowledged over HTTP");
  }
}

function waitForReplyPoll(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

export async function pollOpeningChatReplyOverHttp(
  input: OpeningHttpInput,
  ownerSignal: AbortSignal,
): Promise<unknown[] | undefined> {
  const signal = AbortSignal.any([ownerSignal, AbortSignal.timeout(120_000)]);
  for (let attempt = 0; attempt < 32; attempt++) {
    if (attempt > 0) {
      await waitForReplyPoll(Math.min(250 * 2 ** (attempt - 1), 4_000), signal);
    }
    if (signal.aborted || !input.isCurrent()) {
      return;
    }
    const reply = (await requestOpeningChat(input, CHAT_REPLY_HTTP_PATH, signal).catch(
      () => null,
    )) as {
      ok?: boolean;
      payload?: { status?: string; messages?: unknown[] };
    } | null;
    if (signal.aborted || !input.isCurrent()) {
      return;
    }
    if (!reply?.ok || !reply.payload) {
      return;
    }
    switch (reply.payload.status) {
      case "pending":
        break;
      case "final":
      case "failed":
        return Array.isArray(reply.payload.messages) ? reply.payload.messages : undefined;
      default:
        return;
    }
  }
  return undefined;
}
