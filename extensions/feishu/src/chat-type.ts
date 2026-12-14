type ResolvedFeishuChatType = "p2p" | "group";

export function normalizeFeishuChatType(value: unknown): ResolvedFeishuChatType | undefined {
  if (value === "group" || value === "topic_group") {
    return "group";
  }
  if (value === "p2p") {
    return "p2p";
  }
  return undefined;
}

function normalizeFeishuChatMode(value: unknown): ResolvedFeishuChatType | undefined {
  return value === "topic" ? "group" : normalizeFeishuChatType(value);
}

export function resolveFeishuChatType(chat: {
  chat_mode?: unknown;
  chat_type?: unknown;
}): ResolvedFeishuChatType | undefined {
  return normalizeFeishuChatMode(chat.chat_mode) ?? normalizeFeishuChatType(chat.chat_type);
}
