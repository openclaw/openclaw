import type { GatewaySessionRow, SessionsListResult } from "../../api/types.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import type { SessionScopeHost } from "../../lib/sessions/index.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  resolveUiGlobalAliasAgentId,
} from "../../lib/sessions/session-key.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { chatOutboxConversationKey } from "./chat-outbox-scopes.ts";
import { chatOutboxHead, chatOutboxRequiresIdle } from "./chat-queue-pause.ts";
import { updateQueuedMessage, type ChatQueueScopedSessionHost } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export function reconnectChatRunId(host: ChatHost, row?: GatewaySessionRow) {
  const binding = chatOutboxPaneBinding(host);
  if (binding === null || host.client?.offlineRecoveryRetired) {
    return undefined;
  }
  if (host.connected && host.client?.recoveryScopeReady === false) {
    return null;
  }
  if (host.chatRunId) {
    return host.chatRunId;
  }
  if (host.connected && binding && binding.owner.ownerGatewayKey !== outboxOwnerKey(host)) {
    return null;
  }
  const active =
    row && isSessionRunStateActive(row) ? (row.activeRunIds?.[0] ?? row.lastRunId) : undefined;
  const reply =
    active &&
    active !== host.lastLocalTerminalReconcile?.runId &&
    active !== host.chatRunStatus?.runId
      ? active
      : undefined;
  const item = chatOutboxHead(host, host.chatQueue, (entry) => {
    const scope = { sessionKey: entry.sessionKey ?? host.sessionKey, agentId: entry.agentId };
    const route = chatOutboxConversationKey(host, scope, entry);
    return route !== undefined && visibleSessionMatches(host, route, scope.agentId);
  });
  if (
    item?.sendRunId &&
    !item.pendingRunId &&
    !item.localCommandName &&
    (item.sendState === "waiting-reconnect" ||
      item.sendState === "submitting" ||
      item.sendState === "sending" ||
      item.sendState === "waiting-idle") &&
    !isQueuedMessageBeingEdited(host, item.id)
  ) {
    return reply && chatOutboxRequiresIdle(item) ? reply : item.sendRunId;
  }
  return reply;
}

function disconnectedSend(item: ChatQueueItem): ChatQueueItem {
  return {
    ...item,
    sendState:
      item.offlineTarget === "guarded" && item.retryAbortedAttempt ? "held" : "waiting-reconnect",
  };
}

export function markQueuedChatSendsWaitingForReconnect(host: ChatQueueScopedSessionHost) {
  const items = chatOutboxOwner(host).allItems(host);
  for (const item of items) {
    if (
      !item.sendRunId ||
      (item.sendState !== "submitting" &&
        item.sendState !== "sending" &&
        item.sendState !== "waiting-idle")
    ) {
      continue;
    }
    if (
      item.sendState === "waiting-idle" &&
      item.sendAttempts === 0 &&
      item.sendRequestStartedAtMs === undefined &&
      isQueuedMessageBeingEdited(host, item.id)
    ) {
      continue;
    }
    if (chatOutboxOwner(host).hasVolatile(host, item.id)) {
      chatOutboxOwner(host).change(host, item.id, disconnectedSend);
      continue;
    }
    updateQueuedMessage(host, item.id, disconnectedSend);
  }
}

type ChatIdleSessionReconciliationHost = SessionScopeHost & {
  chatQueue: unknown[];
  sessionKey: string;
  sessionsError?: string | null;
  sessionsResult?: SessionsListResult | null;
};

function isHistorySessionInfoForRequestedSession(
  host: ChatIdleSessionReconciliationHost,
  historySessionKey: string | undefined,
  requestedSessionKey: string,
): boolean {
  if (areUiSessionKeysEquivalent(historySessionKey, requestedSessionKey)) {
    return true;
  }
  return Boolean(
    historySessionKey &&
    isUiGlobalSessionKey(historySessionKey) &&
    resolveUiGlobalAliasAgentId(host, requestedSessionKey),
  );
}

function historyIdleProofIsStaleForSelectedRow(
  historySessionInfo: GatewaySessionRow,
  selectedRow: GatewaySessionRow | undefined,
): boolean {
  if (
    !selectedRow ||
    !isSessionRunStateActive(selectedRow) ||
    isSessionRunStateActive(historySessionInfo)
  ) {
    return false;
  }
  const historyUpdatedAt =
    typeof historySessionInfo.updatedAt === "number" ? historySessionInfo.updatedAt : null;
  if (historyUpdatedAt == null) {
    return true;
  }
  const selectedUpdatedAt = typeof selectedRow.updatedAt === "number" ? selectedRow.updatedAt : 0;
  if (selectedUpdatedAt >= historyUpdatedAt) {
    return true;
  }
  const selectedStartedAt = typeof selectedRow.startedAt === "number" ? selectedRow.startedAt : 0;
  return selectedStartedAt >= historyUpdatedAt;
}

export function flushChatQueueAfterIdleSessionReconciliation(
  host: ChatIdleSessionReconciliationHost,
  sessionKey: string,
  historyRefresh: Promise<ChatHistoryResult | undefined>,
  sessionsRefresh: Promise<unknown>,
  previousSessionsResult: SessionsListResult | null | undefined,
  flushQueue: () => void,
) {
  void Promise.allSettled([historyRefresh, sessionsRefresh]).then((results) => {
    const historyRefreshSettled = results[0];
    const sessionsRefreshSettled = results[1];
    const freshSessionsResult = host.sessionsResult;
    const historySessionInfo =
      historyRefreshSettled.status === "fulfilled"
        ? historyRefreshSettled.value?.sessionInfo
        : null;
    const historySessionKey = historySessionInfo?.key;
    const requestedGlobalAgentId =
      historySessionKey && isUiGlobalSessionKey(historySessionKey)
        ? resolveUiGlobalAliasAgentId(host, sessionKey)
        : undefined;
    const selectedSessionRow = freshSessionsResult?.sessions.find((session) => {
      if (areUiSessionKeysEquivalent(session.key, sessionKey)) {
        return true;
      }
      return (
        requestedGlobalAgentId != null &&
        resolveUiGlobalAliasAgentId(host, session.key) === requestedGlobalAgentId
      );
    });
    const historySessionKnownIdle = Boolean(
      historySessionInfo &&
      isHistorySessionInfoForRequestedSession(host, historySessionInfo.key, sessionKey) &&
      !isSessionRunStateActive(historySessionInfo) &&
      !historyIdleProofIsStaleForSelectedRow(historySessionInfo, selectedSessionRow),
    );
    const listedSessionRow = freshSessionsResult?.sessions.find((session) =>
      areUiSessionKeysEquivalent(session.key, sessionKey),
    );
    const sessionsResultKnownIdle = Boolean(
      listedSessionRow && !isSessionRunStateActive(listedSessionRow),
    );
    if (
      sessionsRefreshSettled.status !== "fulfilled" ||
      host.chatQueue.length === 0 ||
      !areUiSessionKeysEquivalent(host.sessionKey, sessionKey) ||
      (!freshSessionsResult && !historySessionKnownIdle) ||
      (freshSessionsResult === previousSessionsResult && !historySessionKnownIdle) ||
      (host.sessionsError && !historySessionKnownIdle) ||
      !(historySessionKnownIdle || sessionsResultKnownIdle)
    ) {
      return;
    }
    flushQueue();
  });
}
