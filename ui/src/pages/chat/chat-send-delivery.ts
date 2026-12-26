import { racePromiseWithAbortSignal } from "@openclaw/retry";
import { loadStreamingMarkdown } from "../../components/markdown-live-loader.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { formatUiError } from "../../lib/format-error.ts";
import {
  scopedAgentIdForSession,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  getChatHistoryLoadState,
  matchesChatSendTarget,
  pendingChatBranchChange,
  resolveChatRefreshSendLeaf,
  reviewedChatRetryMatches,
} from "./chat-history-state.ts";
import {
  flushStoredChatOutbox,
  scheduleStoredChatOutboxDrain as scheduleOutboxDrain,
  type ChatOutboxDrainDependencies,
  type QueuedChatSendOptions,
  type QueuedChatSendResult,
} from "./chat-outbox-drain.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { readQueuedMessageById } from "./chat-queue.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  chatSendDisplayTarget,
  deliveryStateWriter,
  finishChatDeliveryAdmission,
  queuedChatRejectionState,
  resolveQueuedChatLeaf,
  settleDeliverySettings,
  waitForQueuedChatHistory,
} from "./chat-send-queue-state.ts";
import { surfaceChatDeliveryFailure, chatOfflineQueueStorageError } from "./chat-send-support.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";
import { scheduleChatScroll } from "./scroll.ts";

export async function sendQueuedChatMessage(
  host: ChatHost,
  id: string,
  options?: QueuedChatSendOptions,
  queuedSessionKey = host.sessionKey,
  allowNativeRecovery = true,
): Promise<QueuedChatSendResult> {
  const storageMode = options?.storageMode ?? "durable";
  const connectionIsCurrent = captureChatConnectionOwner(host, false);
  let queued = readQueuedMessageById(host, id);
  if (!queued || queued.pendingRunId || (queued.localCommandName && !options?.target)) {
    return "failed";
  }
  const retrySessionKey = queued.sessionKey ?? queuedSessionKey;
  const retryAgentId = queued.agentId;
  const reviewed =
    queued.retryLifecycleRevision !== undefined && !options?.verifyBackgroundRetry
      ? queued
      : undefined;
  const target = { sessionKey: retrySessionKey, agentId: retryAgentId };
  const route = queued.routingSessionKey;
  const onRetryRoute = () =>
    visibleDeliverySessionMatches(host, target, route, options?.routingSessionKey);
  if (reviewed && !onRetryRoute()) {
    return "pending";
  }
  // The dispatch guard is boolean; carry its failed write back through the async delivery result.
  let preparationFailure: "storage-failed" | "pending" | undefined;
  const rejectionState = queuedChatRejectionState(queued);
  const failPreparation = (error: string) => {
    const saved = deliveryStateWriter(host, storageMode, id)(rejectionState, error);
    if (!saved) {
      preparationFailure = "storage-failed";
    }
    surfaceChatDeliveryFailure(
      host,
      retrySessionKey,
      retryAgentId,
      saved ? error : chatOfflineQueueStorageError(),
      {
        routingSessionKey: queued?.routingSessionKey,
        presentationSessionKey: options?.routingSessionKey,
      },
    );
    return false;
  };
  const retryOwnerIsCurrent = () => {
    const refresh = options?.refreshTarget;
    if (refresh && !host.chatLoading && resolveChatRefreshSendLeaf(host, refresh) === undefined) {
      const current = readQueuedMessageById(host, id);
      if (
        !host.connected ||
        !matchesChatSendTarget(host, refresh.history) ||
        !onRetryRoute() ||
        !current ||
        !queued ||
        !sameQueuedDeliveryVersion(current, queued) ||
        isQueuedMessageBeingEdited(host, id)
      ) {
        preparationFailure = "pending";
        return false;
      }
      return failPreparation(t("chat.sendErrors.activeLeafChanged"));
    }
    if (reviewed && (!host.connected || !connectionIsCurrent() || !onRetryRoute())) {
      preparationFailure = "pending";
      return false;
    }
    if (reviewed && !reviewedChatRetryMatches(host, reviewed)) {
      const history = getChatHistoryLoadState(host);
      if (reviewed.sendAttempts && history.phase === "failed" && history.retryable) {
        preparationFailure = "pending";
        return false;
      }
      return failPreparation(t("chat.sendErrors.activeLeafChanged"));
    }
    return (
      !options?.canDispatch ||
      options.canDispatch() ||
      (!options.retryAbortedAttempt && failPreparation(INTERRUPTED_SETTINGS_WAIT_ERROR))
    );
  };
  if (!reviewed && !retryOwnerIsCurrent()) {
    return preparationFailure ?? "failed";
  }
  let expectedLeafEntryId = resolveQueuedChatLeaf(host, queued, options);
  if (queued.sendAttempts && queued.sendState === "waiting-reconnect") {
    const requests = chatHistoryRequests(host);
    while (requests.subscriptionReady && onRetryRoute()) {
      const subscription = requests.subscriptionReady;
      const signal = requests.subscriptionRetry?.signal;
      const ready = await racePromiseWithAbortSignal(subscription, signal).catch(
        (error: unknown) => {
          if (signal?.aborted) {
            return false;
          }
          throw error;
        },
      );
      if (!connectionIsCurrent()) {
        return "pending";
      }
      if (subscription !== requests.subscriptionReady) {
        continue;
      }
      if (!ready && onRetryRoute()) {
        requests.resumeOutboxOnSubscription = () => {
          if (connectionIsCurrent()) {
            void scheduleOutboxDrain(host, target, chatOutboxDrainDependencies);
          }
        };
        return "pending";
      }
      break;
    }
  }
  const steer = queued.queueMode === "steer" && !options?.queueModePendingHistory;
  const live = steer && hasDirectSessionRun(host) && chatHistoryRequests(host).sendTarget;
  const needsHistory =
    reviewed ||
    (!queued.sendAttempts &&
      !(live && matchesChatSendTarget(host, live) && !pendingChatBranchChange(host)) &&
      (!queued.offlineTarget ||
        !options?.offlineAdmission ||
        options.offlineAdmission.mode === "history"));
  const history = needsHistory
    ? waitForQueuedChatHistory(host, queued, queuedSessionKey, options)
    : undefined;
  if (history) {
    const ready = await history;
    if (!retryOwnerIsCurrent()) {
      return preparationFailure ?? "failed";
    }
    if (ready === "storage-failed") {
      return ready;
    }
    if (!ready) {
      return "pending";
    }
    ({ item: queued, expectedLeafEntryId } = ready);
  }
  void loadStreamingMarkdown().catch(() => undefined);
  const { sendPreparedChatQueueItem: prepared } =
    await import("./chat-send-delivery.runtime.ts").catch((error: unknown) => ({
      sendPreparedChatQueueItem: { error },
    }));
  if (!connectionIsCurrent()) {
    return "pending";
  }
  const current = readQueuedMessageById(host, id);
  if (!current || !sameQueuedDeliveryVersion(current, queued)) {
    return "pending";
  }
  if (!retryOwnerIsCurrent()) {
    return preparationFailure ?? "failed";
  }
  if (typeof prepared !== "function") {
    failPreparation(formatUiError(prepared.error));
    return preparationFailure ?? "failed";
  }
  const result = await prepared(
    host,
    current,
    expectedLeafEntryId,
    options,
    queuedSessionKey,
    allowNativeRecovery,
    retryOwnerIsCurrent,
  );
  return preparationFailure ?? result;
}

export async function deliverChatQueueItem(
  host: ChatHost,
  item: ChatQueueItem,
  options: QueuedChatSendOptions = {},
): Promise<QueuedChatSendResult> {
  const sessionKey = item.sessionKey ?? host.sessionKey;
  const storageMode = options.storageMode ?? "durable";
  const routingSessionKey = item.routingSessionKey ?? sessionKey;
  const routeVisible = (agentId: string | undefined) =>
    visibleDeliverySessionMatches(
      host,
      { sessionKey, agentId },
      item.routingSessionKey,
      options.routingSessionKey,
    );
  const deliveryConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const deliveryAgentId =
    item.agentId ?? scopedAgentIdForSession(host, routingSessionKey) ?? undefined;
  const sendOptions = { ...options, storageMode };
  if (item.queueMode === "steer" && !options.queueModePendingHistory && !options.canDispatch) {
    const current = () => chatSendDisplayTarget(host, item.sendRunId, true).displayTargetRunId;
    const run = current();
    const session = host.currentSessionId;
    sendOptions.canDispatch = () =>
      deliveryConnectionIsCurrent() && host.currentSessionId === session && current() === run;
  }
  let result: QueuedChatSendResult;
  if (storageMode === "memory") {
    result =
      (await scheduleOutboxDrain(
        host,
        { sessionKey, agentId: item.agentId },
        chatOutboxDrainDependencies,
        item.id,
        sendOptions,
      )) ?? "pending";
  } else {
    const outbox = listStoredChatOutboxes(host).find((candidate) =>
      candidate.queue.some((entry) => entry.id === item.id),
    );
    if (!outbox) {
      chatOutboxOwner(host).syncHost(host);
      return "pending";
    }
    const drain = async (admission: ChatQueueItem): Promise<QueuedChatSendResult> => {
      let admittedItem = admission;
      const visible = routeVisible(admittedItem.agentId);
      if (options.routingSessionKey !== undefined && !visible) {
        return "pending";
      }
      if (
        visible &&
        sendOptions.queueModePendingHistory &&
        outbox.queue.some((entry) => entry.offlineTarget)
      ) {
        const ready = await waitForQueuedChatHistory(host, admittedItem, sessionKey, sendOptions);
        if (ready === "storage-failed") {
          return ready;
        }
        if (!ready) {
          return "pending";
        }
        admittedItem = ready.item;
        sendOptions.queueModePendingHistory = false;
      }
      if (
        visible &&
        !admittedItem.queueMode &&
        !sendOptions.allowActiveRunSend &&
        (isChatBusy(host) || hasDirectSessionRun(host))
      ) {
        const parked = finishChatDeliveryAdmission(host, admittedItem, storageMode, sendOptions);
        if (typeof parked === "string") {
          if (parked === "pending") {
            void scheduleOutboxDrain(
              host,
              outbox,
              chatOutboxDrainDependencies,
              undefined,
              undefined,
              undefined,
              true,
            );
          }
          return parked;
        }
      }
      if (!host.connected || !host.client) {
        return "pending";
      }
      const drained =
        visible && !admittedItem.offlineTarget
          ? await scheduleOutboxDrain(host, outbox, chatOutboxDrainDependencies, item.id, {
              ...sendOptions,
              pendingSettings: undefined,
            })
          : await scheduleOutboxDrain(host, outbox, chatOutboxDrainDependencies);
      return drained ?? "pending";
    };
    const initialSettings = item.localCommandName
      ? undefined
      : (sendOptions.pendingSettings ??
        (item.routingSessionKey === undefined
          ? getPendingStoredChatPickerPatch
          : getPendingChatPickerPatch)(host, routingSessionKey, item.agentId));
    result = initialSettings
      ? await settleDeliverySettings(
          host,
          item,
          storageMode,
          sessionKey,
          { ...sendOptions, pendingSettings: initialSettings },
          drain,
        )
      : await drain(item);
  }
  if (deliveryConnectionIsCurrent() && routeVisible(deliveryAgentId)) {
    scheduleChatScroll(host, true, true);
  }
  if (result === "sent" && routeVisible(deliveryAgentId) && !host.chatRunId) {
    void flushStoredChatOutbox(host, chatOutboxDrainDependencies);
  }
  return result;
}

export const chatOutboxDrainDependencies: ChatOutboxDrainDependencies = {
  sendQueuedChatMessage,
};
