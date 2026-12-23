import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { sendLengthFramedJson as writeJson } from "openclaw/plugin-sdk/http-response-runtime";
import type {
  QaBusPollInput,
  QaBusSearchMessagesInput,
} from "openclaw/plugin-sdk/qa-channel-protocol";
import {
  isRequestBodyLimitError,
  readRequestBodyWithLimit,
  requestBodyErrorToText,
} from "openclaw/plugin-sdk/webhook-ingress";
import { sendHttpRequestRejection } from "openclaw/plugin-sdk/webhook-request-guards";
import { z } from "zod";
import type { QaBusState } from "./bus-state.js";
import { beginServerPost } from "./storage-original-http.js";
import {
  createStorageReplyHold,
  type StorageReplyHold,
  type StorageReplyPlan,
} from "./storage-reply-hold.js";

const QA_HTTP_JSON_MAX_BODY_BYTES = 1024 * 1024;
const QA_HTTP_MEDIA_JSON_MAX_BODY_BYTES = 16 * 1024 * 1024;
const QA_HTTP_JSON_BODY_TIMEOUT_MS = 5_000;
const QA_BUS_POLL_TIMEOUT_MAX_MS = 30_000;
const QA_BUS_POLL_LIMIT_MAX = 500;
const QA_BUS_SEARCH_LIMIT_MAX = 100;
const QA_MALFORMED_JSON_BODY_MESSAGE = "Malformed JSON body";

const qaBusConversationSchema = z
  .object({
    id: z.string(),
    kind: z.preprocess(
      (kind) => (kind === "dm" ? "direct" : kind),
      z.enum(["direct", "channel", "group"]),
    ),
    title: z.string().optional(),
  })
  .passthrough();
const qaBusAttachmentSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["image", "video", "audio", "file"]),
    mimeType: z.string(),
    mediaFactCarrier: z.enum(["path", "media-store-url"]).optional(),
    fileName: z.string().optional(),
    inline: z.boolean().optional(),
    url: z.string().optional(),
    contentBase64: z.string().optional(),
    width: z.number().optional(),
    height: z.number().optional(),
    durationMs: z.number().optional(),
    altText: z.string().optional(),
    transcript: z.string().optional(),
  })
  .passthrough();
const qaBusToolCallSchema = z
  .object({
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();
const qaBusMessageOptionalFields = {
  accountId: z.string().optional(),
  senderName: z.string().optional(),
  timestamp: z.number().optional(),
  threadId: z.string().optional(),
  replyToId: z.string().optional(),
  attachments: z.array(qaBusAttachmentSchema).optional(),
  toolCalls: z.array(qaBusToolCallSchema).optional(),
};

function qaBusRequest<T>(schema: z.ZodType<T>, handle: (state: QaBusState, input: T) => unknown) {
  return (state: QaBusState, body: unknown) => handle(state, schema.parse(body));
}

const outboundSchema = z
  .object({
    ...qaBusMessageOptionalFields,
    to: z.string(),
    senderId: z.string().optional(),
    text: z.string(),
    isError: z.boolean().optional(),
  })
  .passthrough();

const qaBusRequests: Partial<Record<string, (state: QaBusState, body: unknown) => unknown>> = {
  "/v1/inbound/message": qaBusRequest(
    z
      .object({
        ...qaBusMessageOptionalFields,
        conversation: qaBusConversationSchema,
        senderId: z.string(),
        text: z.string(),
        threadTitle: z.string().optional(),
        nativeCommand: z.object({ name: z.string() }).passthrough().optional(),
      })
      .passthrough(),
    (state, input) => ({ message: state.addInboundMessage(input) }),
  ),
  "/v1/actions/thread-create": qaBusRequest(
    z
      .object({
        accountId: z.string().optional(),
        conversationId: z.string(),
        title: z.string(),
        createdBy: z.string().optional(),
        timestamp: z.number().optional(),
      })
      .passthrough(),
    (state, input) => ({ thread: state.createThread(input) }),
  ),
  "/v1/actions/react": qaBusRequest(
    z
      .object({
        accountId: z.string().optional(),
        messageId: z.string(),
        emoji: z.string(),
        senderId: z.string().optional(),
        timestamp: z.number().optional(),
      })
      .passthrough(),
    (state, input) => ({ message: state.reactToMessage(input) }),
  ),
  "/v1/actions/edit": qaBusRequest(
    z
      .object({
        accountId: z.string().optional(),
        messageId: z.string(),
        text: z.string(),
        timestamp: z.number().optional(),
      })
      .passthrough(),
    (state, input) => ({ message: state.editMessage(input) }),
  ),
  "/v1/actions/delete": qaBusRequest(
    z
      .object({
        accountId: z.string().optional(),
        messageId: z.string(),
        timestamp: z.number().optional(),
      })
      .passthrough(),
    (state, input) => ({ message: state.deleteMessage(input) }),
  ),
  "/v1/actions/read": qaBusRequest(
    z
      .object({
        accountId: z.string().optional(),
        messageId: z.string(),
      })
      .passthrough(),
    (state, input) => ({ message: state.readMessage(input) }),
  ),
};

const qaBusWaitSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("event-kind"),
    eventKind: z.enum([
      "inbound-message",
      "outbound-message",
      "thread-created",
      "message-edited",
      "message-deleted",
      "reaction-added",
    ]),
    timeoutMs: z.number().optional(),
  }),
  z.object({
    kind: z.literal("message-text"),
    textIncludes: z.string(),
    direction: z.enum(["inbound", "outbound"]).optional(),
    timeoutMs: z.number().optional(),
  }),
  z.object({
    kind: z.literal("thread-id"),
    threadId: z.string(),
    timeoutMs: z.number().optional(),
  }),
]);

class QaMalformedJsonBodyError extends Error {
  constructor() {
    super(QA_MALFORMED_JSON_BODY_MESSAGE);
    this.name = "QaMalformedJsonBodyError";
  }
}

export function isQaMalformedJsonBodyError(error: unknown): error is Error {
  return error instanceof QaMalformedJsonBodyError;
}

export async function readQaJsonBody(
  req: IncomingMessage,
  options?: { maxBytes?: number },
): Promise<unknown> {
  const text = (
    await readRequestBodyWithLimit(req, {
      maxBytes: options?.maxBytes ?? QA_HTTP_JSON_MAX_BODY_BYTES,
      timeoutMs: QA_HTTP_JSON_BODY_TIMEOUT_MS,
      destroyOnLimit: false,
    })
  ).trim();
  if (!text) {
    return {};
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new QaMalformedJsonBodyError();
  }
}

export { writeJson };

export function writeError(res: ServerResponse, statusCode: number, error: unknown) {
  writeJson(res, statusCode, {
    error: formatErrorMessage(error),
  });
}

export function dispatchQaHttpRequest(res: ServerResponse, task: () => Promise<void>): void {
  void task().catch((error: unknown) => {
    if (res.headersSent) {
      res.destroy(error instanceof Error ? error : new Error(formatErrorMessage(error)));
      return;
    }
    writeError(res, 500, error);
  });
}

export async function writeQaRequestBodyLimitError(
  req: IncomingMessage,
  res: ServerResponse,
  error: unknown,
): Promise<boolean> {
  if (!isRequestBodyLimitError(error)) {
    return false;
  }
  await sendHttpRequestRejection(
    req,
    res,
    error.statusCode,
    JSON.stringify({ error: requestBodyErrorToText(error.code) }),
    "application/json; charset=utf-8",
  );
  return true;
}

function readOptionalIntegerField(
  input: Record<string, unknown>,
  field: string,
  opts: {
    label: string;
    max?: number;
    min: number;
  },
): number | undefined {
  const value = input[field];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || value < opts.min) {
    throw new Error(`${opts.label} must be an integer at least ${opts.min}.`);
  }
  if (opts.max !== undefined && value > opts.max) {
    return opts.max;
  }
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${opts.label} must be an integer at least ${opts.min}.`);
  }
  return value;
}

function normalizeQaBusPollInput(input: Record<string, unknown>): QaBusPollInput {
  const cursor = readOptionalIntegerField(input, "cursor", {
    label: "poll cursor",
    min: 0,
  });
  for (const [field, label] of [
    ["adoptedEventCursors", "adopted"],
    ["completedEventCursors", "completed"],
  ] as const) {
    const eventCursors = input[field];
    if (
      eventCursors !== undefined &&
      (!Array.isArray(eventCursors) ||
        eventCursors.some(
          (value) => !Number.isSafeInteger(value) || value < 1 || value > (cursor ?? 0),
        ))
    ) {
      throw new Error(
        `${label} event cursors must be positive integers within the requested poll cursor.`,
      );
    }
  }
  const limit = readOptionalIntegerField(input, "limit", {
    label: "poll limit",
    max: QA_BUS_POLL_LIMIT_MAX,
    min: 1,
  });
  const timeoutMs = readOptionalIntegerField(input, "timeoutMs", {
    label: "poll timeoutMs",
    max: QA_BUS_POLL_TIMEOUT_MAX_MS,
    min: 0,
  });
  return {
    ...input,
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  } as QaBusPollInput;
}

function normalizeQaBusSearchInput(input: Record<string, unknown>): QaBusSearchMessagesInput {
  const limit = readOptionalIntegerField(input, "limit", {
    label: "search limit",
    max: QA_BUS_SEARCH_LIMIT_MAX,
    min: 1,
  });
  return {
    ...input,
    ...(limit !== undefined ? { limit } : {}),
  } as QaBusSearchMessagesInput;
}

export async function closeQaHttpServer(server: Server, state?: QaBusState): Promise<void> {
  let forceCloseTimer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      state?.reset(true);
      server.closeIdleConnections?.();
      forceCloseTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 250);
    });
  } finally {
    if (forceCloseTimer) {
      clearTimeout(forceCloseTimer);
    }
  }
}

export async function handleQaBusRequest(params: {
  req: IncomingMessage;
  res: ServerResponse;
  state: QaBusState;
  storageReply?: StorageReplyHold;
}): Promise<boolean> {
  const method = params.req.method ?? "GET";
  const url = new URL(params.req.url ?? "/", "http://127.0.0.1");

  if (method === "GET" && url.pathname === "/health") {
    writeJson(params.res, 200, { ok: true });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/state") {
    writeJson(params.res, 200, params.state.getSnapshot());
    return true;
  }

  if (!url.pathname.startsWith("/v1/")) {
    return false;
  }

  if (method !== "POST") {
    writeError(params.res, 405, "method not allowed");
    return true;
  }

  try {
    const body = (await readQaJsonBody(
      params.req,
      url.pathname === "/v1/inbound/message" || url.pathname === "/v1/outbound/message"
        ? { maxBytes: QA_HTTP_MEDIA_JSON_MAX_BODY_BYTES }
        : undefined,
    )) as Record<string, unknown>;
    const request = qaBusRequests[url.pathname];
    if (request) {
      writeJson(params.res, 200, request(params.state, body));
      return true;
    }
    switch (url.pathname) {
      case "/v1/outbound/message": {
        const input = outboundSchema.parse(body);
        const hold = params.storageReply?.matches(input) ? params.storageReply : undefined;
        const http = beginServerPost(params.req, params.res, hold?.onOriginalPost);
        let cursor: number | undefined;
        const message = params.state.addOutboundMessage(
          input,
          hold
            ? (value) => {
                cursor = value;
              }
            : undefined,
        );
        if (hold) {
          if (cursor === undefined) {
            throw new Error("Missing receiver publication cursor");
          }
          const decision = await hold.hold(message.id, cursor, params.res);
          if (decision.kind !== "released") {
            http?.invalidate();
            if (!params.res.destroyed) {
              writeError(params.res, 503, `Storage reply unqualified: ${decision.reason}`);
            }
            return true;
          }
          if (http) {
            http.write(message, hold, cursor);
            return true;
          }
        }
        writeJson(params.res, 200, { message });
        return true;
      }
      case "/v1/reset":
        params.storageReply?.stop("reset");
        params.state.reset();
        writeJson(params.res, 200, { ok: true });
        return true;
      case "/v1/actions/search":
        writeJson(params.res, 200, {
          messages: params.state.searchMessages(normalizeQaBusSearchInput(body)),
        });
        return true;
      case "/v1/poll": {
        const input = normalizeQaBusPollInput(body);
        params.state.recordPollReceipts(input);
        const timeoutMs = input.timeoutMs ?? 0;
        const initial = params.state.poll(input);
        if (initial.events.length > 0 || timeoutMs === 0) {
          writeJson(params.res, 200, initial);
          return true;
        }
        try {
          await params.state.waitForCursorAdvance(
            initial.cursor,
            timeoutMs,
            () => params.state.poll(input).events.length > 0,
          );
        } catch {}
        writeJson(params.res, 200, params.state.poll(input));
        return true;
      }
      case "/v1/wait":
        writeJson(params.res, 200, {
          match: await params.state.waitFor(qaBusWaitSchema.parse(body)),
        });
        return true;
      default:
        writeError(params.res, 404, "not found");
        return true;
    }
  } catch (error) {
    if (await writeQaRequestBodyLimitError(params.req, params.res, error)) {
      return true;
    }
    writeError(params.res, 400, error);
    return true;
  }
}

export async function startQaBusServer(params: {
  state: QaBusState;
  port?: number;
  storageReply?: StorageReplyPlan;
}) {
  const { state } = params;
  const storageReply = params.storageReply
    ? createStorageReplyHold(params.storageReply)
    : undefined;
  const server = createServer((req, res) => {
    dispatchQaHttpRequest(res, async () => {
      const handled = await handleQaBusRequest({ req, res, state, storageReply });
      if (!handled) {
        writeError(res, 404, "not found");
      }
    });
  });
  await once(server.listen(params.port ?? 0, "127.0.0.1"), "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("qa-bus failed to bind");
  }
  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    ...(storageReply ? { storageReply: storageReply.controller } : {}),
    async stop() {
      storageReply?.stop("teardown");
      await closeQaHttpServer(server, params.state);
    },
  };
}
