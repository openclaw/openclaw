import { getNewerChatHistorySession } from "./chat-history-state.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export function recordingRunAtClick(host: ChatHost) {
  if (host.chatRunId) {
    return host.chatRunId;
  }
  const row = chatProviderReviewRow(host);
  const current = row?.sessionId && row.sessionId === host.currentSessionId ? row : undefined;
  const ids = (getNewerChatHistorySession(host, current) ?? current)?.activeRunIds;
  return ids?.length === 1 ? ids[0] : undefined;
}
