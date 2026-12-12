import { retryControlUiImport } from "../../app/stale-chunk-reload.ts";
import { t } from "../../i18n/index.ts";
import { registerChatGoalsEnglish } from "../../i18n/locales/en-chat-goals.ts";
import {
  canSteerChatAttachments,
  chatQueueMovableSegments,
  compareChatQueueOrder,
  isMovableChatQueueItem,
  reorderChatQueueItems,
} from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store-scope.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { requestChatAbort } from "./chat-abort-request.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type { QueuedChatSendOptions } from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { flushChatQueueForEvent } from "./chat-outbox-resume.ts";
import { getChatPendingInputs, mutateChatPendingInput } from "./chat-pending-inputs.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import { readQueuedMessageById, removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { deliverChatQueueItem } from "./chat-send-delivery.ts";
import { canSendVolatileQueueItem, reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import type { ChatHistoryHost } from "./chat-state-contract.ts";
import { isIncognitoComposerScope } from "./composer-persistence-state.ts";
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
  // An ID-less post-clear review barrier has no transport attempt to preserve.
  const attempted = !renewAdmission && hasAttemptedChatDelivery(entry);
  return {
    ...entry,
    // Local payload failure cannot erase an uncertain transport attempt. Keep its
    // identity until the explicitly admitted retry actually reaches transport.
    sendAttempts: attempted ? entry.sendAttempts : 0,
    // A failed delivery keeps its diagnostic while an explicit retry waits for
    // run admission; the transcript uses it to retain the same optimistic row.
    sendError: entry.sendState === "failed" ? entry.sendError : undefined,
    sendRequestStartedAtMs: attempted ? entry.sendRequestStartedAtMs : undefined,
    sendRunId: renewAdmission ? generateUUID() : entry.sendRunId,
    sessionId: renewAdmission ? undefined : (entry.sessionId ?? reviewedSessionId),
    sendState,
  };
};

export function cancelPendingQueuedChatInput(state: ChatHistoryHost, id: string): boolean {
  const view = getChatPendingInputs(state);
  const cancelled = view?.page.items.find(
    (item) =>
      `pending-input:${item.id}` === id &&
      item.state === "cancelled" &&
      item.endCause === "revoked",
  );
  if (cancelled) {
    void mutateChatPendingInput(state, { kind: "dismiss", inputId: cancelled.id });
    return true;
  }
  const input = view?.queuedInputs.find(
    (item) => `pending-input:${item.id}` === id && item.queued && item.state === "queued",
  );
  const client = state.client;
  if (!view || !input?.runId) {
    return false;
  }
  if (!client || !state.connected || view.cancelling?.has(input.id)) {
    return true;
  }
  const cancelling = (view.cancelling ??= new Set());
  cancelling.add(input.id);
  chatRunPresentation(state).publish();
  const connectionIsCurrent = captureChatConnectionOwner(state);
  const current = () => getChatPendingInputs(state) === view && connectionIsCurrent();
  void requestChatAbort(client, {
    sessionKey: view.sessionKey,
    agentId: view.agentId,
    runId: input.runId,
    ...(isIncognitoComposerScope(state, view) ? {} : { discardPendingInput: true }),
  })
    .then(async (result) => {
      if (!current()) {
        return;
      }
      if (!result.ok) {
        state.chatError = formatUiError(result.error);
        return;
      }
      await loadChatHistory(state, { supersedeInFlight: true });
    })
    .finally(() => {
      cancelling.delete(input.id);
      if (getChatPendingInputs(state) === view) {
        chatRunPresentation(state).publish();
      }
    });
  return true;
}

export async function steerQueuedChatMessage(host: ChatHost, id: string): Promise<void> {
  if (id.startsWith("pending-input:")) {
    return mutateChatPendingInput(host, {
      kind: "steer-queued",
      inputId: id.slice("pending-input:".length),
    });
  }
  if (chatProviderReviewRow(host)?.providerReview || isInitialChatHistoryUnavailable(host)) {
    return;
  }
  const queued = readQueuedMessageById(host, id);
  if (!canSteerChatAttachments(queued?.attachments)) {
    return;
  }
  if (queued?.intent) {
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
  await retryQueuedChatMessage(host, id);
}

/**
 * Moves a queued row to the target row's position in its own movable segment. A locked row
 * ends that segment, so the move can never carry a message past work the drain
 * is still waiting on. Every changed row commits as one durable unit, so a
 * storage failure mid-permutation leaves the prior order intact instead of a
 * partially reshuffled queue.
 */
type ChatQueueMoveResult = "moved" | "rejected" | "noop";

/** Resume after Stop: the head row sends now, or after a run the user started meanwhile. */
export function resumeChatQueue(host: ChatHost): void {
  setChatQueuePaused(host, false);
  void flushChatQueueForEvent(host);
}

/** Discards the rows Stop parked; an open row edit keeps its source and draft. */
export function clearChatQueue(host: ChatHost): void {
  const parked = parkedChatQueueRows(host);
  for (const item of host.chatQueue) {
    if (
      parked?.has(item.id) &&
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
  const scope = owner.snapshot(host, located.scope);
  // Stable targets survive display filtering and intervening queue changes.
  // Inspect edits before splitting so crossing a peer's edit remains a visible conflict.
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
  // Expanding equal positions must not carry a row across a locked neighbor.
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
  canDispatch?: () => boolean,
) {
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
  const owner = chatOutboxOwner(host);
  const located = owner.locate(host, item.id);
  if (!located) {
    return;
  }
  const needsReviewedBinding =
    retriesAttempted &&
    !item.sessionId &&
    !item.intent &&
    (item.sendState === "held" || Boolean(item.attachmentStorageError));
  const reviewedSessionId =
    needsReviewedBinding &&
    visibleSessionMatches(host, located.scope.sessionKey, located.scope.agentId)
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
    if (chatOutboxOwner(host).admit(host, admission, item) !== "admitted") {
      if (
        wasVolatile &&
        !item.localCommandName &&
        item.sendRunId &&
        (item.sendState === "failed" || item.sendState === "held") &&
        canSendVolatileQueueItem(host, item)
      ) {
        const retry = chatOutboxOwner(host).change(host, id, (entry) =>
          resetRetryState(entry, undefined, reviewedSessionId),
        );
        if (!retry) {
          setChatError(host, chatOfflineQueueStorageError());
          return;
        }
        await deliverChatQueueItem(host, retry, {
          routingSessionKey: retry.sessionKey ?? host.sessionKey,
          storageMode: "memory",
          canDispatch,
        });
        return;
      }
      setChatError(host, chatOfflineQueueStorageError());
      return;
    }
  }
  const retry = updateQueuedMessage(host, id, (entry) =>
    resetRetryState(entry, reconnectSafeQueuedSendState(host), reviewedSessionId),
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
  const explicitAdmission = retry.queueMode || retriesFailedDelivery || retriesAttempted;
  const options: QueuedChatSendOptions | undefined = explicitAdmission
    ? {
        routingSessionKey: host.sessionKey,
        canDispatch,
        ...(retriesFailedDelivery ? { allowActiveRunSend: true } : {}),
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
