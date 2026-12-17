import { nativeHistoryMessageSourceIdentity } from "../../lib/chat/history-message-identity.ts";
import { historySessionId, type ChatHistoryResult } from "./chat-history-snapshot.ts";

export function requiresChatHistoryReload(
  result: ChatHistoryResult,
  sessionId: string,
  boundary?: string | null,
): boolean {
  return Boolean(
    result.windowReset ||
    (sessionId && historySessionId(result) !== sessionId) ||
    (boundary && nativeHistoryMessageSourceIdentity(result.messages?.[0]) !== boundary),
  );
}
