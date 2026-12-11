import { traceChatOutbox } from "../../api/gateway-chat-decision-trace.ts";
import { loadStreamingMarkdown } from "../../components/markdown-live-loader.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import { listStoredChatOutboxes } from "../../lib/chat/outbox-store-projection.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { scopedAgentIdForSession, visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { getAcceptedChatHistorySession, isChatSessionProvenAbsent } from "./chat-history-state.ts";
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
  deliveryStateWriter,
  finishChatDeliveryAdmission,
  resolveQueuedChatLeaf,
  settleDeliverySettings,
  waitForQueuedChatHistory,
} from "./chat-send-queue-state.ts";
import { surfaceChatDeliveryFailure } from "./chat-send-support.ts";
import { getPendingChatPickerPatch } from "./chat-settings-patches.ts";
import { readColdAdmissionReceipt } from "./cold-start-history.ts";
import { resetChatInputHistoryNavigation } from "./input-history.ts";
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
  const approvedReset = queued?.localCommandName === "reset" && Boolean(options?.target);
  if (!queued || queued.pendingRunId || (queued.localCommandName && !approvedReset)) {
    return "failed";
  }
  const retrySessionKey = queued.sessionKey ?? queuedSessionKey;
  const retryAgentId = queued.agentId;
  const failPreparation = (error: string) => {
    deliveryStateWriter(host, storageMode, id)("failed", error);
    surfaceChatDeliveryFailure(host, retrySessionKey, retryAgentId, error);
    return false;
  };
  const retryOwnerIsCurrent = () =>
    !options?.canDispatch ||
    options.canDispatch() ||
    failPreparation(INTERRUPTED_SETTINGS_WAIT_ERROR);
  if (!retryOwnerIsCurrent()) {
    return "failed";
  }
  let expectedLeafEntryId = resolveQueuedChatLeaf(host, queued, options);
  const routeVisible = visibleSessionMatches(host, retrySessionKey, queued.agentId);
  const canUseEarly = storageMode === "durable" && options?.isDurableHead?.();
  if (queued.earlyAdmission && !canUseEarly) {
    return "pending";
  }
  const coldReceipt =
    canUseEarly &&
    !queued.earlyAdmission &&
    !queued.sendAttempts &&
    options?.earlyFollowUpMode &&
    host.client?.recoveryScopeReady &&
    host.client.recoveryScope &&
    routeVisible &&
    !host.chatMessages.length &&
    !getAcceptedChatHistorySession(host)
      ? readColdAdmissionReceipt(host.client, host.sessionKey)
      : undefined;
  const early = queued.earlyAdmissionRejected
    ? undefined
    : queued.earlyAdmission && queued.sessionId && typeof queued.expectedLeafEntryId === "string"
      ? {
          sessionId: queued.sessionId,
          expectedLeafEntryId: queued.expectedLeafEntryId,
          admission: queued.earlyAdmission,
        }
      : coldReceipt &&
          options?.earlyFollowUpMode &&
          (!queued.sessionId || queued.sessionId === coldReceipt.sessionId) &&
          (!host.currentSessionId || host.currentSessionId === coldReceipt.sessionId)
        ? {
            ...coldReceipt,
            admission: {
              lastSeenMessageId: coldReceipt.lastSeenMessageId,
              followUpMode: options.earlyFollowUpMode,
            },
          }
        : undefined;
  if (queued.earlyAdmissionRejected && !routeVisible) {
    return "pending";
  }
  const history =
    early || queued.sendAttempts
      ? undefined
      : waitForQueuedChatHistory(host, queued, queuedSessionKey, options);
  if (history) {
    traceChatOutbox("delivery-history-wait", { id });
    const ready = await history;
    traceChatOutbox("delivery-history-result", { id, ready: Boolean(ready) });
    if (!retryOwnerIsCurrent()) {
      return "failed";
    }
    if (!ready) {
      return "pending";
    }
    ({ item: queued, expectedLeafEntryId } = ready);
  }
  if (queued.earlyAdmissionRejected) {
    const accepted = getAcceptedChatHistorySession(host);
    expectedLeafEntryId = resolveQueuedChatLeaf(host, queued, {
      routingSessionKey: retrySessionKey,
    });
    if (isChatSessionProvenAbsent(host) || (accepted && accepted.sessionId !== queued.sessionId)) {
      failPreparation("The conversation changed. Review this message before retrying.");
      return "failed";
    }
    if (!accepted || expectedLeafEntryId === undefined) {
      return "pending";
    }
  }
  // Live replies can use standard Markdown while the optional formatter loads.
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
    return "failed";
  }
  if (typeof prepared !== "function") {
    failPreparation(formatUiError(prepared.error));
    return "failed";
  }
  traceChatOutbox("prepared-delivery", { id });
  return prepared(
    host,
    current,
    expectedLeafEntryId,
    options,
    queuedSessionKey,
    allowNativeRecovery,
    retryOwnerIsCurrent,
    early,
  );
}

export async function deliverChatQueueItem(
  host: ChatHost,
  item: ChatQueueItem,
  options: QueuedChatSendOptions = {},
): Promise<QueuedChatSendResult> {
  const sessionKey = item.sessionKey ?? host.sessionKey;
  const storageMode = options.storageMode ?? "durable";
  const routingSessionKey = options.routingSessionKey ?? sessionKey;
  const deliveryConnectionIsCurrent = captureChatConnectionOwner(host, false);
  const deliveryAgentId =
    item.agentId ?? scopedAgentIdForSession(host, routingSessionKey) ?? undefined;
  const sendOptions = { ...options, routingSessionKey, storageMode };
  let result: QueuedChatSendResult;
  if (storageMode === "memory") {
    result = await sendQueuedChatMessage(host, item.id, sendOptions, sessionKey);
  } else {
    const outbox = listStoredChatOutboxes(host).find((candidate) =>
      candidate.queue.some((entry) => entry.id === item.id),
    );
    if (!outbox) {
      // Admission succeeded; removal or another drain can retire the row while we yield.
      chatOutboxOwner(host).syncHost(host);
      return "pending";
    }
    const drain = async (admittedItem: ChatQueueItem): Promise<QueuedChatSendResult> => {
      const routeVisible = visibleSessionMatches(host, routingSessionKey, admittedItem.agentId);
      if (
        routeVisible &&
        !admittedItem.queueMode &&
        !sendOptions.allowActiveRunSend &&
        (isChatBusy(host) || hasDirectSessionRun(host))
      ) {
        const parked = finishChatDeliveryAdmission(
          host,
          admittedItem,
          storageMode,
          sessionKey,
          sendOptions,
        );
        if (typeof parked === "string") {
          if (parked === "pending") {
            // A local busy flag can outlive a missed terminal event. Reconcile
            // through the outbox owner before leaving the follow-up parked.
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
      // FIFO may have already spent a reconnect or settings-event drain while
      // this row was waiting-model, so foreground admission owns the wakeup.
      const drained = routeVisible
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
        getPendingChatPickerPatch(host, routingSessionKey, item.agentId));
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
  if (result === "sent" && visibleSessionMatches(host, sessionKey, deliveryAgentId)) {
    resetChatInputHistoryNavigation(host);
  }
  if (
    deliveryConnectionIsCurrent() &&
    visibleSessionMatches(host, routingSessionKey, deliveryAgentId)
  ) {
    scheduleChatScroll(host, true, true);
  }
  if (
    result === "sent" &&
    visibleSessionMatches(host, sessionKey, deliveryAgentId) &&
    !host.chatRunId
  ) {
    void flushStoredChatOutbox(host, chatOutboxDrainDependencies);
  }
  return result;
}

export const chatOutboxDrainDependencies: ChatOutboxDrainDependencies = {
  sendQueuedChatMessage,
};
