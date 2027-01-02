import { getAcceptedChatHistorySession } from "./chat-history-state.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import type { ChatHost } from "./chat-send-contract.ts";

export function recordingRunAtClick(host: ChatHost) {
  if (host.chatRunId) {
    return host.chatRunId;
  }
  const row = chatProviderReviewRow(host);
  const session =
    row?.sessionId && row.sessionId === host.currentSessionId
      ? row
      : getAcceptedChatHistorySession(host);
  const ids = session?.activeRunIds;
  return ids?.length === 1 ? ids[0] : undefined;
}
