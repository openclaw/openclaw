import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  hasValidQueuedRoutingSessionKey,
  unconfirmedChatSend,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutbox } from "../../lib/chat/outbox-store-projection.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import {
  recordingTarget,
  currentRecordingTarget,
  saveRecording,
} from "../../lib/chat/recording-target.ts";
import { isSessionTurnOpen } from "../../lib/session-run-state.ts";
import {
  scopedAgentListParamsForRefreshTarget,
  visibleStoredSessionMatches,
  visibleSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { isUiGlobalSessionKey } from "../../lib/sessions/session-key.ts";
import { generateUUID } from "../../lib/uuid.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import {
  getChatHistoryLoadState,
  reviewedChatRetryMatches,
  setChatError,
} from "./chat-history-state.ts";
import {
  scheduleStoredChatOutboxDrain,
  type QueuedChatSendOptions,
  type StoredChatOutboxReadiness,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS, retryableGatewayDelayMs } from "./chat-outbox-retry.ts";
import { chatOutboxDeliveryTarget } from "./chat-outbox-scopes.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import {
  chatOutboxRequiresIdle,
  parkedChatQueueRows,
  resumeParkedChatQueueItem,
} from "./chat-queue-pause.ts";
import {
  clearPendingQueueItemsForRun,
  readQueuedMessageById,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { retainReconnectReply, settleStoppedReconnectReply } from "./chat-reconnect-reply.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOutboxDrainDependencies, deliverChatQueueItem } from "./chat-send-delivery.ts";
import { canSendVolatileQueueItem, reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import {
  chatSendJoinsRun,
  hasAttemptedChatDelivery,
  queuedChatRejectionState,
  waitForQueuedChatHistory,
} from "./chat-send-queue-state.ts";
import { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import {
  storedChatSendHoldReason,
  chatSendHoldReason,
  chatOfflineQueueStorageError,
  formatChatQueueAdmissionError,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { formatConnectError } from "./connect-error.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { isChatBusy, reconcileChatRunFromSessionRow } from "./run-lifecycle.ts";

function isFailedChatInput(entry: ChatQueueItem): boolean {
  return entry.sendState === "failed" && !entry.attachmentStorageError && !entry.intent;
}

const resetRetryState = (
  host: ChatHost,
  entry: ChatQueueItem,
  sendState: ChatQueueItem["sendState"],
  reviewedSessionId?: string,
  reviewed?: Pick<ChatQueueItem, "sessionId" | "retryLifecycleRevision">,
): ChatQueueItem => {
  const recording = recordingTarget(entry.attachments);
  const renewAdmission =
    !recording && !reviewedSessionId && entry.queueMode !== "steer" && isFailedChatInput(entry);
  const attempted = !renewAdmission && hasAttemptedChatDelivery(entry);
  const retry: ChatQueueItem = {
    ...entry,
    ...(isFailedChatInput(entry)
      ? {
          waitingForInjection: chatSendJoinsRun(
            host,
            entry.sendRunId,
            entry.queueMode === "steer" || (!entry.queueMode && !entry.offlineTarget),
          ),
        }
      : {}),
    sendAttempts: attempted ? entry.sendAttempts : 0,
    sendError: entry.sendState === "failed" ? entry.sendError : undefined,
    sendRequestStartedAtMs: attempted ? entry.sendRequestStartedAtMs : undefined,
    sendRunId: renewAdmission ? generateUUID() : entry.sendRunId,
    sessionId: renewAdmission ? undefined : (entry.sessionId ?? reviewedSessionId),
    ...reviewed,
    ...(recording ? { sessionId: recording.sessionId, savedRecording: undefined } : {}),
    sendState,
  };
  if (renewAdmission && entry.offlineTarget) {
    retry.sessionId = host.currentSessionId ?? entry.sessionId;
    if (host.currentSessionId) {
      retry.offlineTarget = "captured";
      retry.expectedLeafEntryId = resolveDisplayedLeafEntryId(host);
    }
  }
  return retry;
};

export type ChatRetryIntent =
  | { source: "user" }
  | { source: "automatic"; canDispatch: () => boolean };

export async function retryChatDelivery(
  host: ChatHost,
  item: ChatQueueItem,
  review: {
    target: Pick<ChatQueueItem, "sessionId" | "retryLifecycleRevision"> | undefined;
    sessionId: ChatHost["currentSessionId"];
    required: boolean;
    loading: boolean;
  },
  intent: ChatRetryIntent,
) {
  const { id } = item;
  const userInitiated = intent.source === "user";
  const recording = recordingTarget(item.attachments);
  if (item.savedRecording === "local" || (item.savedRecording && !userInitiated)) {
    return;
  }
  if (recording && !host.chatLoading && !currentRecordingTarget(host, recording)) {
    updateQueuedMessage(host, id, (entry) => saveRecording(entry, "local"));
    return;
  }
  const canDispatch = userInitiated ? undefined : intent.canDispatch;
  const retriesFailedDelivery = item.sendState === "failed" && !item.localCommandName;
  const retriesAttempted = hasAttemptedChatDelivery(item);
  const needsReviewedBinding =
    retriesAttempted &&
    !item.sessionId &&
    !item.intent &&
    (item.sendState === "held" || Boolean(item.attachmentStorageError));
  const reviewedSessionId = needsReviewedBinding ? review.sessionId?.trim() : undefined;
  const confirmingHeldRetry =
    item.sendState === "held" &&
    (item.retryLifecycleRevision !== undefined ||
      Boolean(reviewedSessionId) ||
      (retriesAttempted &&
        !item.intent &&
        !item.offlineTarget &&
        !item.attachmentStorageError &&
        review.target?.retryLifecycleRevision != null));
  const manualRetry =
    userInitiated && !item.localCommandName && (isFailedChatInput(item) || confirmingHeldRetry);
  const needsReview =
    manualRetry &&
    (review.target !== undefined ||
      review.required ||
      review.loading ||
      host.chatLoading ||
      item.retryLifecycleRevision !== undefined);
  const reviewed = needsReview
    ? (review.target ??
      (!review.required && (item.offlineTarget || !item.sendRunId) && review.sessionId
        ? { sessionId: review.sessionId, retryLifecycleRevision: null }
        : undefined))
    : undefined;
  if (host.chatLoading && (manualRetry || (retriesFailedDelivery && item.offlineTarget))) {
    const ready = await waitForQueuedChatHistory(host, item, host.sessionKey);
    if (!ready || ready === "storage-failed") {
      return;
    }
  }
  const reviewPaused = reviewed && host.gatewayWorkPaused;
  const visible = host.chatQueue.find((entry) => entry.id === id);
  const clicked =
    item.sendState === "waiting-idle" && !item.sessionId && !retriesAttempted
      ? { ...item, sessionId: visible?.sessionId }
      : item;
  if (
    !visible ||
    unconfirmedChatSend(visible) ||
    (reviewPaused && confirmingHeldRetry) ||
    !sameQueuedDeliveryVersion(visible, clicked) ||
    isQueuedMessageBeingEdited(host, id) ||
    chatProviderReviewRow(host)?.providerReview ||
    (canDispatch && !canDispatch())
  ) {
    return;
  }
  if (
    (needsReview &&
      (!reviewed ||
        (item.sessionId && !reviewed.sessionId) ||
        !reviewedChatRetryMatches(host, reviewed))) ||
    ((confirmingHeldRetry || item.queueMode === "steer") &&
      item.sessionId &&
      item.sessionId !== review.sessionId) ||
    (retriesFailedDelivery && item.offlineTarget && host.currentSessionId !== review.sessionId)
  ) {
    setChatError(host, t("chat.sendErrors.activeLeafChanged"));
    return;
  }
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, item.id);
  if (!located) {
    return;
  }
  if (!hasValidQueuedRoutingSessionKey(item, located.scope)) {
    updateQueuedMessage(host, id, (entry) => ({
      ...entry,
      sendState: "held",
      sendError: t("chat.queue.destinationMismatch"),
    }));
    return;
  }
  const legacyGuardedReplay =
    userInitiated &&
    item.routingSessionKey === undefined &&
    item.sendState === "held" &&
    item.offlineTarget === "guarded" &&
    retriesAttempted &&
    item.sessionId &&
    item.sessionId === host.currentSessionId;
  const matches = legacyGuardedReplay ? visibleStoredSessionMatches : visibleSessionMatches;
  if (!matches(host, item.routingSessionKey ?? located.scope.sessionKey, located.scope.agentId)) {
    if (userInitiated) {
      setChatError(host, t("chat.sendErrors.activeLeafChanged"));
    }
    return;
  }
  if (!userInitiated && parkedChatQueueRows(host, located.scope)?.has(id)) {
    return;
  }
  if (
    needsReviewedBinding &&
    (!visibleStoredSessionMatches(host, located.scope.sessionKey, located.scope.agentId) ||
      (!reviewedSessionId && !reviewed))
  ) {
    return;
  }
  if (!located.durable) {
    const wasVolatile = owner.hasVolatile(host, item.id);
    const admission = {
      ...captureChatOutboxAdmission(host, located.scope.sessionKey, located.scope.agentId),
      scope: located.scope,
    };
    const result = owner.admit(host, admission, item);
    if (result !== "admitted") {
      if (
        result !== "unverified" &&
        wasVolatile &&
        !item.localCommandName &&
        item.sendRunId &&
        (item.sendState === "failed" || item.sendState === "held") &&
        canSendVolatileQueueItem(host, item)
      ) {
        const retry = owner.change(host, id, (entry) =>
          resetRetryState(host, entry, undefined, reviewedSessionId, reviewed),
        );
        if (!retry) {
          setChatError(host, chatOfflineQueueStorageError());
          return;
        }
        if (userInitiated) {
          resumeParkedChatQueueItem(host, located.scope, id);
        }
        await deliverChatQueueItem(host, retry, {
          routingSessionKey: host.sessionKey,
          storageMode: "memory",
          userInitiated,
          canDispatch,
        });
        return;
      }
      setChatError(host, formatChatQueueAdmissionError(result, false));
      return;
    }
  }
  const retry = updateQueuedMessage(host, id, (entry) =>
    resetRetryState(
      host,
      entry,
      reviewPaused ? "failed" : reconnectSafeQueuedSendState(host),
      reviewedSessionId,
      reviewed,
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
  if (userInitiated) {
    resumeParkedChatQueueItem(host, outbox, id);
  }
  const explicitAdmission = retry.queueMode || retriesFailedDelivery || retriesAttempted;
  const options: QueuedChatSendOptions | undefined = explicitAdmission
    ? {
        routingSessionKey: host.sessionKey,
        userInitiated,
        canDispatch,
        ...(retriesFailedDelivery && !retry.offlineTarget ? { allowActiveRunSend: true } : {}),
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
}

export async function reconcileStoredChatOutboxHead(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  client: NonNullable<ChatHost["client"]>,
  ownerIsCurrent: () => boolean,
  scheduleRetry: (delayMs: number) => void,
  ownsDelivery?: () => boolean,
  description?: Promise<ChatHistoryResult["sessionInfo"]>,
): Promise<StoredChatOutboxReadiness> {
  const storageFailed = (): "stop" => {
    if (ownerIsCurrent()) {
      surfaceChatDeliveryFailure(
        host,
        outbox.sessionKey,
        outbox.agentId,
        chatOfflineQueueStorageError(),
        { routingSessionKey: item.routingSessionKey },
      );
    }
    return "stop";
  };
  if (!ownerIsCurrent()) {
    return "stop";
  }
  const { route, reviewedRetry, matches, keysMatch } = chatOutboxDeliveryTarget(outbox, item);
  const holdReason =
    item.routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason;
  const rejectionState = queuedChatRejectionState(item);
  const runId = host.chatRunId;
  const runGeneration = host.chatRunLifecycleGeneration;
  const sessionId = host.currentSessionId;
  const sessions = host.sessions;
  const visible = matches(host, route, outbox.agentId);
  const receiptId = unconfirmedChatSend(item);
  const wait = (delay = CHAT_OUTBOX_RETRY_DEFAULT_MS): "blocked" => {
    scheduleRetry(delay);
    return "blocked";
  };
  if (receiptId && visible && getChatHistoryLoadState(host).phase === "in-flight") {
    return wait();
  }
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
    ownerIsCurrent() &&
    (ownsDelivery?.() ?? true) &&
    !holdReason(host, route, false, outbox.agentId);
  const ownsRecovery = () =>
    isCurrent() &&
    host.sessions === sessions &&
    host.currentSessionId === sessionId &&
    readRecoveryAgentId() === recoveryAgentId &&
    matches(host, route, outbox.agentId);
  try {
    const described = description && visible && !runId ? await description : undefined;
    if (!ownerIsCurrent()) {
      return "stop";
    }
    if (!isCurrent()) {
      return "blocked";
    }
    const verified =
      described?.sessionId &&
      keysMatch(described.key, route) &&
      (!outbox.agentId || !described.agentId || described.agentId === outbox.agentId) &&
      typeof described.hasActiveRun === "boolean"
        ? described
        : undefined;
    const history: ChatHistoryResult = verified
      ? { sessionInfo: verified, sessionId: verified.sessionId }
      : await client.request<ChatHistoryResult>(
          "chat.history",
          {
            sessionKey: route,
            ...(isUiGlobalSessionKey(outbox.sessionKey) && outbox.agentId
              ? { agentId: outbox.agentId }
              : {}),
            limit: 1,
            ...(receiptId ? { inputRunIds: [receiptId] } : {}),
          },
          {
            timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
            ...(receiptId ? { background: true } : {}),
          },
        );
    if (!ownerIsCurrent()) {
      return "stop";
    }
    if (!isCurrent()) {
      return "blocked";
    }
    const current = readQueuedMessageById(host, item.id);
    if (!current || !sameQueuedDeliveryVersion(current, item)) {
      return "continue";
    }
    const row = history.sessionInfo;
    if (receiptId) {
      const receipt = history.inputReceipts?.find((entry) => entry.runId === receiptId);
      const target = row?.sessionId ?? history.sessionId;
      if (
        !receipt ||
        (receipt.state !== "pending" && receipt.state !== "consumed") ||
        host.sessions !== sessions ||
        (visible && !ownsRecovery()) ||
        (row &&
          (!keysMatch(row.key, route) ||
            (outbox.agentId && row.agentId && outbox.agentId !== row.agentId))) ||
        (item.sessionId
          ? target !== item.sessionId ||
            (reviewedRetry && (row?.lifecycleRevision ?? null) !== item.retryLifecycleRevision)
          : !target || (visible && sessionId && target !== sessionId))
      ) {
        return wait();
      }
      if (receipt.state === "pending" && receipt.cancelled) {
        if (visible) {
          settleStoppedReconnectReply(host, new Set([receiptId]));
        }
      } else {
        retainReconnectReply(host, receiptId, outbox, item.routingSessionKey, target);
      }
      return removeQueuedMessage(host, item.id) === "removed" ? "continue" : storageFailed();
    }
    // An offline anchor can vouch for the conversation only while this pane still shows it.
    const targetSessionId =
      row?.sessionId ??
      history.sessionId ??
      (item.offlineTarget && ownsRecovery() && keysMatch(row?.key, route) ? sessionId : undefined);
    const emptyRetry = reviewedRetry && !item.sessionId;
    const recording = recordingTarget(current.attachments);
    if (
      recording &&
      (targetSessionId !== recording.sessionId ||
        (row?.activeLeafEntryId !== undefined && row.activeLeafEntryId !== recording.leaf))
    ) {
      return updateQueuedMessage(host, item.id, (entry) => saveRecording(entry, "local"))
        ? "continue"
        : storageFailed();
    }
    if (
      (emptyRetry && (targetSessionId || row || history.messages?.length !== 0)) ||
      (item.sessionId &&
        (item.sessionId !== targetSessionId ||
          (reviewedRetry &&
            (!row || (row.lifecycleRevision ?? null) !== item.retryLifecycleRevision))))
    ) {
      const error = "The conversation changed. Review this message before retrying.";
      const retained = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sendState: rejectionState,
        sendError: error,
      }));
      if (!retained) {
        return storageFailed();
      }
      if (!ownerIsCurrent()) {
        return "stop";
      }
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, error, {
        routingSessionKey: item.routingSessionKey,
      });
      return "blocked";
    }
    const backgroundRetryLeaf = reviewedRetry ? (row?.activeLeafEntryId ?? null) : undefined;
    if (backgroundRetryLeaf !== undefined && (emptyRetry || !chatOutboxRequiresIdle(item))) {
      return { status: "send", item: current, backgroundRetryLeaf };
    }
    if (!row || row.hasActiveRun === true || isSessionTurnOpen(row)) {
      return "blocked";
    }
    // Carry our accepted binding into the drain's version fence; unrelated writes still invalidate it.
    let accepted = current;
    if (!item.sessionId && targetSessionId) {
      const bound = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sessionId: targetSessionId,
      }));
      if (!bound) {
        return storageFailed();
      }
      accepted = bound;
    }
    if (!ownerIsCurrent()) {
      return "stop";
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
      if (!ownerIsCurrent()) {
        return "stop";
      }
      if (
        !ownsRecovery() ||
        result.status !== "current" ||
        !result.row ||
        result.row.sessionId !== sessionId ||
        result.row.lastRunId !== runId ||
        result.row.hasActiveRun === true ||
        isSessionTurnOpen(result.row)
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
      if (!ownerIsCurrent()) {
        return "stop";
      }
      if (!ownsRecovery()) {
        return "blocked";
      }
      clearPendingQueueItemsForRun(host, runId);
    }
    return matches(host, route, outbox.agentId) && isChatBusy(host)
      ? "blocked"
      : {
          status: "send",
          item: accepted,
          ...(backgroundRetryLeaf !== undefined ? { backgroundRetryLeaf } : {}),
          ...(verified ? { admission: "described" } : {}),
        };
  } catch (error) {
    if (!ownerIsCurrent()) {
      return "stop";
    }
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
    if (receiptId) {
      return wait(delay ?? undefined);
    }
    if (delay !== null) {
      scheduleRetry(delay);
    } else if (error instanceof GatewayRequestError) {
      const message = formatConnectError(error);
      const retained = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sendState: rejectionState,
        sendError: message,
      }));
      if (!retained) {
        return storageFailed();
      }
      if (!ownerIsCurrent()) {
        return "stop";
      }
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, message, {
        routingSessionKey: item.routingSessionKey,
      });
      return "continue";
    }
    return "blocked";
  } finally {
    observation?.dispose();
  }
}
