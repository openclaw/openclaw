import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { classifyPreparedChatMessage, visibleReasoningKeys } from "./chat-thread-grouping-data.ts";
import { safeNormalizeMessage } from "./chat-turn-boundary.ts";
import type { ChatReasoning } from "./tool-stream-contract.ts";

export {
  groupMessages,
  type ReplyAttributionContext,
  type ReplyAttributionFacts,
} from "./chat-thread-grouping-data.ts";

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
