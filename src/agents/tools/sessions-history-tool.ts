import { asPositiveSafeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { Type } from "typebox";
import { ArrayOptions, ObjectOptions } from "typebox/type";
import {
  ChatHistoryParamsSchema,
  ChatPendingInputsPageSchema,
  type ChatHistoryDeltaResult,
  type ChatPendingInputsPage,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { resolvePersistedSessionStoreOwnerForKey } from "../../config/sessions/session-store-owner.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isToolResultEnvelope } from "../../gateway/chat-display-projection.canvas.js";
import {
  DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS,
  isChatHistoryToolActivityBlock,
  markChatHistoryDisplayTruncated,
} from "../../gateway/chat-display-projection.helpers.js";
import { sanitizeChatHistoryContentBlock } from "../../gateway/chat-display-projection.sanitize.js";
import { capArrayByJsonBytes } from "../../gateway/session-transcript-readers.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { isAssistantTextContentBlockType } from "../../shared/chat-message-content.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { requesterProfileSchema } from "../schema/typebox.js";
import { isThinkingLikeBlock } from "../thinking-block.js";
import {
  describeSessionLinkRule,
  describeSessionsHistoryTool,
  SESSION_LINK_RULE_DESCRIPTION,
  SESSIONS_HISTORY_TOOL_DISPLAY_SUMMARY,
} from "../tool-description-presets.js";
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
  resolveSessionToolContext,
  resolveVisibleSessionReference,
  shouldResolveSessionIdInput,
} from "./sessions-helpers.js";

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
  pendingBefore: ChatHistoryParamsSchema.properties.pendingBefore,
  messageId: Type.With(ChatHistoryParamsSchema.properties.messageId, {
    description: "Anchor message ID.",
  }),
  sessionId: Type.With(ChatHistoryParamsSchema.properties.sessionId, {
    description: "Transcript owning messageId; requires it.",
  }),
  includeTools: Type.Optional(Type.Boolean()),
  conversationOnly: Type.Optional(Type.Boolean()),
});

const SessionsHistoryOutputSchema = Type.Union([
  Type.Object(
    {
      sessionKey: Type.String(),
      messages: Type.Array(Type.Unknown()),
      truncated: Type.Boolean(),
      droppedMessages: Type.Boolean(),
      contentTruncated: Type.Boolean(),
      contentRedacted: Type.Boolean(),
      bytes: Type.Number(),
      sessionLinkRule: Type.Optional(Type.String({ description: SESSION_LINK_RULE_DESCRIPTION })),
      offset: Type.Optional(Type.Number()),
      nextOffset: Type.Optional(Type.Number()),
      hasMore: Type.Optional(Type.Boolean()),
      totalMessages: Type.Optional(Type.Number()),
      windowReset: Type.Optional(Type.Boolean()),
      // Writer UI controls are not part of the model-facing history contract.
      pendingInputs: Type.Optional(
        Type.Object(
          {
            ...Type.Omit(ChatPendingInputsPageSchema, ["hasQueuedInput"]).properties,
            items: Type.Array(
              Type.Omit(
                ChatPendingInputsPageSchema.properties.items.items,
                ["steerNow"],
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

const SESSIONS_HISTORY_MAX_BYTES = 80 * 1024;
const SESSIONS_HISTORY_TEXT_MAX_CHARS = 4000;
const SESSIONS_HISTORY_PENDING_MAX_BYTES = 4096;
type ChatHistoryPaginationMetadata = Partial<
  Record<"offset" | "nextOffset" | "totalMessages", number> & {
    hasMore: boolean;
    windowReset: boolean;
  }
>;

function sanitizeHistoryMessage(
  message: unknown,
  { maxChars = SESSIONS_HISTORY_TEXT_MAX_CHARS, stripToolAndSignatureBlocks = false } = {},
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
    (meta.truncatedField === "details" ||
      (stripToolAndSignatureBlocks && meta.truncatedField === "activity"));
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
  const sanitizeText = (text: string, fieldMaxChars = visibleTextMaxChars) => {
    if (text.length <= fieldMaxChars) {
      return text;
    }
    truncated = true;
    return `${truncateUtf16Safe(text, fieldMaxChars)}\n…(truncated)…`;
  };
  // Tool result details often contain very large nested payloads.
  for (const field of ["details", "usage", "cost"]) {
    if (field in entry) {
      delete entry[field];
    }
  }

  if (typeof entry.content === "string") {
    entry.content = sanitizeText(entry.content);
  } else if (Array.isArray(entry.content)) {
    // Filter blocks, not their parent rows: message IDs and paging still refer to those rows.
    const rawBlocks: unknown[] = entry.content;
    const blocks: unknown[] = [];
    for (const block of rawBlocks) {
      if (!block || typeof block !== "object") {
        blocks.push(block);
        continue;
      }
      const record = block as Record<string, unknown>;
      if (
        stripToolAndSignatureBlocks &&
        (isChatHistoryToolActivityBlock(block) ||
          (isThinkingLikeBlock(record) &&
            !normalizeOptionalString(record.thinking) &&
            !normalizeOptionalString(record.text)))
      ) {
        continue;
      }
      const visibleText = isAssistantTextContentBlockType(record.type);
      // Reuse the display owner for non-prose, including nested tool-result content.
      const preview = visibleText ? undefined : sanitizeChatHistoryContentBlock(record);
      const content = { ...asOptionalRecord(preview?.block ?? record) };
      if (preview?.truncated) {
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
          content[field] = sanitizeText(content[field], fieldMaxChars);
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
  // Pending input is context for an intentional next action, never executable
  // history. Keep the whole page addressable while sharing one hard byte cap.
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
    ...(page.nextBefore !== undefined ? { nextBefore: page.nextBefore } : {}),
  };
  return { pendingInputs, bytes: jsonUtf8Bytes(pendingInputs), truncated };
}

function enforceSessionsHistoryHardCap(params: {
  items: unknown[];
  bytes: number;
  maxBytes: number;
}): { items: unknown[]; bytes: number; hardCapped: boolean } {
  if (params.bytes <= params.maxBytes) {
    return { items: params.items, bytes: params.bytes, hardCapped: false };
  }

  const last = params.items.at(-1);
  const lastOnly = last ? [last] : [];
  const lastBytes = jsonUtf8Bytes(lastOnly);
  if (lastBytes <= params.maxBytes) {
    return { items: lastOnly, bytes: lastBytes, hardCapped: true };
  }

  const placeholder = [buildSessionsHistoryOmittedPlaceholder(last)];
  return { items: placeholder, bytes: jsonUtf8Bytes(placeholder), hardCapped: true };
}

function readHistoryMessageSeq(message: unknown): number | undefined {
  const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  return asPositiveSafeInteger(meta?.seq);
}

function readHistoryMessageId(message: unknown): string | undefined {
  const meta = asOptionalRecord(asOptionalRecord(message)?.["__openclaw"]);
  const id = meta?.id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function capSessionsHistoryAroundMessage(
  items: unknown[],
  messageId: string,
  maxBytes: number,
): { items: unknown[]; bytes: number } {
  const anchorIndex = items.findIndex((item) => readHistoryMessageId(item) === messageId);
  if (anchorIndex === -1) {
    return capArrayByJsonBytes(items, maxBytes);
  }

  let start = anchorIndex;
  let end = anchorIndex + 1;
  let bytes = jsonUtf8Bytes([items[anchorIndex]]);
  let canGrowOlder = start > 0;
  let canGrowNewer = end < items.length;
  while (canGrowOlder || canGrowNewer) {
    if (canGrowOlder) {
      // Singleton arrays preserve JSON's array-element encoding; replacing one
      // bracket with a comma gives the exact growth of this nonempty window.
      const candidateBytes = bytes + jsonUtf8Bytes([items[start - 1]]) - 1;
      if (candidateBytes <= maxBytes) {
        start -= 1;
        bytes = candidateBytes;
      } else {
        canGrowOlder = false;
      }
    }
    canGrowOlder &&= start > 0;

    if (canGrowNewer) {
      const candidateBytes = bytes + jsonUtf8Bytes([items[end]]) - 1;
      if (candidateBytes <= maxBytes) {
        end += 1;
        bytes = candidateBytes;
      } else {
        canGrowNewer = false;
      }
    }
    canGrowNewer &&= end < items.length;
  }
  return { items: items.slice(start, end), bytes };
}

function buildSessionsHistoryOmittedPlaceholder(source: unknown): Record<string, unknown> {
  const seq = readHistoryMessageSeq(source);
  const id = readHistoryMessageId(source);
  return {
    role: "assistant",
    content: "[sessions_history omitted: message too large]",
    ...(seq !== undefined || id !== undefined
      ? {
          __openclaw: {
            ...(seq !== undefined ? { seq } : {}),
            ...(id !== undefined ? { id } : {}),
          },
        }
      : {}),
  };
}

function resolveSessionsHistoryPaginationMetadata(params: {
  messages: unknown[];
  result: ChatHistoryPaginationMetadata | undefined;
  requestedOffset: number | undefined;
  requestedMessageId: string | undefined;
}): ChatHistoryPaginationMetadata {
  const result = params.result;
  if (params.requestedMessageId) {
    return typeof result?.totalMessages === "number" ? { totalMessages: result.totalMessages } : {};
  }
  const offset = typeof result?.offset === "number" ? result.offset : params.requestedOffset;
  if (offset === undefined) {
    return {};
  }

  const totalMessages =
    typeof result?.totalMessages === "number" ? result.totalMessages : undefined;
  if (totalMessages === undefined) {
    return {
      offset,
      ...(typeof result?.nextOffset === "number" ? { nextOffset: result.nextOffset } : {}),
      ...(typeof result?.hasMore === "boolean" ? { hasMore: result.hasMore } : {}),
    };
  }

  // Respect Gateway replay cursors and this tool's own byte cap while always advancing.
  const seq = params.messages
    .map((message) => readHistoryMessageSeq(message))
    .find((value): value is number => typeof value === "number");
  const gatewayOffset = result?.nextOffset;
  const nextOffset =
    seq === undefined
      ? gatewayOffset
      : Math.max(offset + 1, Math.min(gatewayOffset ?? totalMessages, totalMessages - seq + 1));
  const hasMore =
    nextOffset !== undefined
      ? nextOffset < totalMessages
      : typeof result?.hasMore === "boolean"
        ? result.hasMore
        : undefined;
  return {
    offset,
    ...(hasMore === true && nextOffset !== undefined ? { nextOffset } : {}),
    ...(hasMore !== undefined ? { hasMore } : {}),
    totalMessages,
  };
}

export function createSessionsHistoryTool(opts?: {
  historyAfter?: (key: string) => number | undefined;
  agentSessionKey?: string;
  sessionReadScopeKey?: string;
  sessionReadAgentOnly?: boolean;
  requesterAgentIdOverride?: string;
  sandboxed?: boolean;
  config?: OpenClawConfig;
  callGateway?: AgentToolGatewayRequestCaller;
  sessionLinkBase?: string;
}): AnyAgentTool {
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
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      // Keep redundant model arguments out of the strict Gateway pagination contract.
      // A Scribe needs the tail page's pagination metadata before checkpointing it.
      const paginationOffset = messageId
        ? undefined
        : (offset ?? (opts?.sessionReadAgentOnly ? 0 : undefined));
      const conversationOnly = params.conversationOnly === true;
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
      } = resolveSessionToolContext(opts);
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
      // From here on, use the canonical key (sessionId inputs already resolved).
      const resolvedKey = visibleSession.key;
      const displayKey = visibleSession.displayKey;
      const targetAgentId = resolveSessionToolTargetAgentId({
        cfg,
        targetSessionKey: resolvedKey,
        resolvedAgentId: visibleSession.agentId,
        requesterAgentId,
      });
      // An agent-qualified key already names its owner; repeating the same id
      // only re-gates the read against the native roster and rejects configured
      // ACP store owners (#164847).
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

      const result = await runWithScopedSessionAccess({
        cfg,
        agentId: targetAgentId,
        expectedSessionId: access.expectedSessionId,
        targetSessionKey: resolvedKey,
        run: async () =>
          await gatewayCall<
            Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs"> &
              ChatHistoryPaginationMetadata
          >({
            method: "chat.history",
            params: {
              sessionKey: resolvedKey,
              ...(historyAgentId === undefined ? {} : { agentId: historyAgentId }),
              limit,
              // A smaller visible-text limit must not shrink upstream reasoning/tool previews.
              ...(maxChars !== undefined
                ? { maxChars: Math.max(maxChars, DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS) }
                : {}),
              ...(paginationOffset !== undefined ? { offset: paginationOffset } : {}),
              ...(pendingBefore !== undefined ? { pendingBefore } : {}),
              ...(messageId ? { messageId } : {}),
              ...(sessionId ? { sessionId } : {}),
            },
          }),
      });
      const rawMessages = Array.isArray(result?.messages) ? result.messages : [];
      const pending = result?.pendingInputs ? boundPendingInputs(result.pendingInputs) : undefined;
      const transcriptBudget = SESSIONS_HISTORY_MAX_BYTES - (pending?.bytes ?? 0);
      const after = messageId ? undefined : opts?.historyAfter?.(displayKey);
      // Ignore already learned messages before text clipping or byte budgeting. Their contents cannot leave a gap in the new window.
      const windowMessages =
        after === undefined
          ? rawMessages
          : rawMessages.filter((message) => {
              const stamp = asOptionalRecord(message)?.timestamp;
              return typeof stamp !== "number" || stamp > after;
            });
      const oldest = asOptionalRecord(rawMessages[0])?.timestamp;
      const reachedCursor = after !== undefined && typeof oldest === "number" && oldest <= after;
      const selectedMessages = includeTools
        ? windowMessages
        : stripToolMessages(windowMessages, { allResultRoles: conversationOnly });
      const sanitizedMessages = selectedMessages.map((message) =>
        sanitizeHistoryMessage(message, {
          maxChars,
          stripToolAndSignatureBlocks: conversationOnly,
        }),
      );
      const contentTruncated =
        sanitizedMessages.some((entry) => entry.truncated) || pending?.truncated === true;
      const sanitizedItems = sanitizedMessages.map((entry) => entry.message);
      const cappedMessages = messageId
        ? capSessionsHistoryAroundMessage(sanitizedItems, messageId, transcriptBudget)
        : capArrayByJsonBytes(sanitizedItems, transcriptBudget);
      if (
        maxChars !== undefined &&
        !messageId &&
        cappedMessages.items.length < sanitizedItems.length
      ) {
        const boundary = sanitizedItems.length - cappedMessages.items.length;
        const first = cappedMessages.items[0];
        const seq = readHistoryMessageSeq(first);
        if (seq !== undefined && readHistoryMessageSeq(sanitizedItems[boundary - 1]) === seq) {
          // Defer the entire split row when newer rows can advance the cursor.
          // If it's the only row left, it cannot fit even on a fresh page.
          const firstNewer = cappedMessages.items.findIndex(
            (item) => readHistoryMessageSeq(item) !== seq,
          );
          cappedMessages.items =
            firstNewer === -1
              ? [buildSessionsHistoryOmittedPlaceholder(first)]
              : cappedMessages.items.slice(firstNewer);
          cappedMessages.bytes = jsonUtf8Bytes(cappedMessages.items);
        }
      }
      const droppedMessages = cappedMessages.items.length < selectedMessages.length;
      const hardened = enforceSessionsHistoryHardCap({
        items: cappedMessages.items,
        bytes: cappedMessages.bytes,
        maxBytes: transcriptBudget,
      });
      const pagination = resolveSessionsHistoryPaginationMetadata({
        messages: hardened.items,
        result,
        requestedOffset: paginationOffset,
        requestedMessageId: messageId,
      });
      if (reachedCursor && !droppedMessages && !hardened.hardCapped && !contentTruncated) {
        pagination.hasMore = false;
        delete pagination.nextOffset;
      }
      return jsonResult({
        sessionKey: displayKey,
        messages: hardened.items,
        truncated: droppedMessages || contentTruncated || hardened.hardCapped,
        droppedMessages: droppedMessages || hardened.hardCapped,
        contentTruncated,
        contentRedacted: false,
        bytes: hardened.bytes + (pending?.bytes ?? 0),
        ...(result?.windowReset ? { windowReset: true } : {}),
        ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
        ...(opts?.sessionLinkBase
          ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
          : {}),
        ...pagination,
      });
    }),
  };
}
