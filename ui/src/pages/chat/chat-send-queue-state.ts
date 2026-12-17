import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import {
  visibleSessionMatches,
  visibleStoredSessionMatches,
} from "../../lib/sessions/navigation.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  getAcceptedChatHistorySession,
  getChatHistoryLoadState,
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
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
} from "./chat-send-support.ts";
import {
  getPendingChatPickerPatch,
  getPendingStoredChatPickerPatch,
} from "./chat-settings-patches.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { hasDirectSessionRun, isChatBusy } from "./run-lifecycle.ts";

registerChatMessageMetadataEnglish();

export function resolveQueuedChatLeaf(
  host: ChatHost,
  item: ChatQueueItem,
  options?: QueuedChatSendOptions,
): string | null | undefined {
  if (options?.expectedLeafEntryId !== undefined) {
    return options.expectedLeafEntryId;
  }
  return options?.routingSessionKey &&
    visibleStoredSessionMatches(host, item.sessionKey ?? host.sessionKey, item.agentId)
    ? resolveDisplayedLeafEntryId(host)
    : undefined;
}

export function waitForQueuedChatHistory(
  host: ChatHost,
  item: ChatQueueItem,
  queuedSessionKey: string,
  options?: QueuedChatSendOptions,
):
  | Promise<{ item: ChatQueueItem; expectedLeafEntryId: string | null | undefined } | null>
  | undefined {
  const sessionKey = item.sessionKey ?? queuedSessionKey;
  const ownsTarget = () =>
    options?.routingSessionKey === undefined
      ? visibleStoredSessionMatches(host, sessionKey, item.agentId)
      : visibleSessionMatches(host, options.routingSessionKey, item.agentId);
  if (!host.connected || !host.client || !ownsTarget()) {
    return undefined;
  }
  const historyReady = !host.chatLoading && !isInitialChatHistoryUnavailable(host);
  if (historyReady && !options?.queueModePendingHistory) {
    return undefined;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const sessions = host.sessions;
  const history = getChatHistoryLoadState(host);
  if (!historyReady && history.phase === "failed") {
    return Promise.resolve(null);
  }
  const loading = historyReady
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
      current.queueMode && session?.hasActiveRun === false && !hasDirectSessionRun(host)
        ? updateQueuedSendItem(host, options?.storageMode ?? "durable", current.id, (entry) => ({
            ...entry,
            queueMode: undefined,
          }))
        : current;
    if (!ready) {
      const retained = readQueuedMessageById(host, current.id);
      if (retained && sameQueuedDeliveryVersion(retained, current)) {
        setChatError(host, chatOfflineQueueStorageError());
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
) {
  return (sendState: ChatQueueItem["sendState"], sendError?: string) =>
    updateQueuedSendItem(host, storageMode, id, (item) =>
      item.sendState === "held" ? item : { ...item, sendError, sendState },
    );
}

export function finishChatDeliveryAdmission(
  host: ChatHost,
  item: ChatQueueItem,
  storageMode: QueuedChatStorageMode,
  queueSessionKey: string,
  options?: QueuedChatSendOptions,
): ChatQueueItem | QueuedChatSendResult {
  const route = options?.routingSessionKey ?? queueSessionKey;
  const setState = deliveryStateWriter(host, storageMode, item.id);
  const routeMatches =
    options?.routingSessionKey === undefined ? visibleStoredSessionMatches : visibleSessionMatches;
  const routeVisible = (agentId = item.agentId) => routeMatches(host, route, agentId);
  const current = readQueuedMessageById(host, item.id);
  if (!current) {
    return "failed";
  }
  const scope = resolveStoredUiConversationIdentity(host, queueSessionKey, current.agentId);
  if (
    current.sendState === "held" ||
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
    setState("failed", error);
    surfaceChatDeliveryFailure(host, route, current.agentId, error);
    return "failed";
  }
  const readReview =
    options?.routingSessionKey === undefined ? storedChatProviderReviewRow : chatProviderReviewRow;
  if (readReview(host, route, current.agentId)?.providerReview) {
    holdProviderReviewQueuedInputs(host, route, current.agentId);
    return "pending";
  }
  const sendsDuringActiveRun = Boolean(current.queueMode || options?.allowActiveRunSend);
  if (
    (options?.routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason)(
      host,
      route,
      false,
      current.agentId,
    ) ||
    chatOutboxOwner(host).admissions.has(scope) ||
    (options?.routingSessionKey && !routeVisible(current.agentId)) ||
    (!sendsDuringActiveRun &&
      !current.sendAttempts &&
      routeVisible(current.agentId) &&
      (isChatBusy(host) || hasDirectSessionRun(host)))
  ) {
    const parked = setState(reconnectSafeQueuedSendState(host));
    if (!parked) {
      setChatError(host, chatOfflineQueueStorageError());
      return "failed";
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
  deliver: (item: ChatQueueItem) => QueuedChatSendResult | Promise<QueuedChatSendResult>,
): Promise<QueuedChatSendResult> {
  const route = options?.routingSessionKey ?? queueSessionKey;
  const setState = deliveryStateWriter(host, storageMode, item.id);
  const routeMatches =
    options?.routingSessionKey === undefined ? visibleStoredSessionMatches : visibleSessionMatches;
  const routeVisible = (agentId = item.agentId) => routeMatches(host, route, agentId);
  const consumed = new Set<Promise<boolean>>();
  const readPending =
    options?.routingSessionKey === undefined
      ? getPendingStoredChatPickerPatch
      : getPendingChatPickerPatch;
  let pendingSettings = options?.pendingSettings ?? readPending(host, route, item.agentId);
  let current = pendingSettings ? readQueuedMessageById(host, item.id) : item;

  while (pendingSettings && !consumed.has(pendingSettings)) {
    if (current?.sendState === "held") {
      return "pending";
    }
    if (current?.sendState !== "waiting-model") {
      current = setState("waiting-model");
      if (!current) {
        setChatError(host, chatOfflineQueueStorageError());
      }
    }
    const ready = await pendingSettings;
    consumed.add(pendingSettings);
    current = readQueuedMessageById(host, item.id);
    if (!current) {
      return "failed";
    }
    if (current.sendState === "held") {
      return "pending";
    }
    if (!ready) {
      const restored =
        routeVisible(current.agentId) && restoreRejectedChatDelivery(host, current, options);
      if (!restored && !setState("failed", INTERRUPTED_SETTINGS_WAIT_ERROR)) {
        setChatError(host, chatOfflineQueueStorageError());
      }
      return "failed";
    }
    pendingSettings = readPending(host, route, current.agentId);
  }
  if (consumed.size) {
    current = setState(reconnectSafeQueuedSendState(host));
  }
  if (!current) {
    setChatError(host, chatOfflineQueueStorageError());
    return "failed";
  }
  return deliver(current);
}
