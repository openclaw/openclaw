import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { t } from "../../i18n/index.ts";
import { registerChatMessageMetadataEnglish } from "../../i18n/locales/en-chat-message-metadata.ts";
import { isCapturedInterrupt } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  sameQueuedDeliveryVersion,
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryDestination,
} from "../../lib/chat/outbox-store-codec.ts";
import { isSessionAwaitingResult } from "../../lib/session-run-state.ts";
import { visibleDeliverySessionMatches } from "../../lib/sessions/navigation.ts";
import { isCompletedAssistantReply } from "./chat-assistant-reply.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  getAcceptedChatHistorySession,
  getAcceptedChatRetryTarget,
  getChatHistoryLoadState,
  isExpiredIncognitoSession,
  isInitialChatHistoryUnavailable,
  matchesChatSendTarget,
  pendingChatBranchChange,
  resolveChatRefreshSendLeaf,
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
import { isChatQueueItemPaused } from "./chat-queue-pause.ts";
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
import { hasDirectSessionRun, hasOpenSessionTurn, isChatBusy } from "./run-lifecycle.ts";

registerChatMessageMetadataEnglish();

export function chatSendJoinsRun(
  host: ChatHost,
  runId: string | undefined,
  canJoinRun: boolean,
): true | undefined {
  const finishing =
    host.chatRunStartup?.state === "status" && host.chatRunStartup.phase === "finishing";
  if (!canJoinRun || finishing || (!hasDirectSessionRun(host) && !isChatBusy(host))) {
    return undefined;
  }
  const ids = host.chatRunId ? [host.chatRunId] : chatProviderReviewRow(host)?.activeRunIds;
  return runId && ids?.includes(runId) ? undefined : true;
}

export function hasAttemptedChatDelivery(entry: ChatQueueItem): boolean {
  return Boolean(
    entry.sendRunId &&
    !entry.localCommandName &&
    ((entry.sendAttempts ?? 0) > 0 || entry.sendRequestStartedAtMs !== undefined),
  );
}

export function queuedChatRejectionState(item: ChatQueueItem): "held" | "failed" {
  return hasAttemptedChatDelivery(item) &&
    (item.retryLifecycleRevision !== undefined || item.offlineTarget !== undefined)
    ? "held"
    : "failed";
}

export function resolveQueuedChatLeaf(
  host: ChatHost,
  item: ChatQueueItem,
  options?: QueuedChatSendOptions,
): string | null | undefined {
  if (options?.refreshTarget) {
    return resolveChatRefreshSendLeaf(host, options.refreshTarget);
  }
  if (options?.expectedLeafEntryId !== undefined) {
    return options.expectedLeafEntryId;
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

function historyAwaitsResult(host: ChatHost): boolean {
  const accepted = getAcceptedChatHistorySession(host);
  if (!accepted || !isSessionAwaitingResult(accepted)) {
    return false;
  }
  const row = chatProviderReviewRow(host);
  const readAt = ({ snapshotAt, updatedAt }: typeof accepted) =>
    Math.max(snapshotAt ?? 0, updatedAt ?? 0);
  return !row || readAt(accepted) > readAt(row);
}

export function canSteerSessionTurn(host: ChatHost): boolean {
  return hasOpenSessionTurn(host) || historyAwaitsResult(host);
}

export function canJoinSessionTurn(host: ChatHost, mode: string | undefined): boolean {
  return mode === "steer" || mode === "interrupt"
    ? canSteerSessionTurn(host)
    : hasDirectSessionRun(host) || isChatBusy(host) || canSteerSessionTurn(host);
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
      | false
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
  const interrupt = options?.interrupted;
  if (interrupt?.branch.get(item.id)) {
    interrupt.branch.set(item.id, null);
  }
  const subscription = interrupt && chatHistoryRequests(host).subscriptionReady;
  const snapshot =
    interrupt &&
    loadChatHistory(host, { reconcileBeforeSend: true, snapshot: { busy: interrupt.busy } });
  const verification = interrupt?.busy && getChatHistoryLoadState(host);
  const branchChange = snapshot || (options?.refreshTarget && pendingChatBranchChange(host));
  const retryRead =
    item.retryLifecycleRevision !== undefined &&
    item.sendAttempts &&
    history.phase === "failed" &&
    history.retryable;
  const historyReady =
    !branchChange &&
    !retryRead &&
    !host.chatLoading &&
    !isInitialChatHistoryUnavailable(host) &&
    (item.retryLifecycleRevision === undefined || Boolean(getAcceptedChatRetryTarget(host)));
  if (historyReady && !options?.queueModePendingHistory) {
    return undefined;
  }
  const connectionIsCurrent = captureChatConnectionOwner(host);
  const sessions = host.sessions;
  if (!branchChange && !historyReady && history.phase === "failed" && !retryRead) {
    return Promise.resolve(null);
  }
  const loading =
    branchChange ??
    (historyReady || resolveChatRefreshSendLeaf(host, options?.refreshTarget) !== undefined
      ? Promise.resolve(true)
      : history.phase === "in-flight"
        ? history.promise
        : loadChatHistory(host, {
            startup: isInitialChatHistoryUnavailable(host),
            deferBranches: true,
          }));
  return loading.then((loaded) => {
    const current = readQueuedMessageById(host, item.id);
    if (
      !connectionIsCurrent() ||
      host.sessions !== sessions ||
      !ownsTarget() ||
      !current ||
      !sameQueuedDeliveryVersion(current, item) ||
      isQueuedMessageBeingEdited(host, item.id) ||
      (interrupt && !interrupt.branch.has(item.id))
    ) {
      return null;
    }
    if (interrupt && options) {
      const { runId, branch, busy, replyId, revision } = interrupt;
      const onBranch = () =>
        chatHistoryRequests(host).interruptRetries === branch &&
        branch.has(item.id) &&
        !pendingChatBranchChange(host);
      const { sessionInfo: info, messages } = typeof loaded === "object" ? loaded : {};
      const { chatRunId: run, chatDisplayedLeafEntryId: leaf } = host;
      const { sessionId, activeRunIds: ids, hasActiveRun, activeLeafEntryId: tip } = info ?? {};
      const inSession = () =>
        host.sessions === sessions &&
        host.currentSessionId === sessionId &&
        getAcceptedChatHistorySession(host)?.lifecycleRevision === revision;
      const original =
        sessionId &&
        sessionId === item.sessionId &&
        info?.lifecycleRevision === revision &&
        inSession();
      const idle = !run && hasActiveRun === false && !ids?.length;
      const active = run === runId && ids?.length === 1 && ids[0] === run && hasActiveRun !== false;
      let anchor: string | null | undefined;
      for (let i = original && (idle || (!busy && active)) ? messages?.length : 0; i;) {
        const message = messages?.[--i];
        const id = readSessionMessageIdentity(message);
        if (id?.runId !== runId || id.isImported) {
          continue;
        }
        if (idle ? id.role !== "assistant" : id.id !== leaf || tip !== leaf) {
          continue;
        }
        const done = info?.lastRunId === runId && info.status === "done";
        if (
          !idle ||
          (info?.silentReplyRunId !== runId &&
            (revision || tip === id.id) &&
            (!replyId || replyId === id.id) &&
            isCompletedAssistantReply(message, runId, done || Boolean(replyId)))
        ) {
          anchor = id.id;
        }
        break;
      }
      if (!anchor || !isCapturedInterrupt(current) || !onBranch()) {
        const write = deliveryStateWriter(host, options.storageMode ?? "durable", item.id);
        const retry = onBranch() && (!sessionId || (original && !idle && (busy || !ids?.length)));
        if (retry) {
          branch.set(item.id, { runId, busy, replyId, revision });
          const read = getChatHistoryLoadState(host);
          const transient = !loaded && read.phase === "failed" && read.retryable;
          const superseded =
            !loaded &&
            verification?.phase === "in-flight" &&
            verification.refresh &&
            getAcceptedChatHistorySession(host)?.lifecycleRevision === revision;
          const waiting =
            original || ((transient || superseded) && host.currentSessionId === item.sessionId);
          if (waiting && isCapturedInterrupt(current) && options.retryGuard) {
            if (busy) {
              options.retryGuard.awaitingIdle = true;
              return null;
            }
            if (transient && interrupt.retryAfterMs !== undefined) {
              options.retryGuard.interruptDelayMs = interrupt.retryAfterMs;
              return null;
            }
          }
        }
        const error = t(retry ? "chat.sendErrors.unverified" : "chat.sendErrors.activeLeafChanged");
        return write("held", error) ? (false as const) : ("storage-failed" as const);
      }
      if (idle) {
        interrupt.replyId = anchor;
      }
      interrupt.subscription = subscription;
      const atLeaf = () => host.chatRunId === run && host.chatDisplayedLeafEntryId === leaf;
      options.canDispatch = () =>
        connectionIsCurrent() && ownsTarget() && inSession() && onBranch() && atLeaf();
      return { item: current, expectedLeafEntryId: anchor };
    }
    if (!loaded) {
      if (branchChange) {
        const write = deliveryStateWriter(host, options?.storageMode ?? "durable", item.id);
        if (!write(queuedChatRejectionState(item), t("chat.sendErrors.activeLeafChanged"))) {
          return "storage-failed" as const;
        }
      }
      return null;
    }
    const settled = getChatHistoryLoadState(host);
    const session =
      settled.phase === "committed" ? settled.sessionInfo : getAcceptedChatHistorySession(host);
    const ready =
      current.queueMode &&
      !current.replacesQueued &&
      !isCapturedInterrupt(current) &&
      current.sendState !== "failed" &&
      !current.sendAttempts &&
      session?.hasActiveRun === false &&
      !canJoinSessionTurn(host, current.queueMode)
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
  return (sendState: ChatQueueItem["sendState"], sendError?: string) =>
    updateQueuedSendItem(host, storageMode, id, (item) => {
      if (item.sendState === "held" && !(isCapturedInterrupt(item) && sendState === "held")) {
        return item;
      }
      if (sendState === "failed" && isCapturedInterrupt(item)) {
        const { sendAttempts, sendRequestStartedAtMs } = beforeAttempt ?? item;
        return { ...item, sendAttempts, sendRequestStartedAtMs, sendError, sendState: "held" };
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
  if (refresh && resolveChatRefreshSendLeaf(host, refresh) === undefined) {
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
  const interrupt = options?.interrupted && !hasAttemptedChatDelivery(current);
  if (isCapturedInterrupt(current) && !(interrupt && options?.canDispatch?.())) {
    const key = current.sendAttempts ? "chat.queue.checkReceipt" : "chat.queue.destinationMismatch";
    return setState("held", t(key)) ? "pending" : storageFailed();
  }
  if (!hasValidQueuedRoutingSessionKey(current, scope)) {
    return setState("held", t("chat.queue.destinationMismatch")) ? "pending" : storageFailed();
  }
  if (
    (current.sendState === "held" && !(interrupt && sameQueuedDeliveryVersion(current, item))) ||
    isQueuedMessageBeingEdited(host, current.id) ||
    isChatQueueItemPaused(host, scope, current)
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
      !current.sendAttempts &&
      routeVisible(current.agentId) &&
      (isChatBusy(host) ||
        (options?.idleConfirmed ? hasDirectSessionRun(host) : canSteerSessionTurn(host)) ||
        (refresh && getAcceptedChatHistorySession(host)?.hasActiveRun)))
  ) {
    if (current.retryLifecycleRevision !== undefined && !current.offlineTarget) {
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
  repair?: Promise<boolean>,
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
  let pendingSettings =
    repair ?? options?.pendingSettings ?? readPending(host, route, item.agentId);
  let current = pendingSettings ? readQueuedMessageById(host, item.id) : item;
  const unconfirmedRetry = queuedChatRejectionState(item) === "held";
  let barrierWriteFailed = false;

  while (pendingSettings && !consumed.has(pendingSettings)) {
    if (options?.interrupted) {
      if (!(await pendingSettings)) {
        return "pending";
      }
      consumed.add(pendingSettings);
      pendingSettings = getPendingChatPickerPatch(host, route, item.agentId);
      continue;
    }
    if (current?.sendState === "held") {
      return "pending";
    }
    if (!repair && !unconfirmedRetry && current?.sendState !== "waiting-model") {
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
    if (
      repair &&
      (!options?.refreshTarget ||
        !host.connected ||
        !matchesChatSendTarget(host, options.refreshTarget.history) ||
        !current ||
        !sameQueuedDeliveryVersion(current, item) ||
        isQueuedMessageBeingEdited(host, item.id))
    ) {
      return "pending";
    }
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
      if (pendingSettings === repair) {
        const error = host.chatError ?? t("chat.modelControls.modelsUnavailable");
        if (!setState(queuedChatRejectionState(item), error)) {
          return reportStorageFailure();
        }
        surfaceChatDeliveryFailure(host, queueSessionKey, item.agentId, error, {
          inline: storageMode === "durable",
          routingSessionKey,
          presentationSessionKey: options?.routingSessionKey,
        });
        return "failed";
      }
      if (unconfirmedRetry) {
        return setState("held", INTERRUPTED_SETTINGS_WAIT_ERROR)
          ? "pending"
          : reportStorageFailure();
      }
      const restored =
        routeVisible(current.agentId) && restoreRejectedChatDelivery(host, current, options);
      if (restored) {
        if (!host.chatError) {
          setChatError(host, INTERRUPTED_SETTINGS_WAIT_ERROR);
        }
      } else if (!setState("failed", INTERRUPTED_SETTINGS_WAIT_ERROR)) {
        return reportStorageFailure();
      }
      return barrierWriteFailed ? "storage-failed" : "failed";
    }
    pendingSettings = readPending(host, route, current.agentId);
  }
  if (consumed.size && !repair && !unconfirmedRetry) {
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
