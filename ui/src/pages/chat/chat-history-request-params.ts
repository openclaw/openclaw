import type { ChatHistoryState } from "./chat-transcript-metadata.ts";

export function subscriptionParams(request: ReturnType<typeof chatHistoryRequestParams>) {
  return request.cursor === undefined ? { ...request, maxBytes: 6_144 } : request;
}

export function subscriptionHistory(request: ReturnType<typeof chatHistoryRequestParams>) {
  const { sessionKey: _key, agentId: _agent, ...history } = subscriptionParams(request);
  return history;
}

const maxPageBytes = 256 * 1024;
export const historyPages = {
  compact: { toolResultMaxChars: 512, maxBytes: maxPageBytes },
  opening: { toolResultMaxChars: 2_000, maxBytes: maxPageBytes },
  older: { toolResultMaxChars: 2_000, maxBytes: 3 * 1024 * 1024 },
} as const;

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
  const { toolResultMaxChars, maxBytes } = compactPage
    ? historyPages.compact
    : historyPages.opening;
  return {
    sessionKey,
    toolResultMaxChars,
    knownState,
    ...(requestAgentId ? { agentId: requestAgentId } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
    limit: compactPage ? 8 : 80,
    maxBytes,
    ...(inputRunIds.length ? { inputRunIds } : {}),
  };
}
