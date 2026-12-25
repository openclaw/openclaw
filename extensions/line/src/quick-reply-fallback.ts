import type { messagingApi } from "@line/bot-sdk";
import { normalizeStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";

export function buildLineQuickReplyFallbackText(quickReply: messagingApi.QuickReply): string {
  const normalized = normalizeStringEntries(quickReply.items?.map((item) => item.action?.label));
  if (normalized.length === 0) {
    return "Choose an option.";
  }
  return `Options:\n${normalized.map((label) => `- ${label}`).join("\n")}`;
}
