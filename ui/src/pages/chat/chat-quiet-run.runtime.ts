import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { ApplicationContext } from "../../app/context.ts";
import { resolveUiRequestTimeoutMs } from "../../lib/ui-timeouts.ts";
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
  const requests = chatHistoryRequests(state);
  const { historyVersion, delayedAck } = requests;
  const streamLength = state.chatStream?.length ?? 0;
  let previous = probe.observation;
  const now = performance.now();
  const early =
    delayedAck?.runId === runId &&
    !streamLength &&
    delayedAck.sessionId === state.currentSessionId &&
    delayedAck.connectionEpoch === state.connectionEpoch &&
    load.phase === "committed" &&
    load.sessionId === delayedAck.sessionId &&
    load.client === state.client &&
    load.connectionEpoch === state.connectionEpoch &&
    (previous?.runId !== runId ||
      previous.historyVersion !== historyVersion ||
      previous.startup === startup);
  if (delayedAck && !early) {
    delete requests.delayedAck;
  }
  if (
    previous?.runId !== runId ||
    previous.historyVersion !== historyVersion ||
    previous.streamLength !== streamLength ||
    previous.startup !== startup
  ) {
    previous = { runId, historyVersion, streamLength, startup, readAfter: now + 30_000 };
    probe.observation = previous;
  }
  const normalDeadline = previous.readAfter;
  const beforeDeadline = now < normalDeadline;
  const earlyDue = early && now >= delayedAck.readAfter;
  if (!state.client || normalDeadline === Infinity || (beforeDeadline && !earlyDue)) {
    return;
  }
  delete requests.delayedAck;
  const { sessionKey, client, currentSessionId, chatDisplayedLeafEntryId } = state;
  const agentId = resolveChatAgentId(state);
  const ownsConnection = captureChatConnectionOwner(state);
  const budget = beforeDeadline
    ? { timeoutMs: normalDeadline - now, defaultTimeout: true as const }
    : resolveUiRequestTimeoutMs("ui.gateway.request", DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS);
  previous.readAfter = Infinity;
  const result = await sessions
    .describe({ key: sessionKey, agentId }, { client, refresh: true, ...budget })
    .catch(() => undefined);
  if (probe.observation !== previous) {
    return;
  }
  previous.readAfter = beforeDeadline ? normalDeadline : performance.now() + 30_000;
  if (
    result?.session?.activeRunIds?.includes(runId) ||
    !isCurrent() ||
    !ownsConnection() ||
    state.sessionKey !== sessionKey ||
    state.currentSessionId !== currentSessionId ||
    state.chatDisplayedLeafEntryId !== chatDisplayedLeafEntryId ||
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
