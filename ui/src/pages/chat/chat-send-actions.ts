import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import {
  chatQueueMovableSegments,
  compareChatQueueOrder,
  isMovableChatQueueItem,
  reorderChatQueueItems,
} from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import {
  visibleSessionMatches,
  visibleStoredSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import type { QueuedChatSendOptions } from "./chat-outbox-drain.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import { getChatPendingInputs, requestPendingInputPage } from "./chat-pending-inputs.ts";
import { isQueuedSendInlineState } from "./chat-progress.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import {
  parkedChatQueueRows,
  resumeParkedChatQueueItem,
  setChatQueuePaused,
} from "./chat-queue-pause.ts";
import {
  locateVisibleQueuedMessage,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { canSendVolatileQueueItem, reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { waitForQueuedChatHistory } from "./chat-send-queue-state.ts";
import { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import {
  chatOfflineQueueStorageError,
  formatChatQueueAdmissionError,
} from "./chat-send-support.ts";
import {
  isQueuedMessageBeingEdited,
  QUEUED_MESSAGE_RETRY_CONFLICT_ERROR,
  QUEUED_MESSAGE_REORDER_CONFLICT_ERROR,
  QUEUED_MESSAGE_STEER_CONFLICT_ERROR,
} from "./queued-message-edit.ts";

export { flushChatQueueForEvent, resumeStoredChatOutboxes } from "./chat-outbox-resume.ts";

registerChatGoalsEnglish();

function hasAttemptedChatDelivery(entry: ChatQueueItem): boolean {
  return Boolean(
    entry.sendRunId &&
    !entry.localCommandName &&
    ((entry.sendAttempts ?? 0) > 0 || entry.sendRequestStartedAtMs !== undefined),
  );
}

const resetRetryState = (
  host: ChatHost,
  entry: ChatQueueItem,
  sendState: ChatQueueItem["sendState"],
  reviewedSessionId?: string,
): ChatQueueItem => {
  const renewAdmission =
    !reviewedSessionId &&
    entry.sendState === "failed" &&
    !entry.attachmentStorageError &&
    entry.queueMode !== "steer" &&
    !entry.intent;
  const attempted = !renewAdmission && hasAttemptedChatDelivery(entry);
  const retry: ChatQueueItem = {
    ...entry,
    sendAttempts: attempted ? entry.sendAttempts : 0,
    sendError: entry.sendState === "failed" ? entry.sendError : undefined,
    sendRequestStartedAtMs: attempted ? entry.sendRequestStartedAtMs : undefined,
    sendRunId: renewAdmission ? generateUUID() : entry.sendRunId,
    sessionId: renewAdmission ? undefined : (entry.sessionId ?? reviewedSessionId),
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

export async function steerQueuedChatMessage(host: ChatHost, id: string): Promise<void> {
  if (chatProviderReviewRow(host)?.providerReview || isInitialChatHistoryUnavailable(host)) {
    return;
  }
  if (id.startsWith("pending-input:")) {
    const view = getChatPendingInputs(host);
    const inputId = id.slice("pending-input:".length);
    const input = view?.queuedInputs.find(
      (item) => item.id === inputId && item.queued && item.state === "queued",
    );
    if (
      !host.connected ||
      !host.client ||
      !view?.sessionId ||
      !input?.runId ||
      view.cancelling?.has(inputId)
    ) {
      return;
    }
    setChatError(host, null);
    const current = captureChatConnectionOwner(host, false);
    const client = host.client;
    const result = await client
      .request("chat.steerNow", {
        sessionKey: view.sessionKey,
        agentId: view.agentId,
        sessionId: view.sessionId,
        runId: input.runId,
        retryQueued: true,
      })
      .catch(() => undefined);
    if (!current() || getChatPendingInputs(host) !== view) {
      return;
    }
    if (!result && !client.connected) {
      setChatError(host, t("chat.pendingInputs.steerUnconfirmed"));
      return;
    }
    await requestPendingInputPage(host, view.before, "refresh");
    return;
  }
  const source = locateVisibleQueuedMessage(host, id);
  if (!source || !hasValidQueuedRoutingSessionKey(source.item, source.scope)) {
    return;
  }
  if (source.item.intent) {
    setChatError(host, t("chat.goals.admissionImmutable"));
    return;
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_STEER_CONFLICT_ERROR);
    return;
  }
  const item = updateQueuedMessage(host, id, (entry) => ({ ...entry, queueMode: "steer" }));
  if (!item) {
    setChatError(host, chatOfflineQueueStorageError());
    return;
  }
  await retryQueuedChatMessage(host, id, { source: "user" });
}

type ChatQueueMoveResult = "moved" | "rejected" | "noop";

export function resumeChatQueue(host: ChatHost): void {
  setChatQueuePaused(host, false);
  void flushChatQueueForEvent(host);
}

export function clearChatQueue(host: ChatHost): void {
  const parked = parkedChatQueueRows(host);
  for (const item of host.chatQueue) {
    if (
      parked?.has(item.id) &&
      !isQueuedSendInlineState(item) &&
      !isQueuedMessageBeingEdited(host, item.id) &&
      removeQueuedMessage(host, item.id, { discard: true }) === "rejected"
    ) {
      setChatError(host, chatOfflineQueueStorageError());
    }
  }
}

export function moveQueuedChatMessage(
  host: ChatHost,
  id: string,
  targetId: string,
): ChatQueueMoveResult {
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, id);
  if (!located || !isMovableChatQueueItem(located.item)) {
    return "noop";
  }
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_REORDER_CONFLICT_ERROR);
    return "rejected";
  }
  const snapshot = owner.snapshot(host, located.scope);
  // Foreground reorder uses its rendered membership; inactive captured scopes retain their own queue.
  const scope = chatOutboxItemMatchesPane(host, located.scope, located.item)
    ? snapshot.filter((item) => chatOutboxItemMatchesPane(host, located.scope, item))
    : snapshot;
  const offeredSegment = chatQueueMovableSegments(scope).find((rows) =>
    rows.some((row) => row.id === id),
  );
  const fromIndex = offeredSegment?.findIndex((row) => row.id === id) ?? -1;
  const requestedIndex = offeredSegment?.findIndex((row) => row.id === targetId) ?? -1;
  if (fromIndex < 0 || requestedIndex < 0 || fromIndex === requestedIndex) {
    return "noop";
  }
  const crossedPeerEdit = offeredSegment!
    .slice(Math.min(fromIndex, requestedIndex), Math.max(fromIndex, requestedIndex) + 1)
    .some((row) => isQueuedMessageBeingEdited(host, row.id));
  if (crossedPeerEdit) {
    setChatError(host, QUEUED_MESSAGE_REORDER_CONFLICT_ERROR);
    return "rejected";
  }
  const segment = chatQueueMovableSegments(
    offeredSegment!,
    (row) => !isQueuedMessageBeingEdited(host, row.id),
  ).find((rows) => rows.some((row) => row.id === id));
  const segmentTargetIndex = segment?.findIndex((row) => row.id === targetId) ?? -1;
  const moves = reorderChatQueueItems(segment ?? [], id, segmentTargetIndex);
  if (moves.length === 0) {
    return "noop";
  }
  const movedById = new Map(moves.map((item) => [item.id, item]));
  const segmentIds = new Set(segment!.map((item) => item.id));
  const reordered = scope
    .map((item) => movedById.get(item.id) ?? item)
    .toSorted(compareChatQueueOrder);
  if (reordered.some((item, index) => !segmentIds.has(item.id) && scope[index]?.id !== item.id)) {
    return "noop";
  }
  const applied = chatOutboxOwner(host).update(
    host,
    moves.map((moved) => ({
      id: moved.id,
      update: (entry: ChatQueueItem) => ({ ...entry, orderKey: moved.orderKey }),
    })),
  );
  if (applied === null) {
    setChatError(host, chatOfflineQueueStorageError());
    return "rejected";
  }
  for (const key of ["lastError", "chatError"] as const) {
    if (host[key] === QUEUED_MESSAGE_REORDER_CONFLICT_ERROR) {
      host[key] = null;
    }
  }
  return "moved";
}

export async function retryQueuedChatMessage(
  host: ChatHost,
  id: string,
  intent: { source: "user" } | { source: "automatic"; canDispatch: () => boolean },
) {
  const userInitiated = intent.source === "user";
  const canDispatch = userInitiated ? undefined : intent.canDispatch;
  if (
    chatProviderReviewRow(host)?.providerReview ||
    isInitialChatHistoryUnavailable(host) ||
    (canDispatch && !canDispatch())
  ) {
    return;
  }
  const item = host.chatQueue.find((entry) => entry.id === id);
  if (isExpiredIncognitoSession(host, item?.sessionKey ?? host.sessionKey)) {
    return;
  }
  const retriesFailedDelivery = item?.sendState === "failed" && !item.localCommandName;
  const retriesAttempted = item !== undefined && hasAttemptedChatDelivery(item);
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_RETRY_CONFLICT_ERROR);
    return;
  }
  if (
    !item ||
    item.pendingRunId ||
    item.sendState === "executing-command" ||
    item.sendState === "submitting" ||
    item.sendState === "sending" ||
    item.sendState === "waiting-model"
  ) {
    return;
  }
  if (item.offlineTarget === "guarded" && item.retryAbortedAttempt) {
    const owner = chatOutboxOwner(host);
    const located = owner.locate(host, id);
    if (
      !userInitiated ||
      !located?.durable ||
      !item.sendRunId ||
      item.sendState !== "held" ||
      item.queueMode
    ) {
      return;
    }
    const decision = owner.admissions.beginRequest(host, located.scope, item.sendRunId);
    const connected = captureChatConnectionOwner(host);
    const current = () =>
      connected() &&
      !decision.signal.aborted &&
      chatOutboxOwner(host) === owner &&
      host.currentSessionId === item.sessionId &&
      visibleSessionMatches(host, located.scope.sessionKey, located.scope.agentId);
    try {
      if (
        !current() ||
        (host.chatLoading && !(await waitForQueuedChatHistory(host, item, host.sessionKey)))
      ) {
        return;
      }
      const { scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies } =
        await retryControlUiImport(() => import("./chat-send-delivery.runtime.ts"));
      const latest = owner.locate(host, id);
      if (!current() || !latest?.durable || !sameQueuedDeliveryVersion(latest.item, item)) {
        return;
      }
      await scheduleStoredChatOutboxDrain(host, located.scope, chatOutboxDrainDependencies, id, {
        routingSessionKey: host.sessionKey,
        canDispatch: current,
        retryAbortedAttempt: item.retryAbortedAttempt,
      });
    } finally {
      decision.release();
    }
    return;
  }
  if (retriesFailedDelivery && item.offlineTarget && host.chatLoading) {
    const sessionAtClick = host.currentSessionId;
    if (
      !(await waitForQueuedChatHistory(host, item, host.sessionKey)) ||
      host.currentSessionId !== sessionAtClick
    ) {
      return;
    }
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
  if (
    item.routingSessionKey !== undefined &&
    !visibleSessionMatches(host, item.routingSessionKey, located.scope.agentId)
  ) {
    return;
  }
  if (!userInitiated && parkedChatQueueRows(host, located.scope)?.has(id)) {
    return;
  }
  const needsReviewedBinding =
    retriesAttempted &&
    !item.sessionId &&
    !item.intent &&
    (item.sendState === "held" || Boolean(item.attachmentStorageError));
  const reviewedSessionId =
    needsReviewedBinding &&
    visibleStoredSessionMatches(host, located.scope.sessionKey, located.scope.agentId)
      ? host.currentSessionId?.trim()
      : undefined;
  if (needsReviewedBinding && !reviewedSessionId) {
    return;
  }
  if (!located.durable) {
    const wasVolatile = chatOutboxOwner(host).hasVolatile(host, item.id);
    const admission = {
      ...captureChatOutboxAdmission(host, located.scope.sessionKey, located.scope.agentId),
      scope: located.scope,
    };
    const result = chatOutboxOwner(host).admit(host, admission, item);
    if (result !== "admitted") {
      if (
        result !== "unverified" &&
        wasVolatile &&
        !item.localCommandName &&
        item.sendRunId &&
        (item.sendState === "failed" || item.sendState === "held") &&
        canSendVolatileQueueItem(host, item)
      ) {
        const retry = chatOutboxOwner(host).change(host, id, (entry) =>
          resetRetryState(host, entry, undefined, reviewedSessionId),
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
          canDispatch,
        });
        return;
      }
      setChatError(host, formatChatQueueAdmissionError(result, false));
      return;
    }
  }
  const retry = updateQueuedMessage(host, id, (entry) =>
    resetRetryState(host, entry, reconnectSafeQueuedSendState(host), reviewedSessionId),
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
        canDispatch,
        ...(retriesFailedDelivery && !retry.offlineTarget ? { allowActiveRunSend: true } : {}),
      }
    : undefined;
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { scheduleStoredChatOutboxDrain, chatOutboxDrainDependencies } = await retryControlUiImport(
    () => import("./chat-send-delivery.runtime.ts"),
  );
  if (!connectionIsCurrent() || (canDispatch && !canDispatch())) {
    return;
  }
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
