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
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import type { CoreConfig } from "./types.js";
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
  cfg?: CoreConfig;
};
const QA_BUS_JSON_RESPONSE_MAX_BYTES = 16 * 1024 * 1024;
const QA_BUS_REQUEST_TIMEOUT_MS = 10_000;
const QA_BUS_MESSAGE_REQUEST_TIMEOUT_MS = 30_000;
const QA_BUS_STATE_TIMEOUT_MS = 10_000;

type QaBusPostOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  beforeRequest?: () => void;
  cfg?: CoreConfig;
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
): Promise<T> {
  const bytes = await readByteStreamWithLimit(response, {
    maxBytes: QA_BUS_JSON_RESPONSE_MAX_BYTES,
    onOverflow: ({ maxBytes }) => new Error(`${label}: JSON response exceeds ${maxBytes} bytes`),
  });
  const text = bytes.toString("utf8");
  if (!text) {
    return {} as T;
  }
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new Error(`${label}: malformed JSON response`, { cause });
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
    const timeoutMs = resolvePositiveTimerTimeoutMs(
      options.timeoutMs,
      resolveTimeoutMs("plugin.qa-channel.bus-request", QA_BUS_REQUEST_TIMEOUT_MS, options.cfg),
    );
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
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
          void readQaBusNodeJsonResponse<T | { error?: string }>(response, label).then(
            (parsed) => {
              if ((response.statusCode ?? 500) < 200 || (response.statusCode ?? 500) >= 300) {
                const error =
                  typeof parsed === "object" && parsed && "error" in parsed
                    ? parsed.error
                    : undefined;
                reject(new Error(error || `qa-bus request failed: ${response.statusCode ?? 500}`));
                return;
              }
              resolve(parsed as T);
            },
            (error: unknown) => {
              reject(toErrorObject(error, "Non-Error rejection"));
            },
          );
          response.on("error", reject);
        },
      );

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
  cfg?: CoreConfig;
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
      cfg: params.cfg,
      timeoutMs:
        params.timeoutMs +
        resolveTimeoutMs("plugin.qa-channel.bus-poll-grace", QA_BUS_REQUEST_TIMEOUT_MS, params.cfg),
    },
  );
}

export async function sendQaBusMessage(
  params: QaBusAccountRequest<QaBusOutboundMessageInput> & QaMessageSendHandoff,
) {
  const { cfg, signal, onPlatformSendDispatch, assertDirectAdapterHandoff, ...body } = params;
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
    timeoutMs: resolveTimeoutMs(
      "plugin.qa-channel.bus-message",
      QA_BUS_MESSAGE_REQUEST_TIMEOUT_MS,
      cfg,
    ),
    cfg,
  });
}

export async function createQaBusThread({
  cfg,
  ...params
}: QaBusAccountRequest<QaBusCreateThreadInput>) {
  return await postJson<{ thread: QaBusThread }>(
    params.baseUrl,
    "/v1/actions/thread-create",
    params,
    { cfg },
  );
}

export async function reactToQaBusMessage({
  cfg,
  ...params
}: QaBusAccountRequest<QaBusReactToMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/react", params, {
    cfg,
  });
}

export async function editQaBusMessage({
  cfg,
  ...params
}: QaBusAccountRequest<QaBusEditMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/edit", params, {
    cfg,
  });
}

export async function deleteQaBusMessage({
  cfg,
  ...params
}: QaBusAccountRequest<QaBusDeleteMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/delete", params, {
    cfg,
  });
}

export async function readQaBusMessage({
  cfg,
  ...params
}: QaBusAccountRequest<QaBusReadMessageInput>) {
  return await postJson<{ message: QaBusMessage }>(params.baseUrl, "/v1/actions/read", params, {
    cfg,
  });
}

export async function searchQaBusMessages(params: {
  baseUrl: string;
  input: QaBusSearchMessagesInput;
  cfg?: CoreConfig;
}) {
  return await postJson<{ messages: QaBusMessage[] }>(
    params.baseUrl,
    "/v1/actions/search",
    params.input,
    { cfg: params.cfg },
  );
}

export async function injectQaBusInboundMessage(params: {
  baseUrl: string;
  input: QaBusInboundMessageInput;
  cfg?: CoreConfig;
}) {
  return await postJson<{ message: QaBusMessage }>(
    params.baseUrl,
    "/v1/inbound/message",
    params.input,
    { cfg: params.cfg },
  );
}

export async function getQaBusState(
  baseUrl: string,
  cfg?: CoreConfig,
): Promise<QaBusStateSnapshot> {
  const { response, release } = await fetchWithSsrFGuard({
    url: buildQaBusUrl(baseUrl, "/v1/state").toString(),
    policy: { allowPrivateNetwork: true },
    auditContext: "qa-channel.bus-state",
    timeoutMs: resolveTimeoutMs("plugin.qa-channel.bus-state", QA_BUS_STATE_TIMEOUT_MS, cfg),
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
