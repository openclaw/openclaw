import http from "node:http";
import https from "node:https";
import type { ChannelMessageSendTextContext } from "openclaw/plugin-sdk/channel-outbound";
import {
  PlatformMessageNotDispatchedError,
  toErrorObject,
} from "openclaw/plugin-sdk/error-runtime";
import { captureEffectAuthority } from "openclaw/plugin-sdk/fetch-runtime";
import { resolvePositiveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import {
  buildQaTarget,
  parseQaTarget,
  type QaTargetParts,
  type QaBusCreateThreadInput,
  type QaBusDeleteMessageInput,
  type QaBusEditMessageInput,
  type QaBusReactToMessageInput,
  type QaBusReadMessageInput,
  type QaBusOutboundMessageInput,
  type QaBusInboundMessageInput,
  type QaBusMessage,
  type QaBusPollResult,
  type QaBusSearchMessagesInput,
  type QaBusStateSnapshot,
  type QaBusThread,
} from "openclaw/plugin-sdk/qa-channel-protocol";
import { readByteStreamWithLimit } from "openclaw/plugin-sdk/response-limit-runtime";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import { originalPostObserver } from "./original-post-observer.js";
export { normalizeOptionalString as normalizeQaTarget } from "openclaw/plugin-sdk/string-coerce-runtime";

export { buildQaTarget, parseQaTarget };

export type {
  QaBusAttachment,
  QaBusConversation,
  QaBusConversationKind,
  QaBusCreateThreadInput,
  QaBusDeleteMessageInput,
  QaBusEditMessageInput,
  QaBusEvent,
  QaBusInboundMessageInput,
  QaBusMessage,
  QaBusOutboundMessageInput,
  QaBusPollInput,
  QaBusPollResult,
  QaBusReactToMessageInput,
  QaBusReadMessageInput,
  QaBusSearchMessagesInput,
  QaBusStateSnapshot,
  QaBusThread,
  QaBusToolCall,
  QaBusWaitForInput,
} from "openclaw/plugin-sdk/qa-channel-protocol";

type QaBusAccountRequest<T> = Omit<T, "accountId" | "timestamp"> & {
  baseUrl: string;
  accountId: string;
};
const QA_BUS_JSON_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const QA_BUS_REQUEST_TIMEOUT_MS = 10_000;
const QA_BUS_MESSAGE_REQUEST_TIMEOUT_MS = 30_000;
const QA_BUS_STATE_TIMEOUT_MS = 10_000;

type QaBusPostOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeRequest?: () => void;
};

export type QaMessageSendHandoff = Pick<
  ChannelMessageSendTextContext,
  "signal" | "onPlatformSendDispatch" | "assertDirectAdapterHandoff"
>;

function messageNotDispatched(cause: unknown): PlatformMessageNotDispatchedError {
  return cause instanceof PlatformMessageNotDispatchedError
    ? cause
    : new PlatformMessageNotDispatchedError(
        cause instanceof Error ? cause.message : "QA message handoff refused",
        { cause, retryable: false },
      );
}

function buildQaBusUrl(baseUrl: string, path: string): URL {
  const normalizedBaseUrl = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  return new URL(path.replace(/^\/+/, ""), normalizedBaseUrl);
}

async function readQaBusNodeJsonResponse<T>(
  response: http.IncomingMessage,
  label: string,
  observed?: (bytes: Buffer, value: T | undefined, finishedAt: number) => void,
): Promise<T> {
  const bytes = await readByteStreamWithLimit(response, {
    maxBytes: QA_BUS_JSON_RESPONSE_MAX_BYTES,
    onOverflow: ({ maxBytes }) => new Error(`${label}: JSON response exceeds ${maxBytes} bytes`),
  });
  const finishedAt = observed ? performance.now() : 0;
  const text = bytes.toString("utf8");
  let parsed: T | undefined;
  try {
    parsed = text ? (JSON.parse(text) as T) : ({} as T);
    return parsed;
  } catch (cause) {
    throw new Error(`${label}: malformed JSON response`, { cause });
  } finally {
    if (observed) {
      try {
        observed(bytes, parsed, finishedAt);
      } catch {
        /* evidence unavailable; do not change the caller */
      }
    }
  }
}

async function postJson<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  options: QaBusPostOptions = {},
): Promise<T> {
  return captureEffectAuthority().initiate(async () => {
    const url = buildQaBusUrl(baseUrl, path);
    const payload = JSON.stringify(body);
    const client = url.protocol === "https:" ? https : http;
    const timeoutMs = resolvePositiveTimerTimeoutMs(options.timeoutMs, QA_BUS_REQUEST_TIMEOUT_MS);
    const witness = originalPostObserver(url, path, body, timeoutMs);
    witness?.timerStart();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    witness?.timerArmed();
    const signal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    return await new Promise<T>((resolve, reject) => {
      options.beforeRequest?.();
      const request = client.request(
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            connection: "close",
          },
          signal,
        },
        (response) => {
          const label = `qa-bus ${path}`;
          witness?.response(response);
          void readQaBusNodeJsonResponse<T | { error?: string }>(
            response,
            label,
            witness
              ? (bytes, parsed, finishedAt) =>
                  witness.body(response, bytes, parsed, signal, finishedAt)
              : undefined,
          ).then(
            (parsed) => {
              if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
                const error =
                  typeof parsed === "object" && parsed && "error" in parsed
                    ? parsed.error
                    : undefined;
                reject(new Error(error || `qa-bus request failed: ${response.statusCode ?? 500}`));
                witness?.settled(false, signal);
                return;
              }
              resolve(parsed as T);
              witness?.settled(true, signal);
            },
            (error: unknown) => {
              reject(toErrorObject(error, "Non-Error rejection"));
              witness?.settled(false, signal);
            },
          );
          response.on("error", reject);
        },
      );

      witness?.request(request);
      request.on("error", reject);
      request.end(payload);
    });
  });
}

export function resolveQaTargetThread(params: {
  target: string;
  threadId?: string | number | null;
}): { target: QaTargetParts; threadId?: string } {
  const target = parseQaTarget(params.target);
  const explicitThreadId = params.threadId == null ? "" : String(params.threadId).trim();
  if (target.threadId && explicitThreadId && target.threadId !== explicitThreadId) {
    throw new Error("qa-channel target conflicts with the explicit threadId");
  }
  const threadId = explicitThreadId || target.threadId;
  return {
    target,
    ...(threadId ? { threadId } : {}),
  };
}

export async function pollQaBus(params: {
  baseUrl: string;
  accountId: string;
  cursor: number;
  completedEventCursors?: number[];
  adoptedEventCursors?: number[];
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<QaBusPollResult> {
  return await postJson<QaBusPollResult>(
    params.baseUrl,
    "/v1/poll",
    {
      accountId: params.accountId,
      cursor: params.cursor,
      completedEventCursors: params.completedEventCursors,
      adoptedEventCursors: params.adoptedEventCursors,
      timeoutMs: params.timeoutMs,
    },
    {
      signal: params.signal,
      timeoutMs: params.timeoutMs + QA_BUS_REQUEST_TIMEOUT_MS,
    },
  );
}

export async function sendQaBusMessage(
  params: QaBusAccountRequest<QaBusOutboundMessageInput> & QaMessageSendHandoff,
) {
  const { signal, onPlatformSendDispatch, assertDirectAdapterHandoff, ...body } = params;
  const assertCurrent = () => {
    try {
      signal?.throwIfAborted();
      assertDirectAdapterHandoff?.();
    } catch (cause) {
      throw messageNotDispatched(cause);
    }
  };
  assertCurrent();
  try {
    await onPlatformSendDispatch?.();
  } catch (cause) {
    throw messageNotDispatched(cause);
  }
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/outbound/message", body, {
    signal,
    beforeRequest: assertCurrent,
    timeoutMs: QA_BUS_MESSAGE_REQUEST_TIMEOUT_MS,
  });
}

export async function createQaBusThread(params: QaBusAccountRequest<QaBusCreateThreadInput>) {
  return await postJson<{ thread: QaBusThread }>(
    params.baseUrl,
    "/v1/actions/thread-create",
    params,
  );
}

export async function reactToQaBusMessage(params: QaBusAccountRequest<QaBusReactToMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/react", params);
}

export async function editQaBusMessage(params: QaBusAccountRequest<QaBusEditMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/edit", params);
}

export async function deleteQaBusMessage(params: QaBusAccountRequest<QaBusDeleteMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/delete", params);
}

export async function readQaBusMessage(params: QaBusAccountRequest<QaBusReadMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/read", params);
}

export async function searchQaBusMessages(params: {
  baseUrl: string;
  input: QaBusSearchMessagesInput;
}) {
  return await postJson<{ messages: QaBusMessage[] }>(
    params.baseUrl,
    "/v1/actions/search",
    params.input,
  );
}

export async function injectQaBusInboundMessage(params: {
  baseUrl: string;
  input: QaBusInboundMessageInput;
}) {
  return await postJson<{ message: QaBusMessage }>(
    params.baseUrl,
    "/v1/inbound/message",
    params.input,
  );
}

export async function getQaBusState(baseUrl: string): Promise<QaBusStateSnapshot> {
  const { response, release } = await fetchWithSsrFGuard({
    url: buildQaBusUrl(baseUrl, "/v1/state").toString(),
    policy: { allowPrivateNetwork: true },
    auditContext: "qa-channel.bus-state",
    timeoutMs: QA_BUS_STATE_TIMEOUT_MS,
  });
  try {
    if (!response.ok) {
      throw new Error(`qa-bus request failed: ${response.status}`);
    }
    return await readProviderJsonResponse<QaBusStateSnapshot>(response, "qa-channel.bus-state");
  } finally {
    await release();
  }
}
