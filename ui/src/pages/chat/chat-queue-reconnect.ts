import type { GatewaySessionRow } from "../../api/types.ts";
import { pendingReconnectDispatch, pendingReconnectRunId } from "../../app/connection-bootstrap.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import { hasValidQueuedRoutingSessionKey } from "../../lib/chat/outbox-store-codec.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { isChatSessionProvenAbsent } from "./chat-history-state.ts";
import { chatOutboxHead } from "./chat-outbox-drain.ts";
import { chatOutboxOwner, chatOutboxPaneBinding } from "./chat-outbox-owner.ts";
import { chatOutboxRequiresIdle } from "./chat-queue-pause.ts";
import { updateQueuedMessage, type ChatQueueScopedSessionHost } from "./chat-queue.ts";
import {
  clearRetainedReconnectReply,
  readReconnectReplyState,
  readRetainedReconnectReply,
  retainReconnectReply,
} from "./chat-reconnect-reply.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";

export function reconnectChatRunId(host: ChatHost, row?: GatewaySessionRow) {
  const binding = chatOutboxPaneBinding(host);
  if (binding === null || host.client?.offlineRecoveryRetired) {
    clearRetainedReconnectReply(host, undefined, false);
    return undefined;
  }
  if (host.connected && host.client?.recoveryScopeReady === false) {
    return null;
  }
  const absent =
    !host.currentSessionId &&
    !host.chatRunId &&
    !host.chatMessages.length &&
    !host.chatHistoryPagination?.hasMore &&
    isChatSessionProvenAbsent(host);
  if (absent) {
    clearRetainedReconnectReply(host, undefined, false);
  }
  const active =
    !absent &&
    row &&
    (!row.sessionId || !host.currentSessionId || row.sessionId === host.currentSessionId) &&
    isSessionRunStateActive(row)
      ? (row.activeRunIds?.[0] ?? row.lastRunId)
      : undefined;
  const previous = readReconnectReplyState(
    host,
    row?.sessionId,
    active ?? (row?.sessionId ? row.lastRunId : undefined),
  );
  let retained = previous?.settled ? undefined : previous;
  if (host.chatRunId) {
    return host.chatRunId;
  }
  if (host.connected && binding && binding.owner.ownerGatewayKey !== outboxOwnerKey(host)) {
    return retained?.runId ?? null;
  }
  const item = chatOutboxHead(host, host.chatQueue, (entry) => {
    const scope = { sessionKey: entry.sessionKey ?? host.sessionKey, agentId: entry.agentId };
    return (
      hasValidQueuedRoutingSessionKey(entry, scope) &&
      visibleDeliverySessionMatches(host, scope, entry.routingSessionKey)
    );
  });
  const reply =
    active &&
    !(previous?.settled && active === previous.runId) &&
    active !== host.lastLocalTerminalReconcile?.runId &&
    active !== host.chatRunStatus?.runId
      ? active
      : undefined;
  const held = host.client && pendingReconnectRunId(host.client, host);
  const dispatch = host.client && pendingReconnectDispatch(host.client);
  if (reply && held === reply) {
    retainReconnectReply(
      host,
      reply,
      resolveStoredUiConversationIdentity(host, host.sessionKey),
      host.sessionKey,
      host.currentSessionId ?? row?.sessionId,
    );
    retained = readRetainedReconnectReply(host);
  }
  if (
    retained ||
    (held && item?.sendRunId && item.sendRunId !== held && dispatch?.runId !== held)
  ) {
    if (
      item?.sendRunId &&
      item.sendRunId !== retained?.runId &&
      item.sendState === "sending" &&
      (item.sendAttempts ?? 0) > 0 &&
      item.queueMode !== "steer" &&
      !item.pendingRunId &&
      !item.localCommandName &&
      !isQueuedMessageBeingEdited(host, item.id)
    ) {
      return item.sendRunId;
    }
    return retained?.runId;
  }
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
  return { ...item, sendState: "waiting-reconnect" };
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
