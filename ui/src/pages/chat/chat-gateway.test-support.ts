import type { ChatState } from "./chat-state-contract.ts";

export function createState(overrides: Partial<ChatState> = {}): ChatState {
  return {
    chatAttachments: [],
    chatHistoryPagination: { hasMore: false },
    chatLoading: false,
    chatMessage: "",
    chatMessages: [],
    chatQueue: [],
    chatRunId: null,
    chatSending: false,
    chatStream: null,
    chatRunClock: null,
    chatStreamSegments: [],
    chatToolMessages: [],
    toolStreamById: new Map(),
    toolStreamOrder: [],
    chatRunStartup: null,
    chatVerboseLevel: null,
    client: null,
    connected: true,
    connectionEpoch: 0,
    hello: null,
    lastError: null,
    chatError: null,
    sessionKey: "main",
    ...overrides,
  };
}

export const runClock = (runId: string, startedAt: number) => ({
  sessionKey: "main",
  runId,
  startedAt,
});
