import { PlatformMessageNotDispatchedError } from "openclaw/plugin-sdk/error-runtime";
import { readResponseWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard, GuardedFetchRedirectError } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { safeParseJson } from "openclaw/plugin-sdk/text-utility-runtime";
import { isSignalWireProjectId, normalizeSignalWireSpaceHostname } from "./account-config.js";
import { assertSmsCredentialOwnerAvailable } from "./credential-availability.js";
import { isSmsE164Number } from "./phone.js";
import { isSmsPublicHttpsUrl } from "./public-webhook-url.js";
import type { ResolvedSmsAccount, SmsSendResult } from "./types.js";

export const SIGNALWIRE_MESSAGE_BODY_MAX_LENGTH = 1600;
const SIGNALWIRE_API_TIMEOUT_MS = 30_000;
const SIGNALWIRE_API_SUCCESS_LIMIT_BYTES = 1024 * 1024;
const SIGNALWIRE_MESSAGE_ID_MAX_LENGTH = 128;
const SIGNALWIRE_HISTORY_SIZE = 3;
const SIGNALWIRE_REST_STATUSES = new Set([
  "queued",
  "initiated",
  "sent",
  "failed",
  "delivered",
  "undelivered",
  "received",
]);
const SIGNALWIRE_DIRECTIONS = new Set([
  "inbound",
  "outbound-api",
  "outbound-call",
  "outbound-reply",
]);

class SignalWireApiError extends Error {
  constructor(
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

export function isSignalWireCredentialsRejected(error: unknown): boolean {
  return (
    error instanceof SignalWireApiError && (error.httpStatus === 401 || error.httpStatus === 403)
  );
}

export function isSignalWireMessageId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= SIGNALWIRE_MESSAGE_ID_MAX_LENGTH &&
    !/[\s\p{C}]/u.test(value)
  );
}

export function isSameSignalWireProject(value: unknown, projectId: string): boolean {
  return isSignalWireProjectId(value) && value.toLowerCase() === projectId.toLowerCase();
}

function noSignalWireDispatch(message: string, retryable = false) {
  return new PlatformMessageNotDispatchedError(message, { cause: undefined, retryable });
}

function assertSignalWireCredentialOwnerAvailable(account: ResolvedSmsAccount) {
  try {
    assertSmsCredentialOwnerAvailable(account);
  } catch {
    throw noSignalWireDispatch("SignalWire credentials are unavailable or have changed.", true);
  }
}

function signalWireHttpError(
  operation: string,
  status: number,
  sending: boolean,
): SignalWireApiError {
  const reason =
    status === 401 || status === 403
      ? "API credentials rejected"
      : status === 429
        ? "rate limit exceeded"
        : "unexpected response";
  const unknown = sending && (status >= 500 || (status >= 200 && status < 300));
  return new SignalWireApiError(
    `SignalWire SMS ${operation} failed: ${reason} (HTTP ${status}).${unknown ? " Delivery is unknown." : ""}`,
    status,
  );
}

async function requestSignalWireApi(params: {
  account: ResolvedSmsAccount;
  resource?: "Messages" | "IncomingPhoneNumbers";
  body?: URLSearchParams;
  query?: URLSearchParams;
  signal?: AbortSignal;
  timeoutMs?: number;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
}): Promise<Record<string, unknown>> {
  const { account, body, query, signal } = params;
  const hostname = normalizeSignalWireSpaceHostname(account.signalwireSpaceUrl);
  if (
    account.provider !== "signalwire" ||
    !account.enabled ||
    !hostname ||
    !isSignalWireProjectId(account.accountSid) ||
    !account.authToken.trim()
  ) {
    throw noSignalWireDispatch(
      "SignalWire requires an enabled account with valid API credentials.",
    );
  }
  const endpoint = new URL(
    `/api/laml/2010-04-01/Accounts/${account.accountSid}/${params.resource ?? "Messages"}`,
    `https://${hostname}`,
  );
  if (query) {
    endpoint.search = query.toString();
  }
  const operation = body
    ? "send"
    : params.resource === "IncomingPhoneNumbers"
      ? "phone number lookup"
      : "message lookup";
  const init: RequestInit = {
    method: body ? "POST" : "GET",
    headers: {
      authorization: `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString("base64")}`,
      ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    },
    ...(body ? { body } : {}),
  };
  const assertCurrent = () => {
    if (signal?.aborted) {
      throw noSignalWireDispatch(`SignalWire SMS ${operation} was cancelled before dispatch.`);
    }
    assertSignalWireCredentialOwnerAvailable(account);
  };
  assertCurrent();
  let requestStarted = false;
  const unknownDelivery = body ? " Delivery is unknown." : "";
  try {
    await params.onPlatformSendDispatch?.();
    const guarded = await fetchWithSsrFGuard({
      url: endpoint.href,
      init,
      timeoutMs: Math.min(params.timeoutMs ?? SIGNALWIRE_API_TIMEOUT_MS, SIGNALWIRE_API_TIMEOUT_MS),
      signal,
      beforeRequest: () => {
        assertCurrent();
        params.assertDirectAdapterHandoff?.();
        requestStarted = true;
      },
      auditContext: "sms-signalwire-api",
      capture: false,
      requireHttps: true,
      maxRedirects: 0,
      policy: { allowedHostnames: [hostname] },
    });
    try {
      if (guarded.response.status !== (body ? 201 : 200)) {
        throw signalWireHttpError(operation, guarded.response.status, Boolean(body));
      }
      const bytes = await readResponseWithLimit(
        guarded.response,
        SIGNALWIRE_API_SUCCESS_LIMIT_BYTES,
        {
          signal: guarded.signal,
          onOverflow: () =>
            new SignalWireApiError(
              `SignalWire SMS ${operation} response exceeds 1 MiB.${unknownDelivery}`,
            ),
        },
      );
      const payload = safeParseJson<unknown>(bytes.toString("utf8"));
      if (!isRecord(payload)) {
        throw new SignalWireApiError(
          `SignalWire SMS ${operation} returned malformed JSON.${unknownDelivery}`,
        );
      }
      return payload;
    } finally {
      await guarded.release();
    }
  } catch (error) {
    if (
      (!requestStarted && error instanceof PlatformMessageNotDispatchedError) ||
      error instanceof SignalWireApiError
    ) {
      throw error;
    }
    const reason = signal?.aborted
      ? "was cancelled"
      : error instanceof GuardedFetchRedirectError
        ? "received a redirect"
        : error instanceof Error && error.name === "TimeoutError"
          ? "timed out"
          : "could not complete the request";
    if (!requestStarted) {
      throw noSignalWireDispatch(
        `SignalWire SMS ${operation} ${reason} before dispatch.`,
        !signal?.aborted,
      );
    }
    throw new SignalWireApiError(
      `SignalWire SMS ${operation} ${reason} after dispatch.${unknownDelivery}`,
    );
  }
}

function readSignalWireMessage(payload: unknown, projectId: string, sending = false) {
  const unknownDelivery = sending ? " Delivery is unknown." : "";
  if (!isRecord(payload)) {
    throw new SignalWireApiError("SignalWire returned a malformed SMS message.");
  }
  if (
    payload.account_sid !== undefined &&
    !isSameSignalWireProject(payload.account_sid, projectId)
  ) {
    throw new SignalWireApiError(
      `SignalWire returned a message for a different project.${unknownDelivery}`,
    );
  }
  const sid = typeof payload.sid === "string" ? payload.sid : "";
  if (!isSignalWireMessageId(sid)) {
    throw new SignalWireApiError(
      `SignalWire returned an invalid SMS message ID.${unknownDelivery}`,
    );
  }
  const status =
    typeof payload.status === "string" && SIGNALWIRE_REST_STATUSES.has(payload.status)
      ? payload.status
      : undefined;
  return { payload, sid, status };
}

export async function sendSmsViaSignalWire(params: {
  account: ResolvedSmsAccount;
  to: string;
  text?: string;
  mediaUrls?: readonly string[];
  statusCallbackUrl?: string;
  signal?: AbortSignal;
  onPlatformSendDispatch?: () => Promise<void>;
  assertDirectAdapterHandoff?: () => void;
}): Promise<SmsSendResult> {
  const { account, to, text, mediaUrls = [] } = params;
  if (!isSmsE164Number(account.fromNumber) || !isSmsE164Number(to) || account.messagingServiceSid) {
    throw noSignalWireDispatch("SignalWire SMS requires a sender and recipient in E.164 format.");
  }
  if (text && text.length > SIGNALWIRE_MESSAGE_BODY_MAX_LENGTH) {
    throw noSignalWireDispatch("SignalWire SMS supports at most 1600 characters per message.");
  }
  if (!text?.trim() && mediaUrls.length === 0) {
    throw noSignalWireDispatch("SignalWire SMS requires text or media.");
  }
  if (mediaUrls.length > 1 || mediaUrls.some((url) => !isSmsPublicHttpsUrl(url))) {
    throw noSignalWireDispatch("SignalWire SMS supports one public HTTPS attachment URL.");
  }
  const callbackUrl = params.statusCallbackUrl?.trim();
  if (
    params.statusCallbackUrl !== undefined &&
    (!callbackUrl || !isSmsPublicHttpsUrl(callbackUrl))
  ) {
    throw noSignalWireDispatch(
      "SignalWire SMS status callbacks require a public HTTPS URL without a fragment.",
    );
  }
  const body = new URLSearchParams({ From: account.fromNumber, To: to });
  if (text?.trim()) {
    body.set("Body", text);
  }
  for (const mediaUrl of mediaUrls) {
    body.append("MediaUrl", mediaUrl.trim());
  }
  if (callbackUrl) {
    body.set("StatusCallback", callbackUrl);
  }
  const response = await requestSignalWireApi({ ...params, body });
  const { sid, status } = readSignalWireMessage(response, account.accountSid, true);
  return {
    sid,
    to,
    from: account.fromNumber,
    ...(status ? { status } : {}),
  };
}

export async function listSignalWireMessages(params: {
  account: ResolvedSmsAccount;
  to: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}) {
  if (!isSmsE164Number(params.to)) {
    throw noSignalWireDispatch("SignalWire SMS message lookup requires an E.164 recipient.");
  }
  const response = await requestSignalWireApi({
    ...params,
    query: new URLSearchParams({ To: params.to, PageSize: String(SIGNALWIRE_HISTORY_SIZE) }),
  });
  if (!Array.isArray(response.messages)) {
    throw new SignalWireApiError("SignalWire SMS message lookup did not return a message list.");
  }
  return response.messages.slice(0, SIGNALWIRE_HISTORY_SIZE).map((item) => {
    const { payload, sid, status } = readSignalWireMessage(item, params.account.accountSid);
    const direction =
      typeof payload.direction === "string" && SIGNALWIRE_DIRECTIONS.has(payload.direction)
        ? payload.direction
        : undefined;
    return { sid, status, direction };
  });
}

function nullableString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export type SignalWireIncomingPhoneNumber = {
  phoneNumber: string;
  smsUrl: string;
  smsMethod: string;
  smsApplicationSid: string;
};

export async function findSignalWireIncomingPhoneNumber(params: {
  account: ResolvedSmsAccount;
  phoneNumber: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<SignalWireIncomingPhoneNumber | undefined> {
  if (!isSmsE164Number(params.phoneNumber)) {
    throw noSignalWireDispatch("SignalWire phone number lookup requires an E.164 number.");
  }
  const response = await requestSignalWireApi({
    ...params,
    resource: "IncomingPhoneNumbers",
    query: new URLSearchParams({ PhoneNumber: params.phoneNumber }),
  });
  if (!Array.isArray(response.incoming_phone_numbers)) {
    throw new SignalWireApiError(
      "SignalWire SMS phone number lookup did not return a phone number list.",
    );
  }
  for (const item of response.incoming_phone_numbers) {
    if (!isRecord(item) || item.phone_number !== params.phoneNumber) {
      continue;
    }
    if (
      item.account_sid !== undefined &&
      !isSameSignalWireProject(item.account_sid, params.account.accountSid)
    ) {
      throw new SignalWireApiError("SignalWire returned a phone number for a different project.");
    }
    return {
      phoneNumber: item.phone_number,
      smsUrl: nullableString(item.sms_url),
      smsMethod: nullableString(item.sms_method).toUpperCase(),
      smsApplicationSid: nullableString(item.sms_application_sid),
    };
  }
  return undefined;
}
