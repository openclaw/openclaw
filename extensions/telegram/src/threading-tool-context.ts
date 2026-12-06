import type {
  ChannelThreadingContext,
  ChannelThreadingToolContext,
} from "openclaw/plugin-sdk/channel-contract";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readTelegramPositiveIntegerParam } from "./action-params.js";
import { telegramMessagingTargetsMatch } from "./normalize.js";
import { parseTelegramTarget } from "./targets.js";
import { resolveTelegramConversationRef } from "./topic-conversation.js";

export function buildTelegramThreadingToolContext(params: {
  context: ChannelThreadingContext;
  hasRepliedRef?: { value: boolean };
}): ChannelThreadingToolContext {
  const currentChannelId = normalizeOptionalString(params.context.To);
  const threadId =
    params.context.MessageThreadId ??
    (currentChannelId ? parseTelegramTarget(currentChannelId).messageThreadId : undefined);
  return {
    currentChannelId,
    currentThreadTs: threadId != null ? String(threadId) : undefined,
    // Telegram reply targets are positive-integer message ids. Project an
    // explicit undefined for inherited internal ids (e.g. cron turn UUIDs) so
    // the shared generic message-id fallback stays suppressed and the send
    // proceeds without a reply target instead of failing at the Bot API.
    currentMessageId: isNativeTelegramMessageId(params.context.CurrentMessageId)
      ? params.context.CurrentMessageId
      : undefined,
    hasRepliedRef: params.hasRepliedRef,
  };
}

/** Reuse the send-time reader so implicit reply targets pass exactly what send accepts. */
function isNativeTelegramMessageId(id: string | number | undefined): boolean {
  if (id == null) {
    return false;
  }
  try {
    return readTelegramPositiveIntegerParam({ replyTo: id }, "replyTo") !== undefined;
  } catch {
    return false;
  }
}

/**
 * The current conversation includes its topic: an explicit `chat:topic:N` send
 * from inside that topic is a source reply, as is the bare chat target.
 */
export function matchesTelegramToolContextTarget(params: {
  target: string;
  toolContext: ChannelThreadingToolContext;
}): boolean {
  const { target, toolContext } = params;
  return [toolContext.currentMessagingTarget, toolContext.currentChannelId].some((current) => {
    const threaded =
      current &&
      resolveTelegramConversationRef({ to: current, threadId: toolContext.currentThreadTs });
    return [current, threaded && threaded.conversationId].some(
      (candidate) => candidate && telegramMessagingTargetsMatch(target, candidate),
    );
  });
}
