import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutbox } from "../../lib/chat/outbox-store-projection.ts";
import {
  captureChatOutboxAdmission,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import {
  scopedAgentListParamsForRefreshTarget,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
} from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  getAcceptedChatHistorySession,
  getChatHistoryLoadState,
  setChatError,
} from "./chat-history-state.ts";
import { scheduleStoredChatOutboxDrain, type QueuedChatSendOptions } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { parkedChatQueueRows, resumeParkedChatQueueItem } from "./chat-queue-pause.ts";
import {
  clearPendingQueueItemsForRun,
  readQueuedMessageById,
  updateQueuedMessage,
} from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOutboxDrainDependencies, deliverChatQueueItem } from "./chat-send-delivery.ts";
import { canSendVolatileQueueItem, reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { waitForQueuedChatHistory } from "./chat-send-queue-state.ts";
import {
  chatSendHoldReason,
  chatOfflineQueueStorageError,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { formatConnectError } from "./connect-error.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { isChatBusy, reconcileChatRunFromSessionRow } from "./run-lifecycle.ts";

function hasAttemptedChatDelivery(entry: ChatQueueItem): boolean {
  return Boolean(
    entry.sendRunId &&
    !entry.localCommandName &&
    ((entry.sendAttempts ?? 0) > 0 || entry.sendRequestStartedAtMs !== undefined),
  );
}

function renewsChatAdmission(entry: ChatQueueItem): boolean {
  return (
    entry.sendState === "failed" &&
    !entry.attachmentStorageError &&
    entry.queueMode !== "steer" &&
    !entry.intent
  );
}

const resetRetryState = (
  entry: ChatQueueItem,
  sendState: ChatQueueItem["sendState"],
  reviewedSessionId?: string,
): ChatQueueItem => {
  const renewAdmission = !reviewedSessionId && renewsChatAdmission(entry);
  const attempted = !renewAdmission && hasAttemptedChatDelivery(entry);
  return {
    ...entry,
    sendAttempts: attempted ? entry.sendAttempts : 0,
    sendError: entry.sendState === "failed" ? entry.sendError : undefined,
    sendRequestStartedAtMs: attempted ? entry.sendRequestStartedAtMs : undefined,
    sendRunId: renewAdmission ? generateUUID() : entry.sendRunId,
    sessionId: renewAdmission ? undefined : (entry.sessionId ?? reviewedSessionId),
    sendState,
  };
};

export async function retryChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  review: {
    session: ReturnType<typeof getAcceptedChatHistorySession>;
    required: boolean;
    sessionId: ChatHost["currentSessionId"];
  },
  automatic?: { canDispatch: () => boolean },
) {
  const { id } = item;
  const canDispatch = automatic?.canDispatch;
  const retriesFailedDelivery = item.sendState === "failed" && !item.localCommandName;
  const retriesAttempted = hasAttemptedChatDelivery(item);
  const manualRetry = !automatic && !item.localCommandName && renewsChatAdmission(item);
  const reviewed = manualRetry ? review.session : undefined;
  const retryTargetIsCurrent = reviewed?.lifecycleRevision
    ? (state: ChatHost) => {
        const current = getAcceptedChatHistorySession(state);
        return (
          getChatHistoryLoadState(state).phase !== "failed" &&
          current?.sessionId === reviewed.sessionId &&
          current?.lifecycleRevision === reviewed.lifecycleRevision
        );
      }
    : undefined;
  if (manualRetry && (review.required || host.chatLoading)) {
    const history = waitForQueuedChatHistory(host, item, host.sessionKey);
    if (history && !(await history)) {
      return;
    }
    if (!retryTargetIsCurrent?.(host)) {
      setChatError(host, t("chat.sendErrors.activeLeafChanged"));
      return;
    }
  }
  const visible = host.chatQueue.find((entry) => entry.id === id);
  if (
    !visible ||
    !sameQueuedDeliveryVersion(visible, item) ||
    isQueuedMessageBeingEdited(host, id)
  ) {
    return;
  }
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, id);
  if (
    !located ||
    !visibleSessionMatches(host, located.scope.sessionKey, located.scope.agentId) ||
    chatProviderReviewRow(host)?.providerReview ||
    (automatic && (!automatic.canDispatch() || parkedChatQueueRows(host, located.scope)?.has(id)))
  ) {
    return;
  }
  const needsReviewedBinding =
    retriesAttempted &&
    !item.sessionId &&
    !item.intent &&
    (item.sendState === "held" || Boolean(item.attachmentStorageError));
  const reviewedSessionId = needsReviewedBinding ? review.sessionId?.trim() : undefined;
  if (needsReviewedBinding && !reviewedSessionId) {
    return;
  }
  if (!located.durable) {
    const wasVolatile = owner.hasVolatile(host, id);
    const admission = {
      ...captureChatOutboxAdmission(host, located.scope.sessionKey, located.scope.agentId),
      scope: located.scope,
    };
    if (owner.admit(host, admission, item) !== "admitted") {
      if (
        wasVolatile &&
        !item.localCommandName &&
        item.sendRunId &&
        (item.sendState === "failed" || item.sendState === "held") &&
        canSendVolatileQueueItem(host, item)
      ) {
        const retry = owner.change(host, id, (entry) =>
          resetRetryState(entry, undefined, reviewedSessionId),
        );
        if (!retry) {
          setChatError(host, chatOfflineQueueStorageError());
          return;
        }
        if (!automatic) {
          resumeParkedChatQueueItem(host, located.scope, id);
        }
        await deliverChatQueueItem(host, retry, {
          routingSessionKey: retry.sessionKey ?? host.sessionKey,
          storageMode: "memory",
          canDispatch,
          retryTargetIsCurrent,
        });
        return;
      }
      setChatError(host, chatOfflineQueueStorageError());
      return;
    }
  }
  const retry = updateQueuedMessage(host, id, (entry) =>
    resetRetryState(
      entry,
      retryTargetIsCurrent ? "failed" : reconnectSafeQueuedSendState(host),
      reviewedSessionId,
    ),
  );
  if (!retry) {
    setChatError(host, chatOfflineQueueStorageError());
    return;
  }
  const retried = owner.locate(host, retry.id);
  if (!retried?.durable) {
    setChatError(host, chatOfflineQueueStorageError());
    return;
  }
  const outbox = retried.scope;
  if (!automatic) {
    resumeParkedChatQueueItem(host, outbox, id);
  }
  const explicitAdmission = retry.queueMode || retriesFailedDelivery || retriesAttempted;
  const options: QueuedChatSendOptions | undefined = explicitAdmission
    ? {
        routingSessionKey: host.sessionKey,
        canDispatch,
        retryTargetIsCurrent,
        ...(retriesFailedDelivery ? { allowActiveRunSend: true } : {}),
      }
    : undefined;
  const drain = scheduleStoredChatOutboxDrain(
    host,
    outbox,
    chatOutboxDrainDependencies,
    explicitAdmission ? retry.id : undefined,
    options,
  );
  if (host.chatSending && host.chatSendingScopeKey === storedChatOutboxScopeKey(outbox)) {
    void drain;
    return;
  }
  await drain;
  if (!host.chatRunId) {
    void flushChatQueueForEvent(host);
  }
}

export async function reconcileStoredChatOutboxHead(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  client: NonNullable<ChatHost["client"]>,
  connectionEpoch: number | undefined,
  scheduleRetry: (delayMs: number) => void,
  reconcileActiveRun = false,
): Promise<"blocked" | "continue" | "send"> {
  if (item.sendAttempts || item.sendRequestStartedAtMs !== undefined || item.queueMode) {
    return "send";
  }
  if (!reconcileActiveRun) {
    const row =
      !isUiGlobalSessionKey(outbox.sessionKey) || host.sessions.state.agentId === outbox.agentId
        ? host.sessions.state.result?.sessions.find((session) =>
            areUiSessionKeysEquivalent(session.key, outbox.sessionKey),
          )
        : undefined;
    if (row && isSessionRunStateActive(row)) {
      return "blocked";
    }
  }
  const runId = host.chatRunId;
  const runGeneration = host.chatRunLifecycleGeneration;
  const sessionId = host.currentSessionId;
  const sessions = host.sessions;
  const visible = visibleSessionMatches(host, outbox.sessionKey, outbox.agentId);
  const readRecoveryAgentId = () => {
    if (outbox.agentId || isUiGlobalSessionKey(outbox.sessionKey)) {
      return outbox.agentId;
    }
    const held = sessionId
      ? host.sessionsResult?.sessions.find(
          (row) =>
            row.sessionId === sessionId && areUiSessionKeysEquivalent(row.key, outbox.sessionKey),
        )
      : undefined;
    return scopedAgentListParamsForRefreshTarget(host, {
      sessionKey: outbox.sessionKey,
      agentId: held?.agentId ?? (held ? (host.sessionsResultAgentId ?? undefined) : undefined),
    }).agentId;
  };
  const recoveryAgentId = readRecoveryAgentId();
  const observation =
    visible && runId && sessionId && recoveryAgentId
      ? sessions.observeRow({ key: outbox.sessionKey, agentId: recoveryAgentId }, () => {})
      : undefined;
  const reconcile = observation?.captureReconcile();
  const isCurrent = () =>
    host.client === client &&
    host.connectionEpoch === connectionEpoch &&
    host.connected &&
    !chatSendHoldReason(host, outbox.sessionKey, false, outbox.agentId);
  const ownsRecovery = () =>
    isCurrent() &&
    host.sessions === sessions &&
    host.currentSessionId === sessionId &&
    readRecoveryAgentId() === recoveryAgentId &&
    visibleSessionMatches(host, outbox.sessionKey, outbox.agentId);
  try {
    const history = await client.request<ChatHistoryResult>(
      "chat.history",
      {
        sessionKey: outbox.sessionKey,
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
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, error);
      return "blocked";
    }
    if (!row || row.hasActiveRun === true || isSessionRunStateActive(row)) {
      return "blocked";
    }
    const targetSessionId = row.sessionId ?? history.sessionId;
    if (
      !item.sessionId &&
      targetSessionId &&
      !updateQueuedMessage(host, item.id, (entry) => ({ ...entry, sessionId: targetSessionId }))
    ) {
      surfaceChatDeliveryFailure(
        host,
        outbox.sessionKey,
        outbox.agentId,
        chatOfflineQueueStorageError(),
      );
      return "blocked";
    }
    if (
      reconcile &&
      runId &&
      row.lastRunId === runId &&
      row.sessionId === sessionId &&
      ownsRecovery() &&
      host.chatRunId === runId &&
      host.chatRunLifecycleGeneration === runGeneration &&
      visibleSessionMatches(host, outbox.sessionKey, outbox.agentId)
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
    return visibleSessionMatches(host, outbox.sessionKey, outbox.agentId) && isChatBusy(host)
      ? "blocked"
      : "send";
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
      );
      return retained ? "continue" : "blocked";
    }
    return "blocked";
  } finally {
    observation?.dispose();
  }
}
