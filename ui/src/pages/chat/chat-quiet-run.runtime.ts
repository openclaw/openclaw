import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { ApplicationContext } from "../../app/context.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { chatHistoryRequests, getChatHistoryLoadState, localTurn } from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { resolveChatAgentId } from "./chat-state-route.ts";

const STATUS_INTERVAL_MS = 30_000;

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
  if (load.phase === "in-flight" && load.quietTurn && load.quietTurn === localTurn(state)) {
    return;
  }
  if (load.phase !== "committed" && !(load.phase === "failed" && load.retryable)) {
    probe.observation = undefined;
    return;
  }
  const turn = localTurn(state);
  const refresh = { deferBranches: true, snapshot: { quiet: true } };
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
  if (turn && !turn.read && !early) {
    if (!turn.acked || now - turn.activity.at < 90_000 || previous?.readAfter === Infinity) {
      return;
    }
    turn.read = turn.activity;
    void loadChatHistory(state, { ...refresh, reconcileBeforeSend: true });
    previous = undefined;
  }
  if (turn?.read && previous?.runId === runId) {
    previous.readAfter = Math.max(previous.readAfter, turn.activity.outputAt + STATUS_INTERVAL_MS);
  }
  if (
    previous?.runId !== runId ||
    previous.historyVersion !== historyVersion ||
    previous.streamLength !== streamLength ||
    previous.startup !== startup
  ) {
    const readAfter =
      turn && previous?.runId === runId ? previous.readAfter : now + STATUS_INTERVAL_MS;
    const pending = readAfter === Infinity ? previous : undefined;
    previous = pending ?? { runId, historyVersion, streamLength, startup, readAfter };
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
  const activity = turn?.activity;
  const timeoutMs = beforeDeadline ? normalDeadline - now : DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
  previous.readAfter = Infinity;
  const result = await sessions
    .describe({ key: sessionKey, agentId }, { client, refresh: true, timeoutMs })
    .catch(() => undefined);
  if (probe.observation !== previous) {
    return;
  }
  previous.readAfter = beforeDeadline ? normalDeadline : performance.now() + STATUS_INTERVAL_MS;
  const row = result?.session;
  const same =
    row && (currentSessionId ? row.sessionId === currentSessionId : row.sessionId?.trim());
  const idle = same && row.hasActiveRun === false && !row.activeRunIds?.length;
  const known =
    turn?.sessionId && turn.read && !early ? row?.lastRunId?.trim() : row?.lastRunId === runId;
  const done = ["done", "failed", "interrupted", "killed", "timeout"].includes(row?.status ?? "");
  if (
    result?.session?.activeRunIds?.includes(runId) ||
    (turn && !(idle && known && done && areUiSessionKeysEquivalent(row.key, sessionKey))) ||
    !isCurrent() ||
    !ownsConnection() ||
    localTurn(state)?.activity !== activity ||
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
  if (turn) {
    turn.read = turn.activity;
    return void loadChatHistory(state, refresh);
  }
  void loadChatHistory(state, { deferBranches: true });
}
