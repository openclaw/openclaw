import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";
import {
  assistantMessageCanOwnTurnActions,
  hasTerminalRunOutcome,
} from "./chat-assistant-reply.ts";
import {
  getAcceptedChatHistorySession,
  getAcceptedChatHistorySessionId,
} from "./chat-history-state.ts";
import {
  clearRetainedReconnectReply,
  readRetainedReconnectReply,
  type RetainedReconnectReply,
} from "./chat-reconnect-reply.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { getChatSessionProjection } from "./history-merge.ts";
import { scheduleControlUiAfterPaint } from "./performance.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { isLiveTerminalForRun } from "./terminal-message-identity.ts";

function hasVisibleReconnectOutcome(host: ChatHost, reply: RetainedReconnectReply): boolean {
  if (host.chatRunError?.runId === reply.runId && host.chatRunError.summary) {
    return true;
  }
  const status = host.chatRunStatus;
  if (
    status?.runId === reply.runId &&
    status.phase === "interrupted" &&
    areUiSessionKeysEquivalent(status.sessionKey, host.sessionKey)
  ) {
    return true;
  }
  const projection = getChatSessionProjection(host);
  const session = getAcceptedChatHistorySession(host);
  if (
    host.connected &&
    reply.client.recoveryScopeReady &&
    projection.runs[reply.runId]?.status === "completed" &&
    (reply.silentTerminalEpoch === host.connectionEpoch ||
      (session?.silentReplyRunId === reply.runId &&
        session.lastRunId === reply.runId &&
        session.status === "done" &&
        session.hasActiveRun === false &&
        session.sessionId === reply.sessionId &&
        session.activeLeafEntryId &&
        session.activeLeafEntryId === host.chatDisplayedLeafEntryId))
  ) {
    return true;
  }
  const terminal = host.lastLocalTerminalReconcile;
  if (
    terminal?.runId === reply.runId &&
    terminal.phase === "interrupted" &&
    areUiSessionKeysEquivalent(terminal.sessionKey, host.sessionKey) &&
    ["aborted", "error", "timeout"].includes(projection.runs[reply.runId]?.status ?? "")
  ) {
    return true;
  }
  if (
    session?.status === "killed" &&
    session.hasActiveRun !== true &&
    session.lastRunId === reply.runId &&
    session.sessionId === reply.sessionId
  ) {
    return true;
  }
  const acceptedSessionId = getAcceptedChatHistorySessionId(host);
  const accepted = acceptedSessionId && (!reply.sessionId || acceptedSessionId === reply.sessionId);
  let runId = reply.runId;
  for (const { identity, message, pending } of projection.entries) {
    if (pending || !identity || identity.isImported) {
      continue;
    }
    const saved = accepted && (identity.id !== null || identity.sequence !== null);
    if (saved && identity.sendId === reply.runId) {
      runId = persistedSteerTargetRunId(message) ?? reply.runId;
    }
    if (
      identity.role === "assistant" &&
      ((saved && identity.runId === runId) || isLiveTerminalForRun(message, runId)) &&
      host.chatMessages.includes(message) &&
      hasTerminalRunOutcome(message, runId) &&
      assistantMessageCanOwnTurnActions(message)
    ) {
      return true;
    }
  }
  return false;
}

export function reconcileRetainedReconnectReply(host: ChatHost): void {
  const reply = readRetainedReconnectReply(host);
  if (!reply || reply.paintScheduled || !hasVisibleReconnectOutcome(host, reply)) {
    return;
  }
  reply.paintScheduled = true;
  scheduleControlUiAfterPaint(host, () => {
    if (readRetainedReconnectReply(host) !== reply) {
      return;
    }
    reply.paintScheduled = false;
    if (hasVisibleReconnectOutcome(host, reply)) {
      clearRetainedReconnectReply(host, reply);
    }
  });
}
