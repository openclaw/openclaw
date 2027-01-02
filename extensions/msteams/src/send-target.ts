import { extractMSTeamsConversationMessageId, normalizeMSTeamsConversationId } from "./inbound.js";

export function parseMSTeamsMessageTarget(to: string): {
  type: "conversation" | "user";
  id: string;
  threadId?: string;
} {
  const trimmed = to.trim();
  const finalize = (type: "conversation" | "user", id: string) => {
    const normalized = id.trim();
    if (!normalized) {
      throw new Error(`Invalid target value: missing ${type} id`);
    }
    if (type === "conversation") {
      const threadId = extractMSTeamsConversationMessageId(normalized);
      const normalizedConversationId = normalizeMSTeamsConversationId(normalized);
      const slashIndex = normalizedConversationId.indexOf("/");
      const graphChannelId =
        slashIndex > 0 ? normalizedConversationId.slice(slashIndex + 1) : undefined;
      return {
        type,
        id:
          graphChannelId && (graphChannelId.startsWith("19:") || graphChannelId.includes("@thread"))
            ? graphChannelId
            : normalizedConversationId,
        ...(threadId ? { threadId } : {}),
      };
    }
    return { type, id: normalized };
  };
  if (trimmed.startsWith("conversation:")) {
    return finalize("conversation", trimmed.slice("conversation:".length));
  }
  if (trimmed.startsWith("user:")) {
    return finalize("user", trimmed.slice("user:".length));
  }
  if (trimmed.startsWith("19:") || trimmed.includes("@thread")) {
    return finalize("conversation", trimmed);
  }
  return finalize("user", trimmed);
}
