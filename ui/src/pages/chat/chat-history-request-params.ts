import type { ChatHistoryState } from "./chat-transcript-metadata.ts";

export const CHAT_HISTORY_REQUEST_LIMIT = 80;
export const CHAT_HISTORY_REQUEST_MAX_BYTES = 256 * 1024;
export const CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS = 512;
export const CHAT_HISTORY_TOOL_RESULT_MAX_CHARS = 2_000;

export type ChatHistoryRequestBudget = {
  limit: number;
  maxBytes: number;
  toolResultMaxChars?: number;
  timeoutMs?: number;
};

export function chatHistoryRequestParams(
  method: "chat.history" | "chat.startup",
  sessionKey: string,
  requestAgentId: string | undefined,
  cursor?: string,
  inputRunIds: string[] = [],
  historyState?: ChatHistoryState,
  compactOpening?: boolean,
) {
  const knownState =
    cursor !== undefined && historyState
      ? {
          ...(historyState.pendingInputs
            ? { pendingInputs: historyState.stateRevision.pendingInputs }
            : {}),
          ...(historyState.sessionInfo
            ? { sessionInfo: historyState.stateRevision.sessionInfo }
            : {}),
          ...(method === "chat.startup" && historyState.commands
            ? { commands: historyState.stateRevision.commands }
            : {}),
        }
      : {};
  const compactPage = compactOpening && cursor === undefined;
  return {
    sessionKey,
    toolResultMaxChars: compactPage
      ? CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS
      : CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
    knownState,
    ...(requestAgentId ? { agentId: requestAgentId } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    limit: compactPage ? 8 : CHAT_HISTORY_REQUEST_LIMIT,
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    ...(inputRunIds.length ? { inputRunIds } : {}),
  };
}
