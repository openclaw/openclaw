import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { resolveMessageDisplayMarkdown } from "../../lib/chat/message-display.ts";
import { hasVisiblePreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import {
  assistantMessageCanOwnTurnActions,
  assistantMessageIsInterrupted,
  assistantMessageKind,
} from "./chat-assistant-reply.ts";
import {
  classifyPreparedChatMessage,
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

const preparation = {
  resolveMessageDisplayMarkdown,
  hasVisiblePreparedActivity,
  assistantMessageCanOwnTurnActions,
  assistantMessageIsInterrupted,
  assistantMessageKind,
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
    if (!normalized) {
      return false;
    }
    const { visible } = classifyPreparedChatMessage(
      item,
      normalized,
      preparation,
      visibleReasoning,
      showReasoning,
    );
    return visible;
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
