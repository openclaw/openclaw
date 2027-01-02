import {
  DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS,
  GatewayProtocolRequestTimeoutError,
} from "@openclaw/gateway-client/browser";
import {
  isGatewayRestartUnavailableError,
  isGatewaySuspendUnavailableError,
} from "../../../../packages/gateway-protocol/src/restart-unavailable.ts";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  offlineQueueMode,
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import type { StoredChatOutbox } from "../../lib/chat/outbox-store-projection.ts";
import {
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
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
  getAcceptedChatRevision,
  isChatSessionProvenAbsent,
  setChatError,
} from "./chat-history-state.ts";
import {
  scheduleStoredChatOutboxDrain,
  type QueuedChatSendOptions,
  type StoredChatOutboxReadiness,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  CHAT_OUTBOX_RETRY_DEFAULT_MS,
  retryableGatewayDelayMs,
} from "./chat-outbox-retry-delay.ts";
import { consumeChatOutboxRetry } from "./chat-outbox-retry.ts";
import { chatOutboxDeliveryTarget } from "./chat-outbox-scopes.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import {
  chatOutboxRequiresIdle,
  isChatQueueItemPaused,
  resumeParkedChatQueueItem,
} from "./chat-queue-pause.ts";
import {
  clearPendingQueueItemsForRun,
  readQueuedMessageById,
  updateQueuedMessage,
} from "./chat-queue.ts";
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

const REFUSAL_RETRY_LIMIT = 120;
const refusals = new WeakMap<GatewayBrowserClient, Map<string, { id: string; count: number }>>();

function refusalRetriesSpent(client: GatewayBrowserClient, key: string, id: string): boolean {
  const scopes = refusals.get(client) ?? new Map<string, { id: string; count: number }>();
  refusals.set(client, scopes);
  const previous = scopes.get(key);
  const count = previous?.id === id ? previous.count + 1 : 1;
  if (count > REFUSAL_RETRY_LIMIT) {
    scopes.delete(key);
    return true;
  }
  scopes.set(key, { id, count });
  return false;
}

function restartRefusalRetry(host: ChatHost, outbox: StoredChatOutboxScope, item: ChatQueueItem) {
  if (host.client && item.sendState === "waiting-reconnect") {
    const key = storedChatOutboxScopeKey(outbox);
    consumeChatOutboxRetry(host, key, true, item.id);
    refusals.get(host.client)?.delete(key);
  }
}

function isFailedChatInput(entry: ChatQueueItem): boolean {
  return entry.sendState === "failed" && !entry.attachmentStorageError && !entry.intent;
}

function reviewedLeafEntryId(host: ChatHost): string | null | undefined {
  if (host.currentSessionId) {
    return resolveDisplayedLeafEntryId(host);
  }
  return isChatSessionProvenAbsent(host) && !host.chatMessages.length ? null : undefined;
}

const resetRetryState = (
  host: ChatHost,
  entry: ChatQueueItem,
  sendState: ChatQueueItem["sendState"],
  reviewedSessionId?: string,
  reviewed = false,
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
    admissionPending: undefined,
    sendError: entry.sendState === "failed" ? entry.sendError : undefined,
    sendRequestStartedAtMs: attempted ? entry.sendRequestStartedAtMs : undefined,
    sendRunId: renewAdmission ? generateUUID() : entry.sendRunId,
    sessionId: renewAdmission ? undefined : (entry.sessionId ?? reviewedSessionId),
    paused: undefined,
    ...(recording ? { sessionId: recording.sessionId, savedRecording: undefined } : {}),
    sendState,
  };
  if (reviewed || (renewAdmission && entry.offlineTarget)) {
    retry.sessionId = host.currentSessionId ?? entry.sessionId;
    retry.offlineTarget = host.currentSessionId ? "captured" : entry.offlineTarget;
    retry.expectedLeafEntryId = reviewedLeafEntryId(host);
    retry.routingSessionKey = entry.routingSessionKey ?? host.sessionKey;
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
    sessionId: ChatHost["currentSessionId"];
    lifecycleRevision: string | null | undefined;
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
    (Boolean(reviewedSessionId) ||
      (retriesAttempted && !item.intent && !item.attachmentStorageError));
  const manualRetry =
    userInitiated && !item.localCommandName && (isFailedChatInput(item) || confirmingHeldRetry);
  const arrived =
    item.sendRunId !== undefined &&
    chatOutboxOwner(host).savedInputs.get(item.id)?.item.sendRunId === item.sendRunId;
  const reviewed = manualRetry && !recording && !arrived && item.queueMode !== "steer";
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
    (reviewPaused && confirmingHeldRetry) ||
    !sameQueuedDeliveryVersion(visible, clicked) ||
    isQueuedMessageBeingEdited(host, id) ||
    chatProviderReviewRow(host)?.providerReview ||
    (canDispatch && !canDispatch())
  ) {
    return;
  }
  const resetSinceClick =
    manualRetry &&
    review.required &&
    review.sessionId &&
    (review.lifecycleRevision === undefined ||
      getAcceptedChatRevision(host) !== review.lifecycleRevision);
  if (
    resetSinceClick ||
    (reviewed &&
      (host.currentSessionId !== review.sessionId ||
        (!host.currentSessionId &&
          (item.sessionId ||
            ((review.required || confirmingHeldRetry) && reviewedLeafEntryId(host) !== null))))) ||
    ((confirmingHeldRetry || item.queueMode === "steer") &&
      item.sessionId &&
      item.sessionId !== review.sessionId) ||
    (retriesFailedDelivery && item.offlineTarget && host.currentSessionId !== review.sessionId)
  ) {
    setChatError(host, t("chat.sendErrors.activeLeafChanged"));
    return;
  }
  const { sessionKey } = host;
  const reviewIsCurrent =
    manualRetry &&
    review.sessionId &&
    review.lifecycleRevision !== undefined &&
    (item.queueMode === "steer" || reviewedLeafEntryId(host) === null)
      ? () =>
          host.sessionKey !== sessionKey ||
          (host.currentSessionId === review.sessionId &&
            getAcceptedChatRevision(host) === review.lifecycleRevision)
      : undefined;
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
  const interruptedOffline =
    userInitiated &&
    item.routingSessionKey === undefined &&
    item.sendState === "held" &&
    item.offlineTarget &&
    retriesAttempted &&
    item.sessionId &&
    item.sessionId === host.currentSessionId;
  const matches = interruptedOffline ? visibleStoredSessionMatches : visibleSessionMatches;
  if (!matches(host, item.routingSessionKey ?? located.scope.sessionKey, located.scope.agentId)) {
    if (userInitiated) {
      setChatError(host, t("chat.sendErrors.activeLeafChanged"));
    }
    return;
  }
  if (!userInitiated && isChatQueueItemPaused(host, located.scope, item)) {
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
        (item.sendState === "failed" ||
          item.sendState === "held" ||
          (item.sendState === "waiting-reconnect" && !retriesAttempted)) &&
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
          restartRefusalRetry(host, located.scope, item);
        }
        await deliverChatQueueItem(host, retry, {
          routingSessionKey: host.sessionKey,
          storageMode: "memory",
          userInitiated,
          canDispatch,
          reviewIsCurrent,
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
    restartRefusalRetry(host, outbox, item);
  }
  const explicitAdmission = retry.queueMode || retriesFailedDelivery || retriesAttempted;
  const options: QueuedChatSendOptions | undefined = explicitAdmission
    ? {
        routingSessionKey: host.sessionKey,
        userInitiated,
        canDispatch,
        reviewIsCurrent,
        ...(retriesFailedDelivery && !item.offlineTarget
          ? { allowActiveRunSend: true, omitQueueMode: !item.queueMode }
          : {}),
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
  const refused =
    item.sendState === "waiting-reconnect" && !item.sendAttempts ? item.sendError : undefined;
  if (refused && refusalRetriesSpent(client, storedChatOutboxScopeKey(outbox), item.id)) {
    if (!updateQueuedMessage(host, item.id, (entry) => ({ ...entry, sendState: "held" }))) {
      return storageFailed();
    }
    surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, refused, {
      routingSessionKey: item.routingSessionKey,
      inline: true,
    });
    return "blocked";
  }
  if (!chatOutboxRequiresIdle(item) && !recordingTarget(item.attachments)) {
    return { status: "send", item };
  }
  const { route, matches, keysMatch } = chatOutboxDeliveryTarget(outbox, item);
  const holdReason =
    item.routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason;
  const rejectionState = queuedChatRejectionState(item);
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
    // An offline anchor can vouch for the conversation only while this pane still shows it.
    const targetSessionId =
      row?.sessionId ??
      history.sessionId ??
      (item.offlineTarget && ownsRecovery() && keysMatch(row?.key, route) ? sessionId : undefined);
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
    const confirmedEmpty = !item.sessionId && item.expectedLeafEntryId === null;
    if (
      (confirmedEmpty && (targetSessionId || row || history.messages?.length !== 0)) ||
      (item.sessionId && item.sessionId !== targetSessionId)
    ) {
      const error = t("chat.sendErrors.conversationChanged");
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
    if (confirmedEmpty || (row && !chatOutboxRequiresIdle(item))) {
      return { status: "send", item: current };
    }
    if (!row || row.hasActiveRun === true || isSessionTurnOpen(row)) {
      return "blocked";
    }
    // Carry our accepted binding into the drain's version fence; unrelated writes still invalidate it.
    let accepted = current;
    const captures = !visible && !item.offlineTarget && !item.localCommandName;
    if (targetSessionId && (!item.sessionId || captures)) {
      const bound = updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sessionId: targetSessionId,
        ...(captures
          ? {
              offlineTarget: "captured" as const,
              queueMode: entry.intent
                ? undefined
                : (entry.queueMode ?? offlineQueueMode(entry.text)),
              expectedLeafEntryId:
                entry.expectedLeafEntryId === undefined
                  ? (row.activeLeafEntryId ?? null)
                  : entry.expectedLeafEntryId,
            }
          : {}),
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
    if (delay !== null) {
      const refusal =
        error instanceof GatewayRequestError &&
        !isGatewayRestartUnavailableError(error) &&
        !isGatewaySuspendUnavailableError(error);
      if (refusal || refused) {
        updateQueuedMessage(host, item.id, (entry) => ({
          ...entry,
          sendState: "waiting-reconnect",
          sendError: refusal ? formatConnectError(error) : undefined,
        }));
      }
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
