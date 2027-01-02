import type { ChatHistoryState } from "./chat-transcript-metadata.ts";

export const CHAT_HISTORY_REQUEST_MAX_BYTES = 256 * 1024;
export const CHAT_HISTORY_RECONNECT_MAX_BYTES = 8 * 1024;
export const CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS = 512;
export const CHAT_HISTORY_TOOL_RESULT_MAX_CHARS = 2_000;

export function chatHistoryRequestParams(
  method: "chat.history" | "chat.startup",
  sessionKey: string,
  requestAgentId: string | undefined,
  cursor?: string,
  inputRunIds: string[] = [],
  historyState?: ChatHistoryState,
  compactOpening?: boolean,
  commandRevision?: string,
  reconnectCap?: boolean,
) {
  const retained = cursor !== undefined ? historyState : undefined;
  const commands = retained?.commands ? retained.stateRevision.commands : commandRevision;
  const knownState = {
    ...(retained?.pendingInputs ? { pendingInputs: retained.stateRevision.pendingInputs } : {}),
    ...(retained?.sessionInfo ? { sessionInfo: retained.stateRevision.sessionInfo } : {}),
    ...(method === "chat.startup" && commands ? { commands } : {}),
  };
  const compactPage = compactOpening && cursor === undefined;
  const reconnectPage = reconnectCap && cursor === undefined;
  return {
    sessionKey,
    toolResultMaxChars:
      compactPage || reconnectPage
        ? CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS
        : CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
    knownState,
    ...(requestAgentId ? { agentId: requestAgentId } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    limit: compactPage ? 8 : 80,
    maxBytes: reconnectPage ? CHAT_HISTORY_RECONNECT_MAX_BYTES : CHAT_HISTORY_REQUEST_MAX_BYTES,
    ...(inputRunIds.length ? { inputRunIds } : {}),
  };
}
