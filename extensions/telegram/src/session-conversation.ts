import { normalizeTelegramLookupTarget } from "./targets.js";
import { parseTelegramTopicConversation } from "./topic-conversation.js";

export function resolveTelegramSessionConversation(params: {
  kind: "group" | "channel";
  rawId: string;
}) {
  const parsed = parseTelegramTopicConversation({ conversationId: params.rawId });
  if (!parsed) {
    return null;
  }
  return {
    id: parsed.chatId,
    ...(params.kind === "group" && parsed.thread.scope === "forum" && parsed.chatId.startsWith("-")
      ? { supportsObservedThreadReactions: true as const }
      : {}),
    threadId: `${parsed.thread.scope === "direct-messages" ? "direct-topic:" : ""}${parsed.thread.id}`,
    baseConversationId: parsed.chatId,
    parentConversationCandidates: [parsed.chatId],
  };
}

export function resolveTelegramSessionTarget(params: {
  kind: "group" | "channel";
  id: string;
  threadId?: string | null;
}) {
  const raw = params.kind === "group" ? `telegram:group:${params.id}` : `telegram:${params.id}`;
  const chatId = normalizeTelegramLookupTarget(raw);
  const threadId = params.threadId?.startsWith("direct-topic:")
    ? params.threadId
    : params.threadId && `topic:${params.threadId}`;
  return chatId && threadId ? `${chatId}:${threadId}` : chatId;
}
