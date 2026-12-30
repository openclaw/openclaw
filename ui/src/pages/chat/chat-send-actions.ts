import type { GatewayEventFrame } from "../../api/gateway.ts";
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
import { hasValidQueuedRoutingSessionKey } from "../../lib/chat/outbox-store-codec.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  getAcceptedChatRetryTarget,
  getChatHistoryLoadState,
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  setChatError,
} from "./chat-history-state.ts";
import { flushStoredChatOutbox, resumeStoredChatOutboxes as resume } from "./chat-outbox-drain.ts";
import { chatOutboxItemMatchesPane } from "./chat-outbox-owner.projection.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import type { ChatRetryIntent } from "./chat-outbox-readiness.ts";
import { getChatPendingInputs, requestPendingInputPage } from "./chat-pending-inputs.ts";
import { isChatQueueShelfItem } from "./chat-progress.ts";
import { chatProviderReviewRow } from "./chat-provider-review.ts";
import { parkedChatQueueRows, setChatQueuePaused } from "./chat-queue-pause.ts";
import {
  locateVisibleQueuedMessage,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { chatRunPresentation } from "./chat-run-presentation.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { chatOutboxDrainDependencies } from "./chat-send-delivery.ts";
import { waitForQueuedChatHistory } from "./chat-send-queue-state.ts";
import { chatOfflineQueueStorageError } from "./chat-send-support.ts";
import {
  isQueuedMessageBeingEdited,
  QUEUED_MESSAGE_RETRY_CONFLICT_ERROR,
  QUEUED_MESSAGE_REORDER_CONFLICT_ERROR,
  QUEUED_MESSAGE_STEER_CONFLICT_ERROR,
} from "./queued-message-edit.ts";

registerChatGoalsEnglish();

export function resumeStoredChatOutboxes(host: ChatHost, event?: GatewayEventFrame) {
  return resume(host, chatOutboxDrainDependencies, event);
}

export function flushChatQueueForEvent(host: ChatHost) {
  return flushStoredChatOutbox(host, chatOutboxDrainDependencies);
}

export async function steerQueuedChatMessage(host: ChatHost, id: string): Promise<void> {
  if (chatProviderReviewRow(host)?.providerReview || isInitialChatHistoryUnavailable(host)) {
    return;
  }
  if (id.startsWith("pending-input:")) {
    const view = getChatPendingInputs(host);
    const inputId = id.slice("pending-input:".length);
    const input = view?.queuedInputs.find(
      (item) => item.id === inputId && item.queued && !item.steerNow && item.state === "queued",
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
    const steering: typeof input = {
      ...input,
      queued: undefined,
      steerOutcome: undefined,
      steerNow: { status: "blocked", tools: [] },
    };
    const show = (previous: typeof input, next: typeof input) => {
      view.queuedInputs = view.queuedInputs.map((item) => (item === previous ? next : item));
      chatRunPresentation(host).publish();
    };
    show(input, steering);
    const result = await client
      .request("chat.steerNow", {
        sessionKey: view.sessionKey,
        agentId: view.agentId,
        sessionId: view.sessionId,
        runId: input.runId,
        retryQueued: true,
      })
      .catch(() => undefined);
    if (!result) {
      show(steering, input);
    }
    if (!current() || getChatPendingInputs(host) !== view) {
      return;
    }
    if (!result && !client.connected) {
      setChatError(host, t("chat.pendingInputs.steerUnconfirmed"));
      return;
    }
    await requestPendingInputPage(host, view.before, result ? "after-steer" : "refresh");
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
  await retryQueuedChatMessage(host, id, { source: "user", action: "steer" });
}

type ChatQueueMoveResult = "moved" | "rejected" | "noop";

export function resumeChatQueue(host: ChatHost): void {
  if (!chatOutboxOwner(host).admissions.verifyPending(host)) {
    setChatError(host, t("chat.queue.saveUnverified"));
    return;
  }
  setChatQueuePaused(host, false);
  void flushChatQueueForEvent(host);
}

export function clearChatQueue(host: ChatHost, displayedIds: readonly string[]): void {
  for (const id of displayedIds) {
    if (!parkedChatQueueRows(host)?.has(id) || isQueuedMessageBeingEdited(host, id)) {
      continue;
    }
    const current = locateVisibleQueuedMessage(host, id);
    if (
      current &&
      isChatQueueShelfItem(current.item) &&
      !current.item.sendAttempts &&
      current.item.sendState !== "executing-command" &&
      removeQueuedMessage(host, id, { discard: true }) === "rejected"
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

export async function retryQueuedChatMessage(host: ChatHost, id: string, intent: ChatRetryIntent) {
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
  if (isQueuedMessageBeingEdited(host, id)) {
    setChatError(host, QUEUED_MESSAGE_RETRY_CONFLICT_ERROR);
    return;
  }
  if (
    !item ||
    item.pendingRunId ||
    (item.retryLifecycleRevision !== undefined &&
      item.sendState === "waiting-idle" &&
      !item.queueMode) ||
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
    const route = item.routingSessionKey ?? located.scope.sessionKey;
    const decision = owner.admissions.beginRequest(
      host,
      { ...located.scope, sessionKey: route },
      item.sendRunId,
      "presentation",
    );
    const connected = captureChatConnectionOwner(host);
    const current = () =>
      connected() &&
      !decision.signal.aborted &&
      host.isSubmitPanePresented?.() !== false &&
      chatOutboxOwner(host) === owner &&
      host.currentSessionId === item.sessionId &&
      visibleSessionMatches(host, route, located.scope.agentId);
    try {
      if (!current()) {
        return;
      }
      const predecessor = owner.admissions.deliveryBarrier(host, located.scope, item, false);
      if (
        predecessor === "unverified" ||
        (host.chatLoading && !(await waitForQueuedChatHistory(host, item, host.sessionKey)))
      ) {
        return;
      }
      const { retryStoppedChatDelivery } = await retryControlUiImport(
        () => import("./chat-outbox-readiness.ts"),
      );
      await retryStoppedChatDelivery(
        host,
        item,
        located.scope,
        owner,
        current,
        decision.signal,
        predecessor !== undefined,
      );
    } finally {
      decision.release();
    }
    return;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const { sessions, sessionKey } = host;
  const history = getChatHistoryLoadState(host);
  const review = {
    target: history.phase === "failed" ? undefined : getAcceptedChatRetryTarget(host),
    sessionId: host.currentSessionId,
    required:
      host.chatMessages.length > 0 || history.phase === "failed" || history.phase === "committed",
    loading: host.chatLoading,
  };
  const [{ retryChatDelivery }] = await retryControlUiImport(() =>
    Promise.all([import("./chat-outbox-readiness.ts"), import("./chat-send-delivery.runtime.ts")]),
  );
  if (connectionIsCurrent() && host.sessions === sessions && host.sessionKey === sessionKey) {
    await retryChatDelivery(host, item, review, intent);
  }
}
