import type { messagingApi } from "@line/bot-sdk";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import { chunkLinePlainText } from "./text-limit.js";

export function buildLineQuickReplyFallbackMessages(
  quickReply: messagingApi.QuickReply,
  limit: number,
): messagingApi.TextMessage[] {
  const normalized = normalizeStringEntries(quickReply.items?.map((item) => item.action?.label));
  const text = normalized.length
    ? `Options:\n${normalized.map((label) => `- ${label}`).join("\n")}`
    : "Choose an option.";
  return chunkLinePlainText(text, limit).map((text) => ({ type: "text", text }));
}
