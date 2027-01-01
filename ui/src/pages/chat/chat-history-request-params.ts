import type { ChatHistoryState } from "./chat-transcript-metadata.ts";

export const CHAT_HISTORY_REQUEST_MAX_BYTES = 256 * 1024;
export const CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS = 512;
export const CHAT_HISTORY_COMPACT_LIMIT = 8;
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
) {
  const retained = cursor !== undefined ? historyState : undefined;
  const commands = retained?.commands ? retained.stateRevision.commands : commandRevision;
  const knownState = {
    ...(retained?.pendingInputs ? { pendingInputs: retained.stateRevision.pendingInputs } : {}),
    ...(retained?.sessionInfo ? { sessionInfo: retained.stateRevision.sessionInfo } : {}),
    ...(method === "chat.startup" && commands ? { commands } : {}),
  };
  const compactPage = compactOpening && cursor === undefined;
  return {
    sessionKey,
    toolResultMaxChars: compactPage
      ? CHAT_HISTORY_COMPACT_TOOL_RESULT_MAX_CHARS
      : CHAT_HISTORY_TOOL_RESULT_MAX_CHARS,
    knownState,
    ...(requestAgentId ? { agentId: requestAgentId } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    limit: compactPage ? CHAT_HISTORY_COMPACT_LIMIT : 80,
    maxBytes: CHAT_HISTORY_REQUEST_MAX_BYTES,
    ...(inputRunIds.length ? { inputRunIds } : {}),
  };
}
