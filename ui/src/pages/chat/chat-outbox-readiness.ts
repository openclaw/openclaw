import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutbox } from "../../lib/chat/outbox-store-projection.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  scopedAgentListParamsForRefreshTarget,
  visibleStoredSessionMatches,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areStoredUiSessionKeysEquivalent,
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
} from "../../lib/sessions/session-key.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import {
  clearPendingQueueItemsForRun,
  readQueuedMessageById,
  updateQueuedMessage,
} from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  storedChatSendHoldReason,
  chatSendHoldReason,
  chatOfflineQueueStorageError,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { formatConnectError } from "./connect-error.ts";
import { isChatBusy, reconcileChatRunFromSessionRow } from "./run-lifecycle.ts";

export type StoredChatOutboxReadiness =
  | "blocked"
  | "continue"
  | { status: "send"; item: ChatQueueItem };

export async function reconcileStoredChatOutboxHead(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  client: NonNullable<ChatHost["client"]>,
  connectionEpoch: number | undefined,
  scheduleRetry: (delayMs: number) => void,
  reconcileActiveRun = false,
): Promise<StoredChatOutboxReadiness> {
  if (!hasValidQueuedRoutingSessionKey(item, outbox)) {
    updateQueuedMessage(host, item.id, (entry) => ({
      ...entry,
      sendState: "held",
      sendError: t("chat.queue.destinationMismatch"),
    }));
    return "blocked";
  }
  const route = item.routingSessionKey ?? outbox.sessionKey;
  const matches =
    item.routingSessionKey === undefined ? visibleStoredSessionMatches : visibleSessionMatches;
  const keysMatch =
    item.routingSessionKey === undefined
      ? areStoredUiSessionKeysEquivalent
      : areUiSessionKeysEquivalent;
  const holdReason =
    item.routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason;
  if (item.sendAttempts || item.sendRequestStartedAtMs !== undefined || item.queueMode) {
    return { status: "send", item };
  }
  if (!reconcileActiveRun) {
    const row =
      !isUiGlobalSessionKey(outbox.sessionKey) || host.sessions.state.agentId === outbox.agentId
        ? host.sessions.state.result?.sessions.find((session) => keysMatch(session.key, route))
        : undefined;
    if (row && isSessionRunStateActive(row)) {
      return "blocked";
    }
  }
  const runId = host.chatRunId;
  const runGeneration = host.chatRunLifecycleGeneration;
  const sessionId = host.currentSessionId;
  const sessions = host.sessions;
  const visible = matches(host, route, outbox.agentId);
  const readRecoveryAgentId = () => {
    if (outbox.agentId || isUiGlobalSessionKey(outbox.sessionKey)) {
      return outbox.agentId;
    }
    const held = sessionId
      ? host.sessionsResult?.sessions.find(
          (row) => row.sessionId === sessionId && keysMatch(row.key, route),
        )
      : undefined;
    return scopedAgentListParamsForRefreshTarget(host, {
      sessionKey: route,
      agentId: held?.agentId ?? (held ? (host.sessionsResultAgentId ?? undefined) : undefined),
    }).agentId;
  };
  const recoveryAgentId = readRecoveryAgentId();
  const observation =
    visible && runId && sessionId && recoveryAgentId
      ? sessions.observeRow({ key: route, agentId: recoveryAgentId }, () => {})
      : undefined;
  const reconcile = observation?.captureReconcile();
  const isCurrent = () =>
    host.client === client &&
    host.connectionEpoch === connectionEpoch &&
    host.connected &&
    !holdReason(host, route, false, outbox.agentId);
  const ownsRecovery = () =>
    isCurrent() &&
    host.sessions === sessions &&
    host.currentSessionId === sessionId &&
    readRecoveryAgentId() === recoveryAgentId &&
    matches(host, route, outbox.agentId);
  try {
    const history = await client.request<ChatHistoryResult>(
      "chat.history",
      {
        sessionKey: route,
        ...(isUiGlobalSessionKey(outbox.sessionKey) && outbox.agentId
          ? { agentId: outbox.agentId }
          : {}),
        limit: 1,
      },
      { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
    );
    if (!isCurrent()) {
      return "blocked";
    }
    const current = readQueuedMessageById(host, item.id);
    if (!current || !sameQueuedDeliveryVersion(current, item)) {
      return "continue";
    }
    const row = history.sessionInfo;
    if (item.sessionId && item.sessionId !== (row?.sessionId ?? history.sessionId)) {
      const error = "The conversation changed. Review this message before retrying.";
      updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sendState: "failed",
        sendError: error,
      }));
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, error, {
        routingSessionKey: item.routingSessionKey,
      });
      return "blocked";
    }
    if (!row || row.hasActiveRun === true || isSessionRunStateActive(row)) {
      return "blocked";
    }
    const targetSessionId = row.sessionId ?? history.sessionId;
    // Carry our accepted binding into the drain's version fence; unrelated writes still invalidate it.
    let accepted = current;
    if (!item.sessionId && targetSessionId) {
      const bound = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sessionId: targetSessionId,
      }));
      if (!bound) {
        surfaceChatDeliveryFailure(
          host,
          outbox.sessionKey,
          outbox.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey: item.routingSessionKey },
        );
        return "blocked";
      }
      accepted = bound;
    }
    if (
      reconcile &&
      runId &&
      row.lastRunId === runId &&
      row.sessionId === sessionId &&
      ownsRecovery() &&
      host.chatRunId === runId &&
      host.chatRunLifecycleGeneration === runGeneration &&
      matches(host, route, outbox.agentId)
    ) {
      const result = reconcile(row);
      if (
        !ownsRecovery() ||
        result.status !== "current" ||
        !result.row ||
        result.row.sessionId !== sessionId ||
        result.row.lastRunId !== runId ||
        result.row.hasActiveRun === true ||
        isSessionRunStateActive(result.row)
      ) {
        return "blocked";
      }
      if (
        host.chatRunId === runId &&
        host.chatRunLifecycleGeneration === runGeneration &&
        !reconcileChatRunFromSessionRow(host, result.row, { publishRunStatus: false })
      ) {
        return "blocked";
      }
      if (!ownsRecovery()) {
        return "blocked";
      }
      clearPendingQueueItemsForRun(host, runId);
    }
    return matches(host, route, outbox.agentId) && isChatBusy(host)
      ? "blocked"
      : { status: "send", item: accepted };
  } catch (error) {
    if (!isCurrent()) {
      return "blocked";
    }
    const current = readQueuedMessageById(host, item.id);
    if (!current || !sameQueuedDeliveryVersion(current, item)) {
      return "continue";
    }
    const delay =
      error instanceof GatewayProtocolRequestTimeoutError
        ? CHAT_OUTBOX_RETRY_DEFAULT_MS
        : retryableGatewayDelayMs(error);
    if (delay !== null) {
      scheduleRetry(delay);
    } else if (error instanceof GatewayRequestError) {
      const message = formatConnectError(error);
      const retained = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sendState: "failed",
        sendError: message,
      }));
      surfaceChatDeliveryFailure(
        host,
        outbox.sessionKey,
        outbox.agentId,
        retained ? message : chatOfflineQueueStorageError(),
        { routingSessionKey: item.routingSessionKey },
      );
      return retained ? "continue" : "blocked";
    }
    return "blocked";
  } finally {
    observation?.dispose();
  }
}
