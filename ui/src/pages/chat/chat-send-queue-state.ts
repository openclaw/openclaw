import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryDestination,
} from "../../lib/chat/outbox-store-codec.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  getAcceptedChatRetryTarget,
  getChatHistoryLoadState,
  getChatRefreshSendTarget,
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  matchesChatSendTarget,
  setChatError,
} from "./chat-history-state.ts";
import { loadChatHistory } from "./chat-history.ts";
import type {
  QueuedChatSendOptions,
  QueuedChatSendResult,
  QueuedChatStorageMode,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  chatProviderReviewRow,
  storedChatProviderReviewRow,
  holdProviderReviewQueuedInputs,
} from "./chat-provider-review.ts";
import { parkedChatQueueRows } from "./chat-queue-pause.ts";
import { readQueuedMessageById, updateQueuedMessage } from "./chat-queue.ts";
import { restoreRejectedChatDelivery } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import { resolveDisplayedLeafEntryId } from "./chat-send-request.ts";
import {
  chatSendHoldReason,
  storedChatSendHoldReason,
  surfaceChatDeliveryFailure,
  chatOfflineQueueStorageError,
  reportChatQueueStorageFailure,
} from "./chat-send-support.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

registerChatMessageMetadataEnglish();

export function hasAttemptedChatDelivery(entry: ChatQueueItem): boolean {
  return Boolean(
    entry.sendRunId &&
    !entry.localCommandName &&
    ((entry.sendAttempts ?? 0) > 0 || entry.sendRequestStartedAtMs !== undefined),
  );
}

export function queuedChatRejectionState(item: ChatQueueItem): "held" | "failed" {
  return item.retryLifecycleRevision !== undefined && hasAttemptedChatDelivery(item)
    ? "held"
    : "failed";
}

export function canReuseQueuedChatHistory(host: ChatHost, options?: QueuedChatSendOptions) {
  const submitted = options?.refreshTarget;
  if (!submitted || !matchesChatSendTarget(host, submitted)) {
    return false;
  }
  const current = getChatRefreshSendTarget(host);
  return Boolean(
    current &&
    (current !== submitted ||
      (host.chatDisplayedLeafEntryId ?? null) === options.expectedLeafEntryId),
  );
}

export function resolveQueuedChatLeaf(
  host: ChatHost,
  item: ChatQueueItem,
  options?: QueuedChatSendOptions,
): string | null | undefined {
  if (options?.expectedLeafEntryId !== undefined) {
    if (!options.refreshTarget || options.refreshTarget === chatHistoryRequests(host).sendTarget) {
      return options.expectedLeafEntryId;
    }
    if (canReuseQueuedChatHistory(host, options)) {
      return host.chatDisplayedLeafEntryId ?? null;
    }
  }
  return (item.routingSessionKey !== undefined || options?.routingSessionKey !== undefined) &&
    visibleDeliverySessionMatches(
      host,
      { sessionKey: item.sessionKey ?? host.sessionKey, agentId: item.agentId },
      item.routingSessionKey,
      options?.routingSessionKey,
    )
    ? resolveDisplayedLeafEntryId(host)
    : undefined;
}

export function waitForQueuedChatHistory(
  host: ChatHost,
  item: ChatQueueItem,
  queuedSessionKey: string,
  options?: QueuedChatSendOptions,
):
  | Promise<
      | { item: ChatQueueItem; expectedLeafEntryId: string | null | undefined }
      | "storage-failed"
      | null
    >
  | undefined {
  const sessionKey = item.sessionKey ?? queuedSessionKey;
  const ownsTarget = () =>
    visibleDeliverySessionMatches(
      host,
      { sessionKey, agentId: item.agentId },
      item.routingSessionKey,
      options?.routingSessionKey,
    );
  if (!host.connected || !host.client || !ownsTarget()) {
    return undefined;
  }
  const history = getChatHistoryLoadState(host);
  const retryRead =
    item.retryLifecycleRevision !== undefined &&
    item.sendAttempts &&
    history.phase === "failed" &&
    history.retryable;
  const historyReady =
    !retryRead &&
    !host.chatLoading &&
    !isInitialChatHistoryUnavailable(host) &&
    (item.retryLifecycleRevision === undefined || Boolean(getAcceptedChatRetryTarget(host)));
  if (historyReady && !options?.queueModePendingHistory) {
    return undefined;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const sessions = host.sessions;
  if (!historyReady && history.phase === "failed" && !retryRead) {
    return Promise.resolve(null);
  }
  const loading =
    historyReady || canReuseQueuedChatHistory(host, options)
      ? Promise.resolve(true)
      : history.phase === "in-flight"
        ? history.promise
        : loadChatHistory(host, {
            startup: isInitialChatHistoryUnavailable(host),
            deferBranches: true,
          });
  return loading.then((loaded) => {
    const current = readQueuedMessageById(host, item.id);
    if (
      !loaded ||
      !connectionIsCurrent() ||
      host.sessions !== sessions ||
      !ownsTarget() ||
      !current ||
      !sameQueuedDeliveryVersion(current, item) ||
      isQueuedMessageBeingEdited(host, item.id)
    ) {
      return null;
    }
    const settled = getChatHistoryLoadState(host);
    const session =
      settled.phase === "committed" ? settled.sessionInfo : getAcceptedChatHistorySession(host);
    const ready =
      current.queueMode &&
      current.sendState !== "failed" &&
      !current.sendAttempts &&
      session?.hasActiveRun === false &&
      !hasDirectSessionRun(host)
        ? updateQueuedSendItem(host, options?.storageMode ?? "durable", current.id, (entry) => ({
            ...entry,
            queueMode: undefined,
          }))
        : current;
    if (!ready) {
      const retained = readQueuedMessageById(host, current.id);
      if (retained && sameQueuedDeliveryVersion(retained, current)) {
        setChatError(host, chatOfflineQueueStorageError());
        return "storage-failed" as const;
      }
      return null;
    }
    return { item: ready, expectedLeafEntryId: resolveQueuedChatLeaf(host, ready, options) };
  });
}

export function updateQueuedSendItem(
  host: ChatHost,
  storageMode: QueuedChatStorageMode,
  id: string,
  update: (item: ChatQueueItem) => ChatQueueItem,
): ChatQueueItem | null {
  return storageMode === "memory"
    ? chatOutboxOwner(host).change(host, id, update, true)
    : updateQueuedMessage(host, id, update);
}

export function deliveryStateWriter(
  host: ChatHost,
  storageMode: QueuedChatStorageMode,
  id: string,
  beforeAttempt?: ChatQueueItem,
) {
  return (
    sendState: ChatQueueItem["sendState"],
    sendError?: string,
    retryAbortedAttempt?: string,
  ) =>
    updateQueuedSendItem(host, storageMode, id, (item) => {
      if (item.sendState === "held") {
        return item;
      }
      const prior = beforeAttempt ?? item;
      if (sendState === "failed" && prior.offlineTarget === "guarded") {
        const { sendAttempts, sendRequestStartedAtMs } = prior;
        return {
          ...item,
          sendAttempts,
          sendRequestStartedAtMs,
          sendError,
          sendState: "held",
          retryAbortedAttempt,
        };
      }
      return { ...item, sendError, sendState };
    });
}

export function finishChatDeliveryAdmission(
  host: ChatHost,
  item: ChatQueueItem,
  storageMode: QueuedChatStorageMode,
  options?: QueuedChatSendOptions,
): ChatQueueItem | QueuedChatSendResult {
  const offline = options?.offlineAdmission;
  const refresh = options?.refreshTarget;
  if (refresh && (!matchesChatSendTarget(host, refresh) || !chatHistoryRequests(host).sendTarget)) {
    return "pending";
  }
  if (offline && !offline.isCurrent()) {
    return "pending";
  }
  const setState = deliveryStateWriter(host, storageMode, item.id);
  const storageFailed = () =>
    reportChatQueueStorageFailure(
      host,
      item.sessionKey ?? host.sessionKey,
      item.agentId,
      chatOfflineQueueStorageError(),
      {
        routingSessionKey: item.routingSessionKey,
        presentationSessionKey: options?.routingSessionKey,
      },
    );
  const located = chatOutboxOwner(host).locate(host, item.id);
  const current = located?.item;
  if (!current || !located) {
    return "failed";
  }
  if (!sameQueuedDeliveryDestination(current, item)) {
    return "pending";
  }
  const scope = located.scope;
  const routingSessionKey = current.routingSessionKey;
  const route = routingSessionKey ?? scope.sessionKey;
  const routeVisible = (agentId = current.agentId) =>
    visibleDeliverySessionMatches(
      host,
      { ...scope, agentId },
      routingSessionKey,
      options?.routingSessionKey,
    );
  if (!hasValidQueuedRoutingSessionKey(current, scope)) {
    return setState("held", t("chat.queue.destinationMismatch")) ? "pending" : storageFailed();
  }
  if (
    (options?.retryAbortedAttempt
      ? current.sendState !== "held" ||
        current.retryAbortedAttempt !== options.retryAbortedAttempt ||
        !sameQueuedDeliveryVersion(current, item)
      : current.sendState === "held") ||
    isQueuedMessageBeingEdited(host, current.id) ||
    parkedChatQueueRows(host, scope)?.has(current.id)
  ) {
    return "pending";
  }
  if (isExpiredIncognitoSession(host, route)) {
    return "pending";
  }
  if (current.workContextUnavailable) {
    const error = t("chat.messages.attachedContext.restoreFailed");
    if (!setState(queuedChatRejectionState(current), error)) {
      return storageFailed();
    }
    surfaceChatDeliveryFailure(host, route, current.agentId, error, {
      routingSessionKey,
      presentationSessionKey: options?.routingSessionKey,
    });
    return "failed";
  }
  const readReview =
    routingSessionKey === undefined ? storedChatProviderReviewRow : chatProviderReviewRow;
  const review = readReview(host, route, current.agentId);
  if (review?.providerReview) {
    return holdProviderReviewQueuedInputs(host, review.key, review.agentId ?? current.agentId)
      ? "pending"
      : storageFailed();
  }
  const sendsDuringActiveRun = Boolean(current.queueMode || options?.allowActiveRunSend);
  if (
    (routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason)(
      host,
      route,
      false,
      current.agentId,
    ) ||
    chatOutboxOwner(host).admissions.has(scope) ||
    (options?.routingSessionKey &&
      !options.verifyBackgroundRetry &&
      !routeVisible(current.agentId)) ||
    (!sendsDuringActiveRun &&
      (!current.sendAttempts || options?.retryAbortedAttempt) &&
      routeVisible(current.agentId) &&
      (isChatBusy(host) || hasDirectSessionRun(host)))
  ) {
    if (
      options?.retryAbortedAttempt ||
      (current.retryLifecycleRevision !== undefined && !current.offlineTarget)
    ) {
      return "pending";
    }
    const parked = setState(reconnectSafeQueuedSendState(host));
    if (!parked) {
      return storageFailed();
    }
    return "pending";
  }
  return current;
}

export async function settleDeliverySettings(
  host: ChatHost,
  item: ChatQueueItem,
  storageMode: QueuedChatStorageMode,
  queueSessionKey: string,
  options: QueuedChatSendOptions | undefined,
  deliver: (
    item: ChatQueueItem,
    backgroundRetryLeaf?: string | null,
  ) => QueuedChatSendResult | Promise<QueuedChatSendResult>,
  checkRetry?: () => boolean,
): Promise<QueuedChatSendResult> {
  const routingSessionKey = item.routingSessionKey;
  const route = routingSessionKey ?? queueSessionKey;
  const setState = deliveryStateWriter(host, storageMode, item.id);
  const routeVisible = (agentId = item.agentId) =>
    visibleDeliverySessionMatches(
      host,
      { sessionKey: queueSessionKey, agentId },
      routingSessionKey,
      options?.routingSessionKey,
    );
  const reportStorageFailure = () =>
    reportChatQueueStorageFailure(
      host,
      queueSessionKey,
      item.agentId,
      chatOfflineQueueStorageError(),
      {
        routingSessionKey: item.routingSessionKey,
        presentationSessionKey: options?.routingSessionKey,
      },
    );
  const consumed = new Set<Promise<boolean>>();
  const readPending =
    routingSessionKey === undefined ? getPendingStoredChatPickerPatch : getPendingChatPickerPatch;
  let pendingSettings = options?.pendingSettings ?? readPending(host, route, item.agentId);
  let current = pendingSettings ? readQueuedMessageById(host, item.id) : item;
  const unconfirmedRetry = item.retryLifecycleRevision !== undefined && Boolean(item.sendAttempts);
  let barrierWriteFailed = false;

  while (pendingSettings && !consumed.has(pendingSettings)) {
    if (options?.retryAbortedAttempt) {
      if (!(await pendingSettings) || !options.canDispatch?.()) {
        return "pending";
      }
      consumed.add(pendingSettings);
      pendingSettings = getPendingChatPickerPatch(host, route, item.agentId);
      continue;
    }
    if (current?.sendState === "held") {
      return "pending";
    }
    if (!unconfirmedRetry && current?.sendState !== "waiting-model") {
      current = setState("waiting-model");
      if (!current) {
        // Keep the exact picker operation alive until its result can be reconciled.
        // Returning here loses the intent guard when the settings registry settles.
        barrierWriteFailed = true;
        reportStorageFailure();
      }
    }
    const ready = await pendingSettings;
    consumed.add(pendingSettings);
    current = readQueuedMessageById(host, item.id);
    if (!current) {
      return barrierWriteFailed ? "storage-failed" : "failed";
    }
    if (current.sendState === "held" || !sameQueuedDeliveryDestination(current, item)) {
      return barrierWriteFailed ? "storage-failed" : "pending";
    }
    if (checkRetry && !checkRetry()) {
      const retained = readQueuedMessageById(host, item.id);
      if (
        retained?.sendState === "waiting-model" &&
        sameQueuedDeliveryVersion(retained, current) &&
        !setState("failed", item.sendError ?? INTERRUPTED_SETTINGS_WAIT_ERROR)
      ) {
        return reportStorageFailure();
      }
      return barrierWriteFailed ? "storage-failed" : "failed";
    }
    if (!ready) {
      if (unconfirmedRetry) {
        return setState("held", INTERRUPTED_SETTINGS_WAIT_ERROR)
          ? "pending"
          : reportStorageFailure();
      }
      const restored =
        routeVisible(current.agentId) && restoreRejectedChatDelivery(host, current, options);
      if (!restored && !setState("failed", INTERRUPTED_SETTINGS_WAIT_ERROR)) {
        return reportStorageFailure();
      }
      return barrierWriteFailed ? "storage-failed" : "failed";
    }
    pendingSettings = readPending(host, route, current.agentId);
  }
  if (consumed.size && !options?.retryAbortedAttempt && !unconfirmedRetry) {
    current =
      checkRetry && host.gatewayWorkPaused
        ? setState("failed", item.sendError)
        : setState(reconnectSafeQueuedSendState(host));
  }
  if (!current) {
    return reportStorageFailure();
  }
  // A later pass may use the confirmed settings and saved state; this pass must stop on its write failure.
  if (barrierWriteFailed) {
    return "storage-failed";
  }
  if (options?.verifyBackgroundRetry) {
    const verified = await options.verifyBackgroundRetry(current);
    if (typeof verified === "string" || verified.backgroundRetryLeaf === undefined) {
      return verified === "stop" ? "storage-failed" : "pending";
    }
    const next = readPending(host, route, current.agentId);
    if (next && !consumed.has(next)) {
      return settleDeliverySettings(
        host,
        current,
        storageMode,
        queueSessionKey,
        { ...options, pendingSettings: next },
        deliver,
        checkRetry,
      );
    }
    return deliver(current, verified.backgroundRetryLeaf);
  }
  return deliver(current);
}
