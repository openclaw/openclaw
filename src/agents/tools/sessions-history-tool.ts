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
import { resolveSessionStorePathCore } from "../../config/sessions.js";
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
import { withCurrentSessionChannelReadAccess } from "./sessions-channel-read-result.js";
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
      olderCursor: Type.Optional(Type.String()),
      newerCursor: Type.Optional(Type.String()),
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
type HistoryPage = Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs"> &
  Pick<
    ChatHistoryResponsePage,
    "nextOffset" | "hasMore" | "totalMessages" | "olderCursor" | "newerCursor"
  > & { offset?: number; windowReset?: boolean };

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
  return { pendingInputs, truncated };
}

function measureHistoryPayload(payload: { bytes: number }): number {
  payload.bytes = 0;
  const otherBytes = jsonUtf8Bytes(payload) - 1;
  let bytes = otherBytes + 1;
  while (bytes !== otherBytes + String(bytes).length) {
    bytes = otherBytes + String(bytes).length;
  }
  payload.bytes = bytes;
  return bytes;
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
      const cursor = readToolStringParam(params, "cursor");
      const pageCursor = decodeChatHistoryPageCursor(cursor);
      if (cursor && (!pageCursor || messageId || offset !== undefined)) {
        throw new ToolInputError("Use a returned history page cursor without messageId or offset");
      }
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      // Keep redundant model arguments out of the strict Gateway pagination contract.
      // A Scribe needs the tail page's pagination metadata before checkpointing it.
      const paginationOffset =
        messageId || cursor ? undefined : (offset ?? (opts?.sessionReadAgentOnly ? 0 : undefined));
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
      // ACP store owners.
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

      const historySessionId = pageCursor?.sessionId ?? sessionId;
      if (
        visibility === "channel" &&
        (targetAgentId !== requesterAgentId || resolvedKey !== effectiveRequesterKey) &&
        historySessionId &&
        historySessionId !== access.expectedSessionId
      ) {
        // A retained incarnation has no immutable channel-route facts to authorize here.
        return jsonResult({
          status: "forbidden",
          error: `Session "${displayKey}" history anchors must use its current channel incarnation.`,
        });
      }

      const result = await runWithScopedSessionAccess({
        cfg,
        agentId: targetAgentId,
        expectedSessionId: access.expectedSessionId,
        revalidateCurrent: access.revalidateCurrent,
        admissionIdentities: access.admissionIdentities,
        targetSessionKey: resolvedKey,
        run: async () => {
          const after = messageId ? undefined : opts?.historyAfter?.(displayKey);
          let pageLimit = limit;
          let initialVisibleCount: number | undefined;
          let windowReset = false;
          let readOffset = paginationOffset;
          for (;;) {
            const page = await gatewayCall<HistoryPage>({
              method: "chat.history",
              params: {
                sessionKey: resolvedKey,
                ...(historyAgentId === undefined ? {} : { agentId: historyAgentId }),
                limit: pageLimit,
                // Keep upstream reasoning/tool previews independent of the prose limit.
                ...(maxChars !== undefined
                  ? { maxChars: Math.max(maxChars, DEFAULT_CHAT_HISTORY_TEXT_MAX_CHARS) }
                  : {}),
                ...(readOffset !== undefined ? { offset: readOffset } : {}),
                ...(cursor ? { cursor } : {}),
                ...(pendingBefore !== undefined ? { pendingBefore } : {}),
                ...(messageId ? { messageId } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
            });
            windowReset ||= page.windowReset === true;
            if (page.windowReset && readOffset !== undefined) {
              readOffset = page.offset ?? 0;
            }
            const raw = page.messages;
            // Already learned text cannot clip or consume the new Scribe window's budget.
            const windowMessages =
              after === undefined
                ? raw
                : raw.filter((message) => {
                    const stamp = asOptionalRecord(message)?.timestamp;
                    return typeof stamp !== "number" || stamp > after;
                  });
            const visible = includeTools
              ? windowMessages
              : stripToolMessages(windowMessages, { allResultRoles: conversationOnly });
            const sanitized = visible.map((message) =>
              sanitizeHistoryMessage(message, {
                maxChars,
                stripToolAndSignatureBlocks: conversationOnly,
              }),
            );
            const pending = page.pendingInputs && boundPendingInputs(page.pendingInputs);
            const contentTruncated =
              sanitized.some((item) => item.truncated) || pending?.truncated === true;
            const pageOffset = messageId || cursor ? undefined : (page.offset ?? readOffset);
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
            const bytes = measureHistoryPayload(payload);
            const pendingBytes = pending ? jsonUtf8Bytes(pending.pendingInputs) : 0;
            if (
              bytes <= SESSIONS_HISTORY_MAX_BYTES &&
              pendingBytes <= SESSIONS_HISTORY_PENDING_MAX_BYTES
            ) {
              return jsonResult(payload);
            }
            // Only the source reader knows the physical order, merged CLI ordinals and
            // projection siblings. Ask it for a smaller complete window, never splice
            // display messages or advance by counting them. Discard the whole old reply.
            if (pageLimit !== 1 && (raw.length || pendingBytes)) {
              const estimate =
                pending && pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES
                  ? (pending.pendingInputs.items.length * SESSIONS_HISTORY_PENDING_MAX_BYTES) /
                    pendingBytes
                  : (raw.length * SESSIONS_HISTORY_MAX_BYTES) / bytes;
              pageLimit = Math.max(
                1,
                Math.min(Math.floor((pageLimit ?? 200) / 2), Math.floor(estimate)),
              );
              continue;
            }
            if (pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES) {
              return jsonResult({
                status: "error",
                error: "Pending input metadata exceeds the 4 KiB limit for one row.",
              });
            }
            // Even the minimum source window can project multiple fragments. Keep its
            // references and its cursors; never present one surviving fragment as complete.
            const placeholders = visible.map((message) => {
              const entry = asOptionalRecord(message);
              const transport = asOptionalRecord(
                asOptionalRecord(entry?.["__openclaw"])?.transport,
              );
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
              return jsonResult(payload);
            }
            // An unbounded channel reference must not make the transcript anchor unreadable.
            for (const placeholder of placeholders) {
              delete placeholder["__openclaw"].transport;
            }
            return measureHistoryPayload(payload) <= SESSIONS_HISTORY_MAX_BYTES
              ? jsonResult(payload)
              : jsonResult({
                  status: "error",
                  error: "Session history metadata exceeds the 80 KiB result limit.",
                });
          }
        },
      });
      return visibility === "channel"
        ? await withCurrentSessionChannelReadAccess(
            {
              requesterAgentId,
              requesterSessionKey: effectiveRequesterKey,
              a2aPolicy,
              channelAccess: "admitted",
              targets: [
                {
                  key: resolvedKey,
                  agentId: targetAgentId,
                  storePath: resolveSessionStorePathCore(cfg.session?.store, {
                    agentId: targetAgentId,
                  }),
                  ...(access.expectedSessionId
                    ? { expectedSessionId: access.expectedSessionId }
                    : {}),
                },
              ],
            },
            ([visible]) =>
              visible
                ? result
                : jsonResult({
                    status: "forbidden",
                    error: `Session "${displayKey}" is no longer visible to this channel; retry the request.`,
                  }),
          )
        : result;
    }),
  };
}
