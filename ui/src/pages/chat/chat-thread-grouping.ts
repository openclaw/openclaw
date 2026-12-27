import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import type { ChatItem, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { resolveMessageDisplayMarkdown } from "../../lib/chat/message-display.ts";
import { extractThinkingCached } from "../../lib/chat/message-extract.ts";
import { normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { resolveMessageVisibleContent } from "../../lib/chat/message-visibility.ts";
import { hasVisiblePreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import {
  assistantMessageCanOwnTurnActions,
  assistantMessageIsInterrupted,
  assistantMessageKind,
} from "./chat-assistant-reply.ts";
import {
  groupPreparedChatMessages,
  visibleReasoningKeys,
  type ReplyAttributionContext,
} from "./chat-thread-grouping-data.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import type { ChatReasoning } from "./tool-stream-contract.ts";

export type {
  ReplyAttributionContext,
  ReplyAttributionFacts,
} from "./chat-thread-grouping-data.ts";

function classifyPreparedChatMessage(
  item: Extract<ChatItem, { kind: "message" }>,
  normalized: NormalizedMessage,
  visibleReasoning: ReadonlySet<string>,
  showReasoning = false,
) {
  const record = asRecord(item.message);
  const identity = visibleReasoning.size ? readChatThreadMessageIdentity(item.message) : null;
  const hasVisibleReasoning =
    identity?.role === "assistant" &&
    !identity.isImported &&
    visibleReasoning.has(JSON.stringify([identity.runId, identity.id])) &&
    Boolean(extractThinkingCached(item.message));
  const normalizedRole = normalizeRoleForGrouping(normalized.role);
  const hasAssistantText =
    normalizedRole === "tool" &&
    record?.role === "assistant" &&
    (record.stopReason === "toolUse" ||
      assistantMessageCanOwnTurnActions(item.message, Boolean(normalized.senderSession))) &&
    Boolean(resolveMessageDisplayMarkdown(item.message, normalized).trim());
  const visibleContent = resolveMessageVisibleContent(item.message, normalized);
  const hasPreparedActivity =
    (normalizedRole === "assistant" || record?.customType === "subagent-delivery-failed") &&
    visibleContent === "none" &&
    hasVisiblePreparedActivity(item.message);
  const role =
    hasAssistantText || hasVisibleReasoning
      ? "assistant"
      : hasPreparedActivity
        ? "tool"
        : normalizedRole;
  const hasVisibleContent =
    messageSubagentCompletions(item.message).length > 0 ||
    hasVisibleReasoning ||
    (showReasoning && role === "assistant" && Boolean(extractThinkingCached(item.message))) ||
    visibleContent === "non-text" ||
    Boolean(resolveMessageDisplayMarkdown(item.message, normalized).trim());
  const visible = !(
    role === "assistant" &&
    !hasVisibleContent &&
    !assistantMessageIsInterrupted(item.message) &&
    record?.stopReason !== "error"
  );
  return { visibleContent, role, hasVisibleContent, visible };
}

const preparation = {
  resolveMessageDisplayMarkdown,
  assistantMessageKind,
  classifyPreparedChatMessage,
};
export function createGroupedItemVisibilityCheck(
  reasoning?: ChatReasoning | null,
  showReasoning = false,
): (item: ChatItem) => boolean {
  const visibleReasoning = visibleReasoningKeys(showReasoning ? reasoning : undefined);
  return (item) => {
    if (item.kind === "notice") {
      return !item.activityBoundary && !item.handoffBoundary;
    }
    if (item.kind !== "message") {
      return true;
    }
    const normalized = safeNormalizeMessage(item.message);
    return (
      normalized !== null &&
      classifyPreparedChatMessage(item, normalized, visibleReasoning, showReasoning).visible
    );
  };
}

export function groupMessages(
  items: ChatItem[],
  replyContext: ReplyAttributionContext = {},
  reasoning?: ChatReasoning | null,
  showReasoning = false,
) {
  return groupPreparedChatMessages(items, preparation, replyContext, reasoning, showReasoning);
}
