import { createHash } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import pLimit from "p-limit";
import { Type } from "typebox";
import { ArrayOptions, ObjectOptions } from "typebox/type";
import { CHAT_HISTORY_MAX_ENTRIES } from "../../../packages/gateway-protocol/src/schema/chat-history-constants.js";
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
import {
  sanitizeChatHistoryContentBlock,
  sanitizeChatHistoryMessage,
} from "../../gateway/chat-display-projection.sanitize.js";
import {
  decodeChatHistoryPageCursor,
  encodeChatHistoryPageCursor,
} from "../../gateway/chat-history-page-cursor.js";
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
import {
  type ConversationHistoryPage,
  conversationReadActivity,
} from "../knowledge-scribe-scope.js";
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
  textResult,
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
const SESSIONS_HISTORY_PENDING_MAX_BYTES = 4096;
type HistoryPage = Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs" | "activity"> &
  Pick<
    ChatHistoryResponsePage,
    "nextOffset" | "hasMore" | "totalMessages" | "olderCursor" | "newerCursor"
  > & { offset?: number; windowReset?: boolean };

function sameHistorySource(page: HistoryPage, cursor: string) {
  const expected = decodeChatHistoryPageCursor(cursor);
  const current = decodeChatHistoryPageCursor(page.newerCursor ?? page.olderCursor);
  return (
    !page.windowReset &&
    expected?.direction === "older" &&
    current?.source === expected.source &&
    current.historical === expected.historical &&
    !expected.navigationOnly &&
    !current.navigationOnly &&
    current.resetSeq === expected.resetSeq
  );
}

function tailCursor(page: HistoryPage) {
  const cursor = decodeChatHistoryPageCursor(page.olderCursor);
  return cursor?.tailId
    ? encodeChatHistoryPageCursor({ ...cursor, messageId: cursor.tailId, tailId: undefined })
    : undefined;
}

function pageDigest(messages: unknown[], maxChars?: number) {
  const prefix =
    maxChars === undefined
      ? messages
      : messages.map((row) => sanitizeChatHistoryMessage(row, maxChars).message);
  return createHash("sha256").update(JSON.stringify(prefix)).digest("base64url");
}

async function continueConversationPage(
  page: HistoryPage,
  offset: number,
  history: ConversationHistoryPage | undefined,
  projectionMaxChars: number,
  readOlder: (cursor: string, limit?: number) => Promise<HistoryPage>,
): Promise<HistoryPage> {
  const reset = { messages: [], windowReset: true };
  if (
    !history ||
    page.windowReset ||
    page.totalMessages === undefined ||
    page.totalMessages < history.total
  ) {
    return reset;
  }
  if (!history.olderCursor) {
    const nextOffset = page.hasMore ? page.nextOffset : page.totalMessages;
    if (
      !history.replay ||
      page.offset !== 0 ||
      page.totalMessages !== history.total ||
      nextOffset === undefined ||
      nextOffset <= offset ||
      page.messages.length < history.replay.messageCount ||
      pageDigest(
        page.messages.slice(page.messages.length - history.replay.messageCount),
        projectionMaxChars > history.replay.maxChars ? history.replay.maxChars : undefined,
      ) !== history.replay.digest
    ) {
      return reset;
    }
    return {
      ...page,
      olderCursor: undefined,
      newerCursor: undefined,
      offset,
      messages: page.messages.slice(0, page.messages.length - history.replay.messageCount),
    };
  }
  if (!history.tailCursor || !sameHistorySource(page, history.olderCursor)) {
    return reset;
  }
  const anchored =
    page.totalMessages === history.total ? undefined : await readOlder(history.olderCursor);
  const tail =
    anchored && history.tailCursor === history.olderCursor
      ? anchored
      : await readOlder(history.tailCursor, 1);
  if (!sameHistorySource(tail, history.tailCursor)) {
    return reset;
  }
  if (!anchored) {
    return page;
  }
  if (
    !sameHistorySource(anchored, history.olderCursor) ||
    anchored.hasMore ||
    anchored.olderCursor === history.olderCursor
  ) {
    return reset;
  }
  const seq = decodeChatHistoryPageCursor(anchored.olderCursor)?.seq;
  const nextOffset = seq === undefined ? history.total : history.total - seq + 1;
  if ((anchored.olderCursor && seq === undefined) || nextOffset <= offset) {
    return reset;
  }
  return {
    ...anchored,
    offset,
    totalMessages: history.total,
    hasMore: Boolean(anchored.olderCursor),
    nextOffset,
  };
}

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

function historyWindow(
  messages: unknown[],
  after: number | undefined,
  recoverBoundary = false,
  skipWindow?: { after: number; through: number },
) {
  const inRange =
    after === undefined
      ? messages
      : messages.filter((message) => {
          const stamp = asOptionalRecord(message)?.timestamp;
          return typeof stamp !== "number" || stamp > after;
        });
  const filtered = skipWindow
    ? inRange.filter((message) => {
        const stamp = asOptionalRecord(message)?.timestamp;
        return (
          typeof stamp !== "number" || stamp <= skipWindow.after || stamp >= skipWindow.through
        );
      })
    : inRange;
  return recoverBoundary &&
    !skipWindow &&
    !filtered.length &&
    asOptionalRecord(messages.at(-1))?.timestamp === after
    ? messages.slice(-1)
    : filtered;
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
  historySkipWindow?: (key: string) => { after: number; through: number } | undefined;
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
    parameters: SessionsHistoryToolSchema,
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
          const skipWindow =
            !messageId && !cursor && !view ? opts?.historySkipWindow?.(displayKey) : undefined;
          const pageBudget = await resolveHistoryPageBudget(opts);
          let pageLimit = limit;
          let initialVisibleCount: number | undefined;
          let windowReset = false;
          let readOffset = paginationOffset;
          const requestedOffset = paginationOffset;
          let firstPageOffset: number | undefined;
          let skippedCoveredPages = 0;
          const tracked = read && !view && !cursor ? conversationReadActivity.get(read) : undefined;
          let projectionMaxChars = Math.max(
            DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
            maxChars ?? 0,
            readOffset ? (tracked?.history?.replay?.maxChars ?? 0) : 0,
          );
          const fetchPage = (
            readLimit: number | undefined,
            readCursor: string | undefined,
            position = readOffset,
          ) =>
            gatewayCall<HistoryPage>({
              method: "chat.history",
              params: {
                sessionKey: resolvedKey,
                ...(historyAgentId === undefined ? {} : { agentId: historyAgentId }),
                limit: readLimit,
                ...(tracked || maxChars !== undefined ? { maxChars: projectionMaxChars } : {}),
                ...(position !== undefined && !readCursor ? { offset: position } : {}),
                ...(readCursor ? { cursor: readCursor } : {}),
                ...(pendingBefore !== undefined ? { pendingBefore } : {}),
                ...(messageId ? { messageId } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
            });
          const readPage = (
            size: number | undefined,
            position: string | undefined,
            start = readOffset,
          ) => {
            if (!reads) {
              return fetchPage(size, position, start);
            }
            const main = getCommandLaneSnapshot();
            const cron = getCommandLaneSnapshot(CommandLane.CronNested);
            reads.concurrency =
              main.activeCount || main.queuedCount || cron.queuedCount || cron.activeCount > 1
                ? 1
                : 2;
            return reads(fetchPage, size, position, start);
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
          let history = tracked?.history;
          for (;;) {
            const response =
              readOffset && history?.replay
                ? await readPage(
                    Math.min(CHAT_HISTORY_MAX_ENTRIES, readOffset + (pageLimit ?? 200)),
                    undefined,
                    0,
                  )
                : await readPage(pageLimit, cursor);
            if (
              history?.replay &&
              readOffset &&
              pageLimit === 1 &&
              maxChars === 64_000 &&
              !response.windowReset &&
              response.offset === 0 &&
              response.totalMessages === history.total &&
              response.hasMore &&
              response.nextOffset !== undefined &&
              response.nextOffset <= readOffset &&
              projectionMaxChars > history.replay.maxChars
            ) {
              projectionMaxChars = Math.max(history.replay.maxChars, projectionMaxChars / 2);
              continue;
            }
            let page =
              tracked && readOffset
                ? await continueConversationPage(
                    response,
                    readOffset,
                    history,
                    projectionMaxChars,
                    (position, size) => readPage(size ?? pageLimit, position),
                  )
                : response;
            if (tracked && page.windowReset) {
              page = { messages: [], windowReset: true, offset: 0 };
            }
            if (tracked) {
              const replayMaxChars = history?.replay?.maxChars ?? projectionMaxChars;
              tracked.next =
                page.totalMessages === undefined
                  ? undefined
                  : {
                      olderCursor: page.olderCursor,
                      tailCursor: readOffset ? history?.tailCursor : tailCursor(page),
                      total: page.totalMessages,
                      replay:
                        !page.olderCursor &&
                        !page.newerCursor &&
                        page.hasMore &&
                        response.offset === 0 &&
                        page.nextOffset !== undefined
                          ? {
                              digest: pageDigest(
                                response.messages,
                                projectionMaxChars > replayMaxChars ? replayMaxChars : undefined,
                              ),
                              maxChars: replayMaxChars,
                              messageCount: response.messages.length,
                            }
                          : undefined,
                    };
            }
            windowReset ||= page.windowReset === true;
            if (page.windowReset && readOffset !== undefined) {
              readOffset = page.offset ?? 0;
            }
            const raw = page.messages;
            const pageOffset = messageId || cursor ? undefined : (page.offset ?? readOffset);
            firstPageOffset ??= pageOffset;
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
              skipWindow,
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
            if (
              skipWindow &&
              !view &&
              !messageId &&
              !cursor &&
              !windowReset &&
              visible.length === 0 &&
              raw.length > 0 &&
              !contentTruncated &&
              !reachedCheckpoint &&
              hasMore === true &&
              typeof page.nextOffset === "number" &&
              page.nextOffset > (pageOffset ?? 0) &&
              skippedCoveredPages < 20
            ) {
              readOffset = page.nextOffset;
              history = tracked?.next;
              skippedCoveredPages++;
              pageLimit = limit;
              initialVisibleCount = undefined;
              continue;
            }
            const reportedOffset =
              skippedCoveredPages > 0 && !windowReset
                ? (requestedOffset ?? firstPageOffset)
                : pageOffset;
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
              ...(reportedOffset !== undefined ? { offset: reportedOffset } : {}),
              ...(page.totalMessages !== undefined ? { totalMessages: page.totalMessages } : {}),
              ...(hasMore !== undefined ? { hasMore } : {}),
              ...(!messageId && !cursor && hasMore && page.nextOffset !== undefined
                ? { nextOffset: page.nextOffset }
                : {}),
              ...(olderCursor ? { olderCursor } : {}),
              ...(page.newerCursor ? { newerCursor: page.newerCursor } : {}),
            };
            const historyResult = () => {
              if (tracked && reachedCheckpoint) {
                tracked.bounded = true;
              }
              if (
                payload.contentTruncated &&
                conversationOnly &&
                pageLimit === 1 &&
                maxChars === 64_000 &&
                !windowReset &&
                pageOffset !== undefined
              ) {
                opts?.recoveryExhausted?.(displayKey, pageOffset);
              }
              const details = read ? Object.assign(read, payload) : payload;
              if (!windowReset || !tracked) {
                return jsonResult(details);
              }
              const next = `Discard all earlier pages, evidence and unsaved lessons for this chat. ${
                tracked.restarted
                  ? "Restart exhausted. Leave its checkpoint unchanged and continue with other chats."
                  : "Reread this chat from offset 0 before saving any lessons."
              }`;
              return textResult(JSON.stringify({ ...details, next }), details);
            };
            const bytes = measureHistoryPayload(payload, view === "files");
            const pendingBytes = pending ? jsonUtf8Bytes(pending.pendingInputs) : 0;
            if (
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
            if (measureHistoryPayload(payload) <= SESSIONS_HISTORY_MAX_BYTES) {
              return historyResult();
            }
            for (const placeholder of placeholders) {
              if (placeholder["__openclaw"]) {
                delete placeholder["__openclaw"].transport;
              }
            }
            return measureHistoryPayload(payload) <= SESSIONS_HISTORY_MAX_BYTES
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
