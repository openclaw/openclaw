import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { ApplicationContext } from "../../app/context.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { chatHistoryRequests, getChatHistoryLoadState } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";

export type QuietRunProbe = {
  observation?: {
    runId: string;
    historyVersion: number;
    streamLength: number;
    startup: ChatPageHost["chatRunStartup"];
    readAfter: number;
  };
};

export async function checkQuietRunHistory(
  probe: QuietRunProbe,
  state: ChatPageHost,
  sessions: ApplicationContext["sessions"],
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent() || !state.chatRunId) {
    return;
  }
  const load = getChatHistoryLoadState(state);
  if (load.phase !== "committed" && !(load.phase === "failed" && load.retryable)) {
    probe.observation = undefined;
    return;
  }
  const { chatRunId: runId, chatRunStartup: startup } = state;
  const { historyVersion } = chatHistoryRequests(state);
  const streamLength = state.chatStream?.length ?? 0;
  const previous = probe.observation;
  const now = performance.now();
  if (
    previous?.runId !== runId ||
    previous.historyVersion !== historyVersion ||
    previous.streamLength !== streamLength ||
    previous.startup !== startup
  ) {
    probe.observation = { runId, historyVersion, streamLength, startup, readAfter: now + 30_000 };
    return;
  }
  if (now < previous.readAfter || !state.client) {
    return;
  }
  const { sessionKey, client } = state;
  const agentId = resolveChatAgentId(state);
  const ownsConnection = captureChatConnectionOwner(state);
  previous.readAfter = Infinity;
  const result = await sessions
    .describe(
      { key: sessionKey, agentId },
      { client, refresh: true, timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
    )
    .catch(() => undefined);
  if (probe.observation !== previous) {
    return;
  }
  previous.readAfter = performance.now() + 30_000;
  if (
    result?.session?.activeRunIds?.includes(runId) ||
    !isCurrent() ||
    !ownsConnection() ||
    state.sessionKey !== sessionKey ||
    resolveChatAgentId(state) !== agentId ||
    state.chatRunId !== runId ||
    state.chatRunStartup !== startup ||
    (state.chatStream?.length ?? 0) !== streamLength ||
    getChatHistoryLoadState(state) !== load
  ) {
    return;
  }
  void loadChatHistory(state, { deferBranches: true });
}
