import { createHash } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import pLimit from "p-limit";
import { Type } from "typebox";
import { ArrayOptions, ObjectOptions } from "typebox/type";
import {
  ChatHistoryParamsSchema,
  ChatPendingInputsPageSchema,
  type ChatHistoryDeltaResult,
  type ChatPendingInputsPage,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { ChatHistoryResponsePage } from "../../config/sessions/session-history-types.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isToolResultEnvelope } from "../../gateway/chat-display-projection.canvas.js";
import {
  DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  isChatHistoryToolActivityBlock,
  markChatHistoryDisplayTruncated,
} from "../../gateway/chat-display-projection.helpers.js";
import { sanitizeChatHistoryContentBlock } from "../../gateway/chat-display-projection.sanitize.js";
import { decodeChatHistoryPageCursor } from "../../gateway/chat-history-page-cursor.js";
import {
  readChatHistoryMessageId,
  readChatHistoryMessageSeq,
} from "../../gateway/session-history-tail.js";
import { boundedJsonUtf8Bytes, jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { getCommandLaneSnapshot } from "../../process/command-queue.js";
import { CommandLane } from "../../process/lanes.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isAssistantTextContentBlockType } from "../../shared/chat-message-content.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { optionalStringEnum, requesterProfileSchema } from "../schema/typebox.js";
import { isThinkingLikeBlock } from "../thinking-block.js";
import {
  describeSessionLinkRule,
  describeSessionsHistoryTool,
  SESSION_LINK_RULE_DESCRIPTION,
  SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
import {
  isToolResultValueDelivery,
  resolveToolResultBudget,
  toolResultFitsReader,
} from "../tool-result-limits.js";
import { stripToolMessages } from "./chat-history-text.js";
import type { AnyAgentTool } from "./common.js";
import {
  jsonResult,
  readNonNegativeIntegerParam,
  readPositiveIntegerParam,
  readToolStringParam,
  ToolInputError,
} from "./common.js";
import { wrapGatewayPersonalToolExecution } from "./gateway-caller-context.js";
import {
  callAgentToolGatewayRequest,
  type AgentToolGatewayRequestCaller,
} from "./in-process-gateway.js";
import {
  resolveSessionToolTargetAgentId,
  runWithScopedSessionAccess,
} from "./scoped-session-access.js";
import {
  createSessionVisibilityRowChecker,
  formatSessionToolAccessDenial,
  isSessionToolMainAlias,
  resolveSessionReference,
  resolveSessionToolAccess,
  resolveSessionReadToolContext,
  resolveVisibleSessionReference,
  shouldResolveSessionIdInput,
} from "./sessions-helpers.js";
import { projectActivityHistory } from "./sessions-history-activity-view.js";
import { SESSIONS_HISTORY_MAX_BYTES } from "./sessions-history-limits.js";

const MAX_SCAN_PAGES = 8;
const MAX_SCAN_SOURCE_LIMIT = 256;
const SCAN_STOP_REASONS = ["end", "target", "budget", "noCursor", "reset"] as const;
type ScanStopReason = (typeof SCAN_STOP_REASONS)[number];

const PART_CURSOR = /^[a-f0-9]{64}\.[1-9][0-9]{0,8}$/;
const SessionsHistoryToolSchema = Type.Object({
  user: requesterProfileSchema({ defaultToTurnOwner: true }),
  sessionKey: ChatHistoryParamsSchema.properties.sessionKey,
  limit: ChatHistoryParamsSchema.properties.limit,
  maxChars: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 64_000,
      description:
        "Visible text: 1..64000 chars/field (default 4000); tool/reasoning limits unchanged.",
    }),
  ),
  offset: Type.With(ChatHistoryParamsSchema.properties.offset, {
    description: "Tail-page offset; ignored with messageId.",
  }),
  cursor: ChatHistoryParamsSchema.properties.cursor,
  pendingBefore: ChatHistoryParamsSchema.properties.pendingBefore,
  messageId: Type.With(ChatHistoryParamsSchema.properties.messageId, {
    description: "Anchor message ID.",
  }),
  sessionId: Type.With(ChatHistoryParamsSchema.properties.sessionId, {
    description: "Transcript owning messageId; requires it.",
  }),
  includeTools: Type.Optional(Type.Boolean()),
  conversationOnly: Type.Optional(Type.Boolean()),
  partCursor: Type.Optional(
    Type.String({
      pattern: PART_CURSOR.source,
      description:
        "Repeat the same single-message conversation read with messages[0].__openclaw.part.nextCursor.",
    }),
  ),
  view: optionalStringEnum(["exec", "files"] as const),
  matchLimit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: MAX_SCAN_SOURCE_LIMIT,
      description:
        "Activity views: seek older from tail or olderCursor until at least this many matches. Whole pages may overshoot. Source page size: limit (default 32, capped at 64). Up to 8 Gateway reads, 256 summed limits.",
    }),
  ),
  failuresOnly: Type.Optional(
    Type.Boolean({ description: "Only known command failures (view=exec)." }),
  ),
});

const PublicHistorySchema = Type.Omit(SessionsHistoryToolSchema, ["partCursor"]);

const SessionsHistoryOutputSchema = Type.Union([
  Type.Object(
    {
      sessionKey: Type.String(),
      view: SessionsHistoryToolSchema.properties.view,
      messages: Type.Array(Type.Unknown()),
      truncated: Type.Boolean(),
      droppedMessages: Type.Boolean(),
      contentTruncated: Type.Boolean(),
      contentRedacted: Type.Boolean(),
      bytes: Type.Number(),
      scan: Type.Optional(
        Type.Object(
          {
            stopReason: Type.Union(SCAN_STOP_REASONS.map((reason) => Type.Literal(reason))),
            pages: Type.Integer(),
            requested: Type.Integer({
              description: "Sum of requested Gateway page limits, including retries.",
            }),
            resultAnchors: Type.Optional(
              Type.Array(
                Type.String({
                  description:
                    "Reread around this result to identify its missing call; not a matched command or path.",
                }),
              ),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      sessionLinkRule: Type.Optional(Type.String({ description: SESSION_LINK_RULE_DESCRIPTION })),
      offset: Type.Optional(Type.Number()),
      nextOffset: Type.Optional(Type.Number()),
      olderCursor: Type.Optional(Type.String()),
      newerCursor: Type.Optional(Type.String()),
      hasMore: Type.Optional(Type.Boolean()),
      totalMessages: Type.Optional(Type.Number()),
      windowReset: Type.Optional(Type.Boolean()),
      pendingInputs: Type.Optional(
        Type.Object(
          {
            ...Type.Omit(ChatPendingInputsPageSchema, ["hasQueuedInput", "waitingFor"]).properties,
            items: Type.Array(
              Type.Omit(
                ChatPendingInputsPageSchema.properties.items.items,
                ["steerNow", "steerOutcome", "stuck"],
                ObjectOptions(ChatPendingInputsPageSchema.properties.items.items),
              ),
              ArrayOptions(ChatPendingInputsPageSchema.properties.items),
            ),
          },
          { additionalProperties: false },
        ),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      status: Type.Union([Type.Literal("error"), Type.Literal("forbidden")]),
      error: Type.String(),
    },
    { additionalProperties: false },
  ),
]);

const SESSIONS_HISTORY_TEXT_MAX_CHARS = 4000;
const SESSIONS_HISTORY_PART_MIN_CHARS = 4000;
const SESSIONS_HISTORY_PENDING_MAX_BYTES = 4096;
type HistoryPage = Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs" | "activity"> &
  Pick<
    ChatHistoryResponsePage,
    "nextOffset" | "hasMore" | "totalMessages" | "olderCursor" | "newerCursor"
  > & { offset?: number; windowReset?: boolean };

function sanitizeHistoryMessage(
  message: unknown,
  { maxChars = SESSIONS_HISTORY_TEXT_MAX_CHARS, conversationOnly = false } = {},
): {
  message: unknown;
  truncated: boolean;
} {
  if (!message || typeof message !== "object") {
    return { message, truncated: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  const meta = asOptionalRecord(entry["__openclaw"]);
  const discardedOnly =
    meta?.reason === "display-cap" &&
    (meta.truncatedField === "details" || (conversationOnly && meta.truncatedField === "activity"));
  let truncated = meta?.truncated === true && !discardedOnly;
  if (discardedOnly) {
    const retained = { ...meta };
    delete retained.truncated;
    delete retained.reason;
    delete retained.truncatedField;
    if (Object.keys(retained).length) {
      entry["__openclaw"] = retained;
    } else {
      delete entry["__openclaw"];
    }
  }
  const visibleTextMaxChars = isToolResultEnvelope(entry)
    ? SESSIONS_HISTORY_TEXT_MAX_CHARS
    : maxChars;
  const sanitizeText = (text: string, fieldMaxChars = visibleTextMaxChars, counts = true) => {
    if (text.length <= fieldMaxChars) {
      return text;
    }
    truncated ||= counts;
    return `${truncateUtf16Safe(text, fieldMaxChars)}\n…(truncated)…`;
  };
  for (const field of ["details", "usage", "cost"]) {
    if (field in entry) {
      delete entry[field];
    }
  }

  if (typeof entry.content === "string") {
    entry.content = sanitizeText(entry.content);
  } else if (Array.isArray(entry.content)) {
    const rawBlocks: unknown[] = entry.content;
    const blocks: unknown[] = [];
    for (const block of rawBlocks) {
      if (!block || typeof block !== "object") {
        blocks.push(block);
        continue;
      }
      const record = block as Record<string, unknown>;
      if (
        conversationOnly &&
        (isChatHistoryToolActivityBlock(block) ||
          (isThinkingLikeBlock(record) &&
            !normalizeOptionalString(record.thinking) &&
            !normalizeOptionalString(record.text)))
      ) {
        continue;
      }
      const visibleText = isAssistantTextContentBlockType(record.type);
      const preview = visibleText ? undefined : sanitizeChatHistoryContentBlock(record);
      const content = { ...asOptionalRecord(preview?.block ?? record) };
      const reasoningPreview =
        conversationOnly &&
        entry.role === "assistant" &&
        (isThinkingLikeBlock(record) || record.type === "reasoning");
      if (preview?.truncated && !reasoningPreview) {
        entry["__openclaw"] = markChatHistoryDisplayTruncated(
          entry["__openclaw"],
          isChatHistoryToolActivityBlock(record) ? "activity" : undefined,
        );
        truncated = true;
      }
      const fields =
        content.type === "thinking" ? ["text", "thinking", "partialJson"] : ["text", "partialJson"];
      for (const field of fields) {
        if (typeof content[field] === "string") {
          const fieldMaxChars =
            visibleText && field === "text" ? visibleTextMaxChars : SESSIONS_HISTORY_TEXT_MAX_CHARS;
          content[field] = sanitizeText(content[field], fieldMaxChars, !reasoningPreview);
        }
      }
      blocks.push(content);
    }
    entry.content = blocks;
  }
  if (typeof entry.text === "string") {
    entry.text = sanitizeText(entry.text);
  }
  return { message: entry, truncated };
}

function readConversationPart(
  payload: { messages: unknown[]; bytes: number } & Pick<
    HistoryPage,
    "nextOffset" | "hasMore" | "olderCursor" | "newerCursor"
  >,
  identity: unknown[],
  fits: HistoryPageBudget["fits"],
  cursor?: string,
) {
  const id = readChatHistoryMessageId(payload.messages[0]);
  if (!id) {
    return undefined;
  }
  const messages: Record<string, unknown>[] = [];
  const fields: { field: Record<string, unknown>; key: string; text: string }[] = [];
  function collect(field: Record<string, unknown>, key: string) {
    const text = field[key];
    if (typeof text === "string") {
      fields.push({ field, key, text });
    }
  }
  for (const message of payload.messages) {
    const row = asOptionalRecord(message);
    if (
      !row ||
      (row.role !== "user" && row.role !== "assistant") ||
      readChatHistoryMessageId(row) !== id
    ) {
      return undefined;
    }
    const copy = { ...row };
    messages.push(copy);
    if (Array.isArray(row.content)) {
      copy.content = row.content.map((block) => {
        const record = asOptionalRecord(block);
        if (!record || !isAssistantTextContentBlockType(record.type)) {
          return block;
        }
        const field = { ...record };
        collect(field, "text");
        return field;
      });
    } else {
      collect(copy, "content");
    }
    collect(copy, "text");
    const fallback = asOptionalRecord(row.openclawStreamFallback);
    if (fallback?.source === "segment") {
      const metadata = { ...fallback };
      delete metadata.replacementText;
      copy.openclawStreamFallback = metadata;
    }
  }
  const first = messages[0]!;
  const meta = asOptionalRecord(first["__openclaw"]);
  const final = { ...payload, messages };
  delete final.olderCursor;
  delete final.newerCursor;
  const intermediate = { ...final, truncated: true, contentTruncated: true };
  delete intermediate.nextOffset;
  delete intermediate.hasMore;
  const fitsPart = (result: typeof final) =>
    measureHistoryPayload(result) <= SESSIONS_HISTORY_MAX_BYTES && fits(result);
  const sha256 = createHash("sha256")
    .update(JSON.stringify([...identity, ...payload.messages]))
    .digest("hex");
  const combined = fields.map((field) => field.text).join("");
  for (const { field, key } of fields) {
    field[key] = "";
  }
  const maxOffset = combined.length;
  first["__openclaw"] = { ...meta, part: { offset: maxOffset, sha256 } };
  if (!cursor && !fitsPart(final)) {
    return undefined;
  }
  first["__openclaw"] = {
    ...meta,
    part: { offset: maxOffset, sha256, nextCursor: `${sha256}.${maxOffset}` },
  };
  const overhead = jsonUtf8Bytes({
    ...intermediate,
    bytes: SESSIONS_HISTORY_MAX_BYTES,
  });
  const maxJsonBytesPerUtf16Unit = 6;
  const partLength = Math.min(
    12_000,
    Math.floor((SESSIONS_HISTORY_MAX_BYTES - overhead) / maxJsonBytesPerUtf16Unit),
  );
  // Non-text blocks repeat in every part. Do not start a read whose parts would be mostly
  // repetition; a read already under way continues so its cursor stays valid.
  if (partLength < (cursor ? 2 : SESSIONS_HISTORY_PART_MIN_CHARS)) {
    return undefined;
  }
  // Resume at the cursor offset: part sizes follow the current response metadata,
  // so earlier boundaries cannot be recomputed. The digest proves the row is unchanged.
  const offset = cursor ? Number(cursor.slice(sha256.length + 1)) : 0;
  if (
    offset >= combined.length ||
    (cursor &&
      (!cursor.startsWith(`${sha256}.`) ||
        /^[\ud800-\udbff][\udc00-\udfff]/.test(combined.slice(offset - 1, offset + 1))))
  ) {
    return undefined;
  }
  for (let width = partLength; width >= 1; width = Math.floor(width / 2)) {
    const end = offset + truncateUtf16Safe(combined.slice(offset), width).length;
    if (end === offset) {
      break;
    }
    let position = 0;
    for (const { field, key, text } of fields) {
      field[key] = text.slice(Math.max(0, offset - position), Math.max(0, end - position));
      position += text.length;
    }
    const nextCursor = end < combined.length ? `${sha256}.${end}` : undefined;
    const part = { offset, sha256, ...(nextCursor ? { nextCursor } : {}) };
    first["__openclaw"] = { ...meta, part };
    const result = nextCursor ? intermediate : final;
    if (fitsPart(result)) {
      return result;
    }
  }
  return undefined;
}

function boundPendingInputs(page: ChatPendingInputsPage) {
  const metadata = page.items.map(({ id, state, acceptedAt, endCause }) => ({
    id,
    state,
    acceptedAt,
    ...(state === "cancelled" && endCause ? { endCause } : {}),
  }));
  const messageBudget = Math.floor(
    (SESSIONS_HISTORY_PENDING_MAX_BYTES -
      jsonUtf8Bytes({ ...page, items: metadata }) -
      page.items.length * 12) /
      Math.max(page.items.length, 1),
  );
  let truncated = false;
  const items = page.items.map((item, index) => {
    if (item.state === "cancelled") {
      return { ...metadata[index], message: null };
    }
    const result = sanitizeHistoryMessage(item.message, {
      maxChars: Math.max(1, Math.floor(messageBudget / 8)),
    });
    const record = asOptionalRecord(result.message);
    const media = asOptionalRecord(record?.["__openclaw"])?.media;
    const message = { role: "user", content: record?.content, ...(media ? { media } : {}) };
    const oversized = jsonUtf8Bytes(message) > messageBudget;
    truncated ||= result.truncated || oversized;
    return {
      ...metadata[index],
      message: oversized ? { role: "user", content: "[Input omitted; request limit: 1]" } : message,
    };
  });
  const pendingInputs = {
    items,
    total: page.total,
    ...(page.queuedCount !== undefined ? { queuedCount: page.queuedCount } : {}),
    ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
  };
  return { pendingInputs, truncated };
}

function measureHistoryPayload(payload: { bytes: number }, boundProjection = false): number {
  payload.bytes = 0;
  const otherBytes =
    (boundProjection
      ? boundedJsonUtf8Bytes(payload, SESSIONS_HISTORY_MAX_BYTES).bytes
      : jsonUtf8Bytes(payload)) - 1;
  let bytes = otherBytes + 1;
  while (bytes !== otherBytes + String(bytes).length) {
    bytes = otherBytes + String(bytes).length;
  }
  payload.bytes = bytes;
  return bytes;
}

type HistoryPageBudget = { maxBytes: number; fits: (payload: object) => boolean };

async function resolveHistoryPageBudget(opts?: {
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
}): Promise<HistoryPageBudget> {
  if (isToolResultValueDelivery()) {
    return { maxBytes: SESSIONS_HISTORY_MAX_BYTES, fits: () => true };
  }
  const budget = resolveToolResultBudget(opts?.modelContextWindowTokens);
  const readerMaxBytes = await opts?.getToolResultMaxBytes?.();
  return {
    maxBytes: Math.min(
      SESSIONS_HISTORY_MAX_BYTES,
      budget?.maxChars ?? Infinity,
      readerMaxBytes ?? Infinity,
    ),
    fits: (payload) => toolResultFitsReader(JSON.stringify(payload), budget, readerMaxBytes),
  };
}

function narrowPageLimit(limit: number, share: number) {
  return Math.max(1, Math.min(Math.floor(limit / 2), Math.floor(share)));
}

function historyWindow(messages: unknown[], after: number | undefined, recoverBoundary = false) {
  if (after === undefined) {
    return messages;
  }
  const newer = messages.filter((message) => {
    const stamp = asOptionalRecord(message)?.timestamp;
    return typeof stamp !== "number" || stamp > after;
  });
  return recoverBoundary && !newer.length && asOptionalRecord(messages.at(-1))?.timestamp === after
    ? messages.slice(-1)
    : newer;
}

async function readMatchingActivityPages(options: {
  readPage: (limit: number, cursor?: string) => Promise<HistoryPage>;
  displayKey: string;
  sessionLinkRule?: string;
  after?: number;
  limit?: number;
  cursor?: string;
  matchLimit: number;
  pageBudget: HistoryPageBudget;
  projection: Parameters<typeof projectActivityHistory>[1];
}) {
  const { projection, after } = options;
  let cursor = options.cursor;
  const seen = new Set(cursor ? [cursor] : []);
  let pagesRead = 0;
  let requestedSourceLimit = 0;
  const sourceLimit = Math.min(options.limit ?? 32, 64);
  let limit = sourceLimit;
  let activitySources: unknown[] = [];
  let receipts: NonNullable<HistoryPage["activity"]> = [];
  const payload = (
    rows: unknown[],
    hasMore: boolean,
    olderCursor?: string,
    incomplete = false,
    unresolved?: Set<string>,
  ) => {
    const scan: {
      stopReason: ScanStopReason;
      pages: number;
      requested: number;
      resultAnchors?: string[];
    } = {
      stopReason: "noCursor",
      pages: MAX_SCAN_PAGES,
      requested: MAX_SCAN_SOURCE_LIMIT,
      ...(unresolved?.size ? { resultAnchors: [...unresolved] } : {}),
    };
    return {
      sessionKey: options.displayKey,
      view: projection.view,
      messages: rows,
      hasMore,
      ...(olderCursor ? { olderCursor } : {}),
      ...(options.sessionLinkRule ? { sessionLinkRule: options.sessionLinkRule } : {}),
      truncated: incomplete,
      contentTruncated: incomplete,
      droppedMessages: false,
      contentRedacted: false,
      bytes: 0,
      scan,
    };
  };
  type ScanPage = ReturnType<typeof payload> & { windowReset?: boolean };
  const finish = (page: ScanPage, reason: ScanStopReason) => {
    page.scan.stopReason = reason;
    page.scan.pages = pagesRead;
    page.scan.requested = requestedSourceLimit;
    return measureHistoryPayload(page, true) <= SESSIONS_HISTORY_MAX_BYTES
      ? jsonResult(page)
      : jsonResult({
          status: "error",
          error: "Session history metadata exceeds the 80 KiB result limit.",
        });
  };
  let accepted: ScanPage | undefined;
  for (;;) {
    if (pagesRead >= MAX_SCAN_PAGES || requestedSourceLimit >= MAX_SCAN_SOURCE_LIMIT) {
      return finish(accepted ?? payload([], true, cursor), "budget");
    }
    limit = Math.min(limit, MAX_SCAN_SOURCE_LIMIT - requestedSourceLimit);
    pagesRead++;
    requestedSourceLimit += limit;
    const page = await options.readPage(limit, cursor);
    if (page.windowReset) {
      return finish({ ...payload([], false), windowReset: true }, "reset");
    }
    const oldest = asOptionalRecord(page.messages[0])?.timestamp;
    const atCheckpoint = after !== undefined && typeof oldest === "number" && oldest <= after;
    const next = atCheckpoint ? undefined : page.olderCursor;
    const noProgress = Boolean(
      next && (seen.has(next) || decodeChatHistoryPageCursor(next)?.direction !== "older"),
    );
    if (noProgress && accepted) {
      delete accepted.olderCursor;
      return finish(accepted, "noCursor");
    }
    const combined = historyWindow(page.messages, after).concat(activitySources);
    const activity = (page.activity ?? []).concat(receipts);
    const unresolved = new Set<string>();
    const retainedSources: unknown[] = [];
    const { rows, incomplete } = projectActivityHistory(combined, {
      ...projection,
      activity,
      unresolvedFailures: unresolved,
      retainedSources,
    });
    const hasMore = !atCheckpoint && Boolean(next || page.hasMore);
    const candidate = payload(
      rows.map((row) => row.message),
      hasMore,
      noProgress ? undefined : next,
      incomplete || rows.some((row) => row.truncated),
      unresolved,
    );
    const bytes = measureHistoryPayload(candidate, true);
    if (bytes > SESSIONS_HISTORY_MAX_BYTES || !options.pageBudget.fits(candidate)) {
      if (accepted) {
        return finish(accepted, "budget");
      }
      if (limit > 1) {
        limit =
          bytes > SESSIONS_HISTORY_MAX_BYTES
            ? 1
            : narrowPageLimit(limit, (page.messages.length * options.pageBudget.maxBytes) / bytes);
        continue;
      }
      if (bytes <= SESSIONS_HISTORY_MAX_BYTES) {
        return finish(candidate, "budget");
      }
      candidate.messages = [...new Set(rows.map((row) => row.source))].map((source) => ({
        messageId: readChatHistoryMessageId(source),
        timestamp: typeof source.timestamp === "number" ? source.timestamp : undefined,
      }));
      candidate.truncated = candidate.contentTruncated = candidate.droppedMessages = true;
      return finish(candidate, "budget");
    }
    if (!hasMore) {
      return finish(candidate, "end");
    }
    if (!next || noProgress) {
      return finish(candidate, "noCursor");
    }
    const matches = rows.reduce(
      (n, { message }) =>
        n + Number(message.command !== undefined || message.operation !== undefined),
      0,
    );
    if (matches >= options.matchLimit) {
      return finish(candidate, "target");
    }
    seen.add(next);
    cursor = next;
    limit = sourceLimit;
    accepted = candidate;
    activitySources = retainedSources;
    receipts = activity;
  }
}

export function createSessionsHistoryTool(opts?: {
  adaptiveRead?: boolean;
  historyAfter?: (key: string, result: object) => number | undefined;
  recoveryExhausted?: (key: string, offset: number) => void;
  recoverBoundary?: (key: string, offset: number) => boolean;
  agentSessionKey?: string;
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
  requesterAgentIdOverride?: string;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: AgentToolGatewayRequestCaller;
  sessionLinkBase?: string;
  modelContextWindowTokens?: number;
  getToolResultMaxBytes?: () => number | Promise<number>;
}): AnyAgentTool {
  const reads = opts?.adaptiveRead ? pLimit(2) : undefined;
  return {
    label: "Session History",
    name: "sessions_history",
    displaySummary: SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
    description: describeSessionsHistoryTool({ sessionLinkBase: opts?.sessionLinkBase }),
    parameters: opts?.historyAfter ? SessionsHistoryToolSchema : PublicHistorySchema,
    outputSchema: SessionsHistoryOutputSchema,
    execute: wrapGatewayPersonalToolExecution(async (_toolCallId, args) => {
      const params = args as Record<string, unknown>;
      const gatewayCall = opts?.callGateway ?? callAgentToolGatewayRequest;
      const sessionKeyParam = readToolStringParam(params, "sessionKey", {
        required: true,
      });
      const limit = readPositiveIntegerParam(params, "limit");
      const maxChars = readPositiveIntegerParam(params, "maxChars");
      if (maxChars !== undefined && maxChars > 64_000) {
        throw new ToolInputError("maxChars must not exceed 64000");
      }
      const offset = readNonNegativeIntegerParam(params, "offset");
      const pendingBefore = readPositiveIntegerParam(params, "pendingBefore");
      const messageId = readToolStringParam(params, "messageId");
      const sessionId = readToolStringParam(params, "sessionId");
      const cursor = readToolStringParam(params, "cursor");
      const pageCursor = decodeChatHistoryPageCursor(cursor);
      if (cursor && (!pageCursor || messageId || offset !== undefined)) {
        throw new ToolInputError("Use a returned history page cursor without messageId or offset");
      }
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      const paginationOffset =
        messageId || cursor ? undefined : (offset ?? (opts?.sessionReadAgentOnly ? 0 : undefined));
      const conversationOnly = params.conversationOnly === true;
      const partCursor = params.partCursor;
      const canPageText =
        opts?.historyAfter &&
        conversationOnly &&
        limit === 1 &&
        maxChars === 64_000 &&
        offset !== undefined &&
        !messageId &&
        !cursor &&
        pendingBefore === undefined;
      if (
        partCursor !== undefined &&
        (!canPageText || typeof partCursor !== "string" || !PART_CURSOR.test(partCursor))
      ) {
        throw new ToolInputError(
          "partCursor requires the same conversationOnly offset, limit 1 and maxChars 64000",
        );
      }
      const view = params.view;
      if (view !== undefined && view !== "exec" && view !== "files") {
        throw new ToolInputError('view must be "exec" or "files" when specified');
      }
      if (view && conversationOnly) {
        throw new ToolInputError("Use either an activity view or conversationOnly");
      }
      if (params.failuresOnly !== undefined && view !== "exec") {
        throw new ToolInputError('failuresOnly requires view: "exec"');
      }
      const matchLimit = readPositiveIntegerParam(params, "matchLimit", {
        max: MAX_SCAN_SOURCE_LIMIT,
        message: "matchLimit must be an integer from 1 to 256",
      });
      if (
        matchLimit !== undefined &&
        (!view ||
          messageId ||
          offset !== undefined ||
          pendingBefore !== undefined ||
          pageCursor?.direction === "newer")
      ) {
        throw new ToolInputError(
          "matchLimit requires view=exec or files and a tail or older cursor, without messageId, offset, or pendingBefore",
        );
      }
      const includeTools = !conversationOnly && Boolean(params.includeTools);
      const {
        cfg,
        mainKey,
        alias,
        effectiveRequesterKey,
        mainSessionKey,
        restrictToSpawned,
        sessionVisibility: visibility,
        a2aPolicy,
        creatorReads,
      } = await resolveSessionReadToolContext(opts, gatewayCall);
      const requesterAgentId = resolveSessionAgentIds({
        config: cfg,
        sessionKey: effectiveRequesterKey,
        agentId: opts?.requesterAgentIdOverride,
      }).sessionAgentId;
      const normalizedInputKey = sessionKeyParam.trim();
      const isCurrentSession = normalizedInputKey === "current";
      const isSessionIdInput =
        shouldResolveSessionIdInput(sessionKeyParam) &&
        !isSessionToolMainAlias(normalizedInputKey, { mainKey, alias });
      const inputStoreOwner = isSessionIdInput
        ? { kind: "none" as const }
        : resolvePersistedSessionStoreOwnerForKey(cfg, sessionKeyParam);
      const resolvedSession = await resolveSessionReference({
        action: "history",
        sessionKey: sessionKeyParam,
        ...(isCurrentSession
          ? { agentId: requesterAgentId }
          : inputStoreOwner.kind === "configured"
            ? { agentId: inputStoreOwner.agentId }
            : opts?.sessionReadAgentOnly && isSessionIdInput
              ? { agentId: requesterAgentId }
              : {}),
        keyAgentId: requesterAgentId,
        alias,
        mainKey,
        requesterInternalKey: effectiveRequesterKey,
        restrictToSpawned,
        callGateway: gatewayCall,
      });
      if (!resolvedSession.ok) {
        return jsonResult({ status: resolvedSession.status, error: resolvedSession.error });
      }
      const resolutionAccess = createSessionVisibilityRowChecker({
        action: "history",
        defaultAgentId:
          resolvedSession.agentId ??
          resolveSessionAgentId({ config: cfg, sessionKey: resolvedSession.key }),
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        mainSessionKey,
        visibility,
        a2aPolicy,
      }).check({ key: resolvedSession.key });
      const visibleSession = await resolveVisibleSessionReference({
        action: "history",
        resolvedSession,
        requesterSessionKey: effectiveRequesterKey,
        requesterAgentId,
        restrictToSpawned,
        visibilitySessionKey: sessionKeyParam,
        concealResolutionError: resolutionAccess.allowed ? undefined : resolutionAccess.error,
        callGateway: gatewayCall,
      });
      if (!visibleSession.ok) {
        return jsonResult({
          status: visibleSession.status,
          error: visibleSession.error,
        });
      }
      const resolvedKey = visibleSession.key;
      const displayKey = visibleSession.displayKey;
      const targetAgentId = resolveSessionToolTargetAgentId({
        cfg,
        targetSessionKey: resolvedKey,
        resolvedAgentId: visibleSession.agentId,
        requesterAgentId,
      });
      const resolvedKeyAgentId = parseAgentSessionKey(resolvedKey)?.agentId;
      const historyAgentId =
        resolvedKeyAgentId &&
        normalizeAgentId(resolvedKeyAgentId) === normalizeAgentId(targetAgentId)
          ? undefined
          : targetAgentId;

      const authorizationKey =
        targetAgentId !== requesterAgentId && !parseAgentSessionKey(resolvedKey)
          ? `agent:${targetAgentId}:${resolvedKey}`
          : resolvedKey;
      const access = await resolveSessionToolAccess({
        action: "history",
        requesterAgentId,
        requesterSessionKey: effectiveRequesterKey,
        sessionReadScopeKey: opts?.sessionReadScopeKey ? effectiveRequesterKey : undefined,
        sessionReadAgentOnly: opts?.sessionReadAgentOnly,
        mainSessionKey,
        authorizationTargetSessionKey: authorizationKey,
        targetAgentId,
        targetSessionKey: resolvedKey,
        requesterOwned: visibleSession.requesterOwned,
        visibility,
        a2aPolicy,
        creatorReads,
        callGateway: gatewayCall,
      });
      if (!access.allowed) {
        return jsonResult({
          status: access.status,
          error: formatSessionToolAccessDenial(access, {
            action: "history",
            targetSessionKey: displayKey,
          }),
        });
      }

      return await runWithScopedSessionAccess({
        cfg,
        agentId: targetAgentId,
        expectedSessionId: access.expectedSessionId,
        targetSessionKey: resolvedKey,
        run: async () => {
          const read = !messageId && opts?.historyAfter ? { sessionKey: displayKey } : undefined;
          const after = read ? opts?.historyAfter?.(displayKey, read) : undefined;
          const pageBudget = await resolveHistoryPageBudget(opts);
          let pageLimit = limit;
          let initialVisibleCount: number | undefined;
          let windowReset = false;
          let readOffset = paginationOffset;
          const fetchPage = (readLimit: number | undefined, readCursor: string | undefined) =>
            gatewayCall<HistoryPage>({
              method: "chat.history",
              params: {
                sessionKey: resolvedKey,
                ...(historyAgentId === undefined ? {} : { agentId: historyAgentId }),
                limit: readLimit,
                ...(maxChars !== undefined
                  ? { maxChars: Math.max(maxChars, DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS) }
                  : {}),
                ...(readOffset !== undefined && !readCursor ? { offset: readOffset } : {}),
                ...(readCursor ? { cursor: readCursor } : {}),
                ...(pendingBefore !== undefined ? { pendingBefore } : {}),
                ...(messageId ? { messageId } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
            });
          const readPage = (size: number | undefined, position: string | undefined) => {
            if (!reads) {
              return fetchPage(size, position);
            }
            const main = getCommandLaneSnapshot();
            const cron = getCommandLaneSnapshot(CommandLane.CronNested);
            reads.concurrency =
              main.activeCount || main.queuedCount || cron.queuedCount || cron.activeCount > 1
                ? 1
                : 2;
            return reads(fetchPage, size, position);
          };
          const projection: Parameters<typeof projectActivityHistory>[1] | undefined = view
            ? {
                view,
                includeTools,
                failuresOnly: params.failuresOnly === true,
                maxChars: maxChars ?? SESSIONS_HISTORY_TEXT_MAX_CHARS,
                outputMaxChars: SESSIONS_HISTORY_TEXT_MAX_CHARS,
                maxBytes: SESSIONS_HISTORY_MAX_BYTES,
              }
            : undefined;
          if (projection && matchLimit !== undefined) {
            return readMatchingActivityPages({
              readPage,
              displayKey,
              sessionLinkRule: opts?.sessionLinkBase
                ? describeSessionLinkRule(opts.sessionLinkBase)
                : undefined,
              projection,
              limit,
              matchLimit,
              pageBudget,
              after,
              cursor,
            });
          }
          for (;;) {
            const page = await readPage(pageLimit, cursor);
            windowReset ||= page.windowReset === true;
            if (page.windowReset && readOffset !== undefined) {
              readOffset = page.offset ?? 0;
            }
            const raw = page.messages;
            const pageOffset = messageId || cursor ? undefined : (page.offset ?? readOffset);
            const messages =
              view || includeTools
                ? raw
                : stripToolMessages(raw, { allResultRoles: conversationOnly });
            const visible = historyWindow(
              messages,
              after,
              conversationOnly &&
                pageOffset !== undefined &&
                !windowReset &&
                opts?.recoverBoundary?.(displayKey, pageOffset),
            );
            const activity = projection
              ? projectActivityHistory(visible, { ...projection, activity: page.activity })
              : undefined;
            const sanitized =
              activity?.rows ??
              visible.map((message) =>
                sanitizeHistoryMessage(message, { maxChars, conversationOnly }),
              );
            const pending =
              !view && page.pendingInputs ? boundPendingInputs(page.pendingInputs) : undefined;
            const contentTruncated =
              activity?.incomplete === true ||
              sanitized.some((item) => item.truncated) ||
              pending?.truncated === true;
            initialVisibleCount ??= visible.length;
            const droppedMessages = visible.length < initialVisibleCount;
            const oldest = asOptionalRecord(raw[0])?.timestamp;
            const reachedCheckpoint =
              after !== undefined &&
              typeof oldest === "number" &&
              oldest <= after &&
              !droppedMessages &&
              !contentTruncated;
            const olderCursor = reachedCheckpoint ? undefined : page.olderCursor;
            const hasMore = pageCursor
              ? Boolean(pageCursor.direction === "older" ? olderCursor : page.newerCursor)
              : messageId
                ? undefined
                : reachedCheckpoint
                  ? false
                  : page.hasMore;
            const payload = {
              sessionKey: displayKey,
              ...(view ? { view } : {}),
              messages: sanitized.map((item) => item.message),
              truncated: droppedMessages || contentTruncated,
              droppedMessages,
              contentTruncated,
              contentRedacted: false,
              bytes: 0,
              ...(windowReset ? { windowReset: true } : {}),
              ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
              ...(opts?.sessionLinkBase
                ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
                : {}),
              ...(pageOffset !== undefined ? { offset: pageOffset } : {}),
              ...(page.totalMessages !== undefined ? { totalMessages: page.totalMessages } : {}),
              ...(hasMore !== undefined ? { hasMore } : {}),
              ...(!messageId && !cursor && hasMore && page.nextOffset !== undefined
                ? { nextOffset: page.nextOffset }
                : {}),
              ...(olderCursor ? { olderCursor } : {}),
              ...(page.newerCursor ? { newerCursor: page.newerCursor } : {}),
            };
            const historyResult = () => {
              if (
                payload.contentTruncated &&
                conversationOnly &&
                pageLimit === 1 &&
                maxChars === 64_000 &&
                pageOffset !== undefined
              ) {
                opts?.recoveryExhausted?.(displayKey, pageOffset);
              }
              return jsonResult(read ? Object.assign(read, payload) : payload);
            };
            const bytes = measureHistoryPayload(payload, view === "files");
            const oversizedSingle =
              read &&
              conversationOnly &&
              (pageLimit === 1 || visible.length <= 1) &&
              (bytes > SESSIONS_HISTORY_MAX_BYTES || !pageBudget.fits(payload));
            const pendingBytes = pending ? jsonUtf8Bytes(pending.pendingInputs) : 0;
            if (
              canPageText &&
              pendingBytes <= SESSIONS_HISTORY_PENDING_MAX_BYTES &&
              (partCursor !== undefined || oversizedSingle) &&
              !contentTruncated &&
              !windowReset
            ) {
              const result = readConversationPart(
                payload,
                [targetAgentId, resolvedKey, access.expectedSessionId, offset],
                pageBudget.fits,
                partCursor,
              );
              if (result) {
                return jsonResult(read ? Object.assign(read, result) : result);
              }
            }
            if (partCursor && offset !== undefined) {
              opts?.recoveryExhausted?.(displayKey, offset);
              return jsonResult({
                status: "error",
                error: "Conversation part unavailable or changed. Discard the incomplete window.",
              });
            }
            if (
              !oversizedSingle &&
              bytes <= SESSIONS_HISTORY_MAX_BYTES &&
              pendingBytes <= SESSIONS_HISTORY_PENDING_MAX_BYTES &&
              (pageLimit === 1 || visible.length <= 1 || pageBudget.fits(payload))
            ) {
              return historyResult();
            }
            if (pageLimit !== 1 && (raw.length || pendingBytes)) {
              const estimate =
                pending && pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES
                  ? (pending.pendingInputs.items.length * SESSIONS_HISTORY_PENDING_MAX_BYTES) /
                    pendingBytes
                  : (raw.length * pageBudget.maxBytes) / bytes;
              pageLimit = narrowPageLimit(pageLimit ?? 200, estimate);
              continue;
            }
            if (pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES) {
              return jsonResult({
                status: "error",
                error: "Pending input metadata exceeds the 4 KiB limit for one row.",
              });
            }
            const sources = activity
              ? [...new Set(activity.rows.map((row) => row.source))]
              : visible;
            const placeholders = sources.map((message) => {
              const entry = asOptionalRecord(message);
              if (view === "files") {
                return {
                  messageId: readChatHistoryMessageId(message),
                  timestamp: typeof entry?.timestamp === "number" ? entry.timestamp : undefined,
                };
              }
              const transport =
                !view && asOptionalRecord(asOptionalRecord(entry?.["__openclaw"])?.transport);
              return {
                role: entry?.role ?? "assistant",
                timestamp: typeof entry?.timestamp === "number" ? entry.timestamp : undefined,
                content: "[sessions_history omitted: message too large]",
                __openclaw: {
                  id: readChatHistoryMessageId(message),
                  seq: readChatHistoryMessageSeq(message),
                  ...(transport ? { transport } : {}),
                  truncated: true,
                  reason: "oversized",
                },
              };
            });
            payload.messages = placeholders;
            payload.contentTruncated = payload.truncated = payload.droppedMessages = true;
            const placeholderFits = () =>
              measureHistoryPayload(payload) <= SESSIONS_HISTORY_MAX_BYTES &&
              (!read || !conversationOnly || pageBudget.fits(payload));
            if (placeholderFits()) {
              return historyResult();
            }
            for (const placeholder of placeholders) {
              if (placeholder["__openclaw"]) {
                delete placeholder["__openclaw"].transport;
              }
            }
            return placeholderFits()
              ? historyResult()
              : jsonResult({
                  status: "error",
                  error: "Session history metadata exceeds the 80 KiB result limit.",
                });
          }
        },
      });
    }),
  };
}
