import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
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
import { isAssistantInternalReasoningContentType } from "../../gateway/chat-display-projection.helpers.js";
import {
  readChatHistoryMessageId,
  readChatHistoryMessageSeq,
} from "../../gateway/session-history-tail.js";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { normalizeAgentId, parseAgentSessionKey } from "../../routing/session-key.js";
import { truncateUtf16Safe } from "../../utils.js";
import { resolveSessionAgentId, resolveSessionAgentIds } from "../agent-scope.js";
import { requesterProfileSchema } from "../schema/typebox.js";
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
  offset: Type.With(ChatHistoryParamsSchema.properties.offset, {
    description:
      "Plain-pagination offset. Ignored when messageId is set; limit still bounds anchored history.",
  }),
  pendingBefore: ChatHistoryParamsSchema.properties.pendingBefore,
  messageId: Type.With(ChatHistoryParamsSchema.properties.messageId, {
    description: "Return history around this message id. Ignores offset; limit bounds the window.",
  }),
  sessionId: Type.With(ChatHistoryParamsSchema.properties.sessionId, {
    description:
      "Transcript session id that owns messageId. Requires messageId; omit for the latest tail.",
  }),
  includeTools: Type.Optional(Type.Boolean()),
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
            ...ChatPendingInputsPageSchema.properties,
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
  maxChars = SESSIONS_HISTORY_TEXT_MAX_CHARS,
): {
  message: unknown;
  truncated: boolean;
} {
  if (!message || typeof message !== "object") {
    return { message, truncated: false };
  }
  const entry = { ...(message as Record<string, unknown>) };
  let truncated = false;
  const sanitizeText = (text: string) => {
    if (text.length <= maxChars) {
      return text;
    }
    truncated = true;
    return `${truncateUtf16Safe(text, maxChars)}\n…(truncated)…`;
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
    entry.content = entry.content.map((block: unknown) => {
      if (!block || typeof block !== "object") {
        return block;
      }
      const content = { ...(block as Record<string, unknown>) };
      if (isAssistantInternalReasoningContentType(content.type)) {
        delete content.signature;
        delete content.data;
        delete content.thinkingSignature;
        delete content.openclawReasoningReplay;
      }
      const fields =
        content.type === "thinking" ? ["text", "thinking", "partialJson"] : ["text", "partialJson"];
      for (const field of fields) {
        if (typeof content[field] === "string") {
          content[field] = sanitizeText(content[field]);
        }
      }
      return content;
    });
  }
  if (typeof entry.text === "string") {
    entry.text = sanitizeText(entry.text);
  }
  return { message: entry, truncated };
}

function boundPendingInputs(page: ChatPendingInputsPage) {
  // Pending input is context for an intentional next action, never executable
  // history. Keep the whole page addressable while sharing one hard byte cap.
  const metadata = page.items.map(({ id, state, acceptedAt }) => ({ id, state, acceptedAt }));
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
    const result = sanitizeHistoryMessage(item.message, Math.max(1, Math.floor(messageBudget / 8)));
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

export function createSessionsHistoryTool(opts?: {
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
      const offset = readNonNegativeIntegerParam(params, "offset");
      const pendingBefore = readPositiveIntegerParam(params, "pendingBefore");
      const messageId = readToolStringParam(params, "messageId");
      const sessionId = readToolStringParam(params, "sessionId");
      if (sessionId && !messageId) {
        throw new ToolInputError("sessionId requires messageId");
      }
      // Keep redundant model arguments out of the strict Gateway pagination contract.
      const paginationOffset = messageId ? undefined : offset;
      const includeTools = Boolean(params.includeTools);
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

      return await runWithScopedSessionAccess({
        cfg,
        agentId: targetAgentId,
        expectedSessionId: access.expectedSessionId,
        targetSessionKey: resolvedKey,
        run: async () => {
          let pageLimit = limit;
          let readOffset = paginationOffset;
          let windowReset = false;
          let droppedMessages = false;
          for (;;) {
            const result = await gatewayCall<
              Pick<ChatHistoryDeltaResult, "messages" | "pendingInputs"> &
                ChatHistoryPaginationMetadata
            >({
              method: "chat.history",
              params: {
                sessionKey: resolvedKey,
                ...(historyAgentId === undefined ? {} : { agentId: historyAgentId }),
                limit: pageLimit,
                ...(readOffset !== undefined ? { offset: readOffset } : {}),
                ...(pendingBefore !== undefined ? { pendingBefore } : {}),
                ...(messageId ? { messageId } : {}),
                ...(sessionId ? { sessionId } : {}),
              },
            });
            windowReset ||= result.windowReset === true;
            if (result.windowReset && readOffset !== undefined) {
              readOffset = result.offset ?? 0;
            }
            const raw = result.messages;
            const selected = includeTools ? raw : stripToolMessages(raw);
            const sanitized = selected.map((message) => sanitizeHistoryMessage(message));
            const pending = result.pendingInputs && boundPendingInputs(result.pendingInputs);
            const pendingBytes = pending?.bytes ?? 0;
            let messages = sanitized.map((item) => item.message);
            let bytes = jsonUtf8Bytes(messages) + pendingBytes;
            let contentTruncated =
              sanitized.some((item) => item.truncated) || pending?.truncated === true;
            if (
              bytes > SESSIONS_HISTORY_MAX_BYTES ||
              pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES
            ) {
              if (pageLimit !== 1) {
                // Only the reader knows which display fragments share a physical row and
                // how imported Claude rows affect offsets. Never advance by display count.
                const estimate =
                  pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES
                    ? ((pending?.pendingInputs.items.length ?? 1) *
                        SESSIONS_HISTORY_PENDING_MAX_BYTES) /
                      pendingBytes
                    : (raw.length * SESSIONS_HISTORY_MAX_BYTES) / bytes;
                pageLimit = Math.max(
                  1,
                  Math.min(Math.floor((pageLimit ?? 200) / 2), Math.floor(estimate)),
                );
                droppedMessages = true;
                continue;
              }
              if (pendingBytes > SESSIONS_HISTORY_PENDING_MAX_BYTES) {
                return jsonResult({
                  status: "error",
                  error: "Pending input metadata exceeds the 4 KiB limit for one row.",
                });
              }
              messages = selected.map((message) => {
                const row = asOptionalRecord(message);
                return {
                  role: row?.role ?? "assistant",
                  timestamp: row?.timestamp,
                  content: "[sessions_history omitted: message too large]",
                  __openclaw: {
                    id: readChatHistoryMessageId(message),
                    seq: readChatHistoryMessageSeq(message),
                    truncated: true,
                  },
                };
              });
              bytes = jsonUtf8Bytes(messages) + pendingBytes;
              if (bytes > SESSIONS_HISTORY_MAX_BYTES) {
                return jsonResult({
                  status: "error",
                  error: "Session history metadata exceeds the 80 KiB limit.",
                });
              }
              contentTruncated = droppedMessages = true;
            }
            const pageOffset = messageId ? undefined : (result.offset ?? readOffset);
            return jsonResult({
              sessionKey: displayKey,
              messages,
              truncated: droppedMessages || contentTruncated,
              droppedMessages,
              contentTruncated,
              contentRedacted: false,
              bytes,
              ...(windowReset ? { windowReset: true } : {}),
              ...(pending ? { pendingInputs: pending.pendingInputs } : {}),
              ...(opts?.sessionLinkBase
                ? { sessionLinkRule: describeSessionLinkRule(opts.sessionLinkBase) }
                : {}),
              ...(pageOffset !== undefined ? { offset: pageOffset } : {}),
              ...(result.totalMessages !== undefined
                ? { totalMessages: result.totalMessages }
                : {}),
              ...(!messageId && result.hasMore !== undefined ? { hasMore: result.hasMore } : {}),
              ...(!messageId && result.hasMore !== false && result.nextOffset !== undefined
                ? { nextOffset: result.nextOffset }
                : {}),
            });
          }
        },
      });
    }),
  };
}
