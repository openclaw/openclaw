import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import { CHAT_SEND_REQUIRE_IDLE } from "../../../../packages/gateway-protocol/src/server-capabilities.ts";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { pendingReconnectDispatch } from "../../app/connection-bootstrap.ts";
import { t } from "../../i18n/index.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  hasValidQueuedRoutingSessionKey,
  unconfirmedChatSend,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import {
  listStoredChatOutboxes,
  type StoredChatOutbox,
} from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isGatewayCapabilityAdvertised } from "../../lib/gateway-methods.ts";
import { isSessionTurnOpen } from "../../lib/session-run-state.ts";
import {
  visibleSessionMatches,
  visibleStoredSessionMatches,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
} from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import type { ChatCommandTarget } from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import { type ChatRefreshSendTarget, getChatHistoryLoadState } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  consumeChatOutboxRetry,
  type RetryGuard,
  releaseIdleChatOutboxRetry,
  scheduleChatOutboxRetry,
  settleChatOutboxRetry,
} from "./chat-outbox-retry.ts";
import {
  captureOfflineDelivery,
  chatOutboxConversationKey,
  chatOutboxDeliveryTarget,
  collectChatOutboxes,
  noteRecoveryPane,
  readChatOutboxLane,
} from "./chat-outbox-scopes.ts";
import {
  storedChatProviderReviewRow,
  chatProviderReviewRow,
  holdProviderReviewQueuedInputs,
} from "./chat-provider-review.ts";
import { chatOutboxHead, chatOutboxRequiresIdle } from "./chat-queue-pause.ts";
import { readQueuedMessageById, removeQueuedMessage, updateQueuedMessage } from "./chat-queue.ts";
import { retainReconnectReply } from "./chat-reconnect-reply.ts";
import type { PendingComposerSnapshot } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import { reconnectSafeQueuedSendState } from "./chat-send-eligibility.ts";
import {
  storedChatSendHoldReason,
  chatSendHoldReason,
  chatOfflineQueueStorageError,
  chatConnectionPendingReason,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { hasOpenSessionTurn, isChatBusy } from "./run-lifecycle.ts";

export type StoredChatOutboxReadiness =
  | "stop"
  | "blocked"
  | "continue"
  | {
      status: "send";
      item: ChatQueueItem;
      admission?: "described" | "guarded";
      backgroundRetryLeaf?: string | null;
    };

export type QueuedChatSendResult = "sent" | "pending" | "failed" | "storage-failed";
export type QueuedChatStorageMode = "durable" | "memory";
export type QueuedChatSendOptions = PendingComposerSnapshot & {
  allowActiveRunSend?: boolean;
  idleConfirmed?: boolean;
  userInitiated?: boolean;
  refreshTarget?: ChatRefreshSendTarget;
  queueModePendingHistory?: boolean;
  canDispatch?: () => boolean;
  drainSignal?: AbortSignal;
  retryAbortedAttempt?: string;
  retryGuard?: RetryGuard;
  offlineAdmission?: {
    mode: "history" | "described" | "guarded";
    isCurrent: () => boolean;
  };
  expectedLeafEntryId?: string | null;
  verifyBackgroundRetry?: (item: ChatQueueItem) => Promise<StoredChatOutboxReadiness>;
  pendingSettings?: Promise<boolean>;
  restoreOnTerminalFailure?: boolean;
  routingSessionKey?: string;
  storageMode?: QueuedChatStorageMode;
  target?: ChatCommandTarget;
};

export type ChatOutboxDrainDependencies = {
  sendQueuedChatMessage: (
    host: ChatHost,
    id: string,
    opts?: QueuedChatSendOptions,
    queuedSessionKey?: string,
  ) => Promise<QueuedChatSendResult>;
};

type StoredChatOutboxDrainLane = {
  owner: { host: ChatHost; connectionEpoch: number | undefined };
  freshAdmissions: Set<string>;
  host: ChatHost;
  outcomes: Map<string, QueuedChatSendResult>;
  pendingOptions: Map<string, QueuedChatSendOptions>;
  promise: Promise<void>;
  reconcileActiveRun: boolean;
  rerun: boolean;
  wakeReceiptScan?: () => void;
  waitingForVisibleOwner?: Set<string>;
  commandLoad?: { isVisible: (host: ChatHost) => boolean; isCurrent: () => boolean };
  deferredWakes?: Map<ChatHost, () => Promise<QueuedChatSendResult | undefined> | undefined>;
};

const observedOutboxEvents = new WeakMap<GatewayBrowserClient, WeakSet<GatewayEventFrame>>();

const storedChatOutboxLanes = new WeakMap<
  GatewayBrowserClient,
  Map<string, StoredChatOutboxDrainLane>
>();

export function scheduleStoredChatOutboxRetry(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  delayMs: number,
  dependencies: ChatOutboxDrainDependencies,
  guard?: RetryGuard,
  key = storedChatOutboxScopeKey(scope),
) {
  scheduleChatOutboxRetry(
    host,
    key,
    delayMs,
    (owner) => void scheduleStoredChatOutboxDrain(owner, scope, dependencies),
    guard,
  );
}

async function reconcileStoredChatOutboxHead(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  dependencies: ChatOutboxDrainDependencies,
  reconcileActiveRun = false,
  ownsOfflineDelivery?: () => boolean,
  verifyRetry = false,
  drainSignal?: AbortSignal,
): Promise<StoredChatOutboxReadiness> {
  const client = host.client;
  const connectionEpoch = host.connectionEpoch;
  if (!client || !host.connected || drainSignal?.aborted) {
    return "stop";
  }
  const ownerKey = outboxOwnerKey(host);
  const ownsConnection = () =>
    host.connected &&
    host.client === client &&
    host.connectionEpoch === connectionEpoch &&
    outboxOwnerKey(host) === ownerKey;
  const isCurrent = () => !drainSignal?.aborted && ownsConnection();
  const routingSessionKey = item.routingSessionKey;
  if (!hasValidQueuedRoutingSessionKey(item, outbox)) {
    if (
      updateQueuedMessage(host, item.id, (entry) => ({
        ...entry,
        sendState: "held",
        sendError: t("chat.queue.destinationMismatch"),
      }))
    ) {
      return "blocked";
    }
    surfaceChatDeliveryFailure(
      host,
      outbox.sessionKey,
      outbox.agentId,
      chatOfflineQueueStorageError(),
      { routingSessionKey },
    );
    return "stop";
  }
  const { route, keysMatch } = chatOutboxDeliveryTarget(outbox, item);
  if (
    (routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason)(
      host,
      route,
      false,
      outbox.agentId,
    )
  ) {
    return "blocked";
  }
  const requiresIdle = chatOutboxRequiresIdle(item);
  if (!requiresIdle && !verifyRetry) {
    return { status: "send", item };
  }
  if (requiresIdle && !reconcileActiveRun) {
    const row =
      !isUiGlobalSessionKey(outbox.sessionKey) || host.sessions.state.agentId === outbox.agentId
        ? host.sessions.state.result?.sessions.find((session) => keysMatch(session.key, route))
        : undefined;
    if (row && isSessionTurnOpen(row)) {
      return "blocked";
    }
  }
  // An anchored offline send carries its saved conversation and branch for the Gateway to check.
  const anchored = Boolean(
    !verifyRetry &&
    item.offlineTarget &&
    item.sessionId &&
    item.expectedLeafEntryId?.trim() &&
    item.sendRunId &&
    item.sendAttempts === 0 &&
    (item.sendState === "waiting-reconnect" || item.sendState === "waiting-idle") &&
    !item.intent &&
    !item.localCommandName &&
    !/^\s*[!/]/u.test(item.text) &&
    !host.chatRunId &&
    visibleDeliverySessionMatches(host, outbox, routingSessionKey),
  );
  if (anchored && isGatewayCapabilityAdvertised(host, CHAT_SEND_REQUIRE_IDLE)) {
    return isChatBusy(host) ? "blocked" : { status: "send", item, admission: "guarded" };
  }
  const description = anchored
    ? client
        .request<{ session?: GatewaySessionRow }>(
          "sessions.describe",
          { key: route, ...(outbox.agentId ? { agentId: outbox.agentId } : {}) },
          { timeoutMs: DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS },
        )
        .then(
          (reply) => reply?.session,
          () => undefined,
        )
    : undefined;
  let recovery: typeof import("./chat-outbox-readiness.ts");
  try {
    recovery = await import("./chat-outbox-readiness.ts");
  } catch (error) {
    if (isCurrent()) {
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, formatUiError(error), {
        routingSessionKey,
      });
    }
    return "stop";
  }
  if (!isCurrent()) {
    return "stop";
  }
  const receipt = unconfirmedChatSend(item);
  const key = receipt && JSON.stringify([item.id, receipt, connectionEpoch]);
  if (key && consumeChatOutboxRetry(host, key, false)) {
    return "blocked";
  }
  const resolveOwner = () =>
    ownsConnection() && readQueuedMessageById(host, item.id)?.sendRunId === receipt
      ? host
      : undefined;
  const guard = key ? { resolveOwner } : undefined;
  const result = await recovery.reconcileStoredChatOutboxHead(
    host,
    outbox,
    item,
    client,
    isCurrent,
    (ms) => scheduleStoredChatOutboxRetry(host, outbox, ms, dependencies, guard, key),
    ownsOfflineDelivery,
    description,
  );
  if (key) {
    settleChatOutboxRetry(client, key);
  }
  return result;
}

export function chatOutboxItemWaits(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  joinsActiveRun = false,
): boolean {
  if (reconnectSafeQueuedSendState(host) === "waiting-reconnect") {
    return true;
  }
  if (item.queueMode === "steer" || item.queueMode === "interrupt") {
    return false;
  }
  if (!joinsActiveRun && (isChatBusy(host) || hasOpenSessionTurn(host))) {
    return true;
  }
  const outbox = readChatOutboxLane(host, scope);
  if (!outbox) {
    return false;
  }
  const conversation = chatOutboxConversationKey(host, outbox, item);
  const head = chatOutboxHead(
    host,
    outbox.queue,
    (entry) => chatOutboxConversationKey(host, outbox, entry) === conversation,
    scope,
  );
  return head !== undefined && head.id !== item.id;
}

async function drainStoredChatOutbox(
  lane: StoredChatOutboxDrainLane,
  scope: StoredChatOutboxScope,
  dependencies: ChatOutboxDrainDependencies,
): Promise<void> {
  // Destinations share legacy custody buckets, but only block their own effective FIFO.
  const blockedRoutes = new Set<string>();
  const skippedItemIds = new Set<string>();
  const scopeKey = storedChatOutboxScopeKey(scope);
  let retryDeferred = false;
  const pendingReceipts = new Set<string>();
  let deferredCommands: Set<string> | undefined;
  const scan = new AbortController();
  let receiptError: { cause: unknown } | undefined;
  const stop = () => {
    if (scan.signal.aborted) {
      return;
    }
    scan.abort();
    // A global failure cannot spend peer wakes recorded before it.
    lane.waitingForVisibleOwner = undefined;
    lane.rerun = false;
  };
  let executeQueuedCommand:
    | (typeof import("./chat-command-dispatch.runtime.ts"))["executeQueuedChatCommand"]
    | undefined;
  while (true) {
    if (receiptError) {
      throw receiptError.cause;
    }
    const host = lane.host;
    // Recovery can be revoked across an awaited read. Do not resolve a new
    // outbox owner until its connection scope is ready again.
    if (
      scan.signal.aborted ||
      !host.connected ||
      !host.client ||
      host.gatewayWorkPaused ||
      chatConnectionPendingReason(host) ||
      chatOutboxOwner(host).admissions.has(scope)
    ) {
      return stop();
    }
    const outbox = readChatOutboxLane(host, scope);
    if (!outbox) {
      return;
    }
    const eligible = (entry: ChatQueueItem) => {
      if (skippedItemIds.has(entry.id)) {
        return false;
      }
      const key = chatOutboxConversationKey(host, outbox, entry);
      return key === undefined || (!blockedRoutes.has(key) && !pendingReceipts.has(key));
    };
    const receipt = outbox.queue.find((entry) => eligible(entry) && unconfirmedChatSend(entry));
    const priority = outbox.queue.filter(
      (entry) =>
        lane.freshAdmissions.has(entry.id) &&
        (entry.queueMode === "steer" ||
          entry.queueMode === "interrupt" ||
          (entry.intent && lane.pendingOptions.get(entry.id)?.allowActiveRunSend)) &&
        eligible(entry),
    );
    if (receipt && priority.length) {
      const owner = chatOutboxOwner(host);
      const key = chatOutboxConversationKey(host, outbox, receipt);
      const connected = captureChatConnectionOwner(host);
      const { currentSessionId, sessions, sessionKey } = host;
      for (const entry of priority) {
        if (entry === receipt || !key || chatOutboxConversationKey(host, outbox, entry) !== key) {
          continue;
        }
        const { id, queueMode } = entry;
        const options = lane.pendingOptions.get(id);
        lane.freshAdmissions.delete(id);
        lane.pendingOptions.delete(id);
        owner.deferredPriorities.set(id, {
          host,
          after: receipt.id,
          resume() {
            if (
              !connected() ||
              host.sessions !== sessions ||
              host.sessionKey !== sessionKey ||
              host.currentSessionId !== currentSessionId ||
              outboxOwnerKey(host) !== owner.ownerGatewayKey
            ) {
              return;
            }
            const current = readQueuedMessageById(host, id);
            const expected =
              entry.sendState === "submitting" && current?.sendState === "waiting-idle"
                ? { ...entry, sendState: "waiting-idle" as const }
                : entry;
            if (
              current &&
              current.queueMode === queueMode &&
              sameQueuedDeliveryVersion(current, expected)
            ) {
              void scheduleStoredChatOutboxDrain(host, scope, dependencies, id, options);
            }
          },
        });
      }
    }
    const dispatch = pendingReconnectDispatch(host.client);
    const selected = dispatch && outbox.queue.find((entry) => entry.sendRunId === dispatch.runId);
    const preferred = selected && chatOutboxConversationKey(host, outbox, selected);
    const storedItem =
      receipt ??
      priority[0] ??
      (preferred === undefined
        ? undefined
        : chatOutboxHead(
            host,
            outbox.queue,
            (entry) =>
              eligible(entry) && chatOutboxConversationKey(host, outbox, entry) === preferred,
            scope,
            lane.freshAdmissions,
          )) ??
      chatOutboxHead(host, outbox.queue, eligible, scope, lane.freshAdmissions);
    if (!storedItem) {
      if (!pendingReceipts.size) {
        return;
      }
      if (lane.rerun) {
        lane.rerun = false;
        blockedRoutes.clear();
        deferredCommands = undefined;
        skippedItemIds.clear();
        retryDeferred = false;
        continue;
      }
      const wake = Promise.withResolvers<void>();
      lane.wakeReceiptScan = wake.resolve;
      await wake.promise;
      lane.wakeReceiptScan = undefined;
      continue;
    }
    const freshItem = lane.freshAdmissions.has(storedItem.id);
    const item = freshItem
      ? (readQueuedMessageById(host, storedItem.id) ?? storedItem)
      : storedItem;
    const routeKey = chatOutboxConversationKey(host, outbox, item);
    if (routeKey === undefined) {
      // Durable decoding already records the hold; preserve its existing visible reason.
      if (
        (item.sendState !== "held" || !item.sendError) &&
        !updateQueuedMessage(host, item.id, (entry) => ({
          ...entry,
          sendState: "held",
          sendError: t("chat.queue.destinationMismatch"),
        }))
      ) {
        return stop();
      }
      // Invalid provenance owns no route; retain it and skip only this row for the pass.
      skippedItemIds.add(item.id);
      continue;
    }
    const routingSessionKey = item.routingSessionKey;
    const { route, reviewedRetry, matches } = chatOutboxDeliveryTarget(outbox, item);
    const holdReason =
      routingSessionKey === undefined ? storedChatSendHoldReason : chatSendHoldReason;
    const readReview =
      routingSessionKey === undefined ? storedChatProviderReviewRow : chatProviderReviewRow;
    const blockRoute = () => {
      blockedRoutes.add(routeKey);
    };
    const review = readReview(host, route, outbox.agentId);
    if (review?.providerReview) {
      if (!holdProviderReviewQueuedInputs(host, review.key, review.agentId ?? outbox.agentId)) {
        surfaceChatDeliveryFailure(
          host,
          outbox.sessionKey,
          outbox.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey },
        );
        return stop();
      }
      blockRoute();
      continue;
    }
    if (holdReason(host, route, false, outbox.agentId)) {
      blockRoute();
      continue;
    }
    const visible = matches(host, route, outbox.agentId);
    // A pending retry keeps its head waiting; only that input's own admission replaces the timer.
    if (
      !(freshItem && retryDeferred) &&
      consumeChatOutboxRetry(host, scopeKey, visible, freshItem ? item.id : undefined)
    ) {
      retryDeferred = true;
      blockRoute();
      continue;
    }
    const holds = chatOutboxOwner(host).savedInputs;
    const proof = holds.get(item.id);
    const saved = proof?.item.sendRunId === item.sendRunId && proof;
    const savedAttempt =
      saved && item.sendState === "waiting-idle"
        ? { ...saved.item, sendState: item.sendState }
        : saved && saved.item;
    const checkReceipt = Boolean(unconfirmedChatSend(item));
    if (item.sendState === "failed" && !freshItem) {
      blockRoute();
      continue;
    }
    if (
      (savedAttempt && !sameQueuedDeliveryVersion(item, savedAttempt)) ||
      (!freshItem && chatOutboxOwner(host).hasPendingSubmission(outbox, storedItem)) ||
      (item.sendState === "held" &&
        !checkReceipt &&
        !(
          freshItem &&
          item.retryAbortedAttempt &&
          lane.pendingOptions.get(item.id)?.retryAbortedAttempt === item.retryAbortedAttempt
        )) ||
      item.sendState === "executing-command" ||
      (item.sendState === "waiting-model" && !lane.pendingOptions.has(item.id)) ||
      isQueuedMessageBeingEdited(host, item.id)
    ) {
      chatOutboxOwner(host).syncHost(host);
      blockRoute();
      continue;
    }
    if (saved && (!visible || saved.current?.() !== false)) {
      retainReconnectReply(host, item.sendRunId, scope, routingSessionKey, item.sessionId);
      if (removeQueuedMessage(host, item.id) !== "removed") {
        surfaceChatDeliveryFailure(host, route, scope.agentId, t("chat.queue.cleanupFailed"), item);
        return stop();
      }
      continue;
    }
    holds.delete(item.id);
    if (item.localCommandName && !checkReceipt) {
      if (pendingReceipts.size) {
        (deferredCommands ??= new Set()).add(routeKey);
        blockRoute();
        continue;
      }
      // Commands execute against the current pane, including a legacy row's stored destination.
      const commandVisible = visibleSessionMatches(host, route, outbox.agentId);
      if (!commandVisible || isChatBusy(host)) {
        if (!commandVisible) {
          // A shared frame is deduped across panes; retain every destination awaiting its owner.
          (lane.waitingForVisibleOwner ??= new Set()).add(route);
        }
        lane.freshAdmissions.delete(item.id);
        lane.pendingOptions.delete(item.id);
        blockRoute();
        continue;
      }
      if (!executeQueuedCommand) {
        const load = {
          isVisible: (candidate: ChatHost) =>
            visibleSessionMatches(candidate, route, outbox.agentId),
          isCurrent: captureChatConnectionOwner(host),
        };
        // Shared storage buckets cannot identify the pane owning an in-flight command load.
        lane.commandLoad = load;
        const client = host.client;
        const ownerKey = outboxOwnerKey(host);
        const presentationKey = host.sessionKey;
        const currentLoadOwner = () => {
          const current = lane.host;
          if (
            outboxOwnerKey(current) !== ownerKey ||
            !load.isCurrent() ||
            !load.isVisible(current) ||
            current.client !== client ||
            (current === host &&
              !visibleDeliverySessionMatches(host, outbox, routingSessionKey, presentationKey))
          ) {
            return undefined;
          }
          return current;
        };
        const itemIsCurrent = (currentHost: ChatHost) => {
          const current = freshItem
            ? readQueuedMessageById(currentHost, item.id)
            : readChatOutboxLane(currentHost, scope)?.queue.find((entry) => entry.id === item.id);
          return current != null && sameQueuedDeliveryVersion(current, item);
        };
        try {
          const { executeQueuedChatCommand } = await import("./chat-command-dispatch.runtime.ts");
          const currentHost = currentLoadOwner();
          if (!currentHost) {
            return stop();
          }
          if (!itemIsCurrent(currentHost)) {
            return;
          }
          executeQueuedCommand = executeQueuedChatCommand;
        } catch (error) {
          const currentHost = currentLoadOwner();
          if (!currentHost || !itemIsCurrent(currentHost)) {
            return stop();
          }
          const message = formatUiError(error);
          const updated = updateQueuedMessage(currentHost, item.id, (entry) => ({
            ...entry,
            sendState: "failed",
            sendError: message,
          }));
          surfaceChatDeliveryFailure(
            currentHost,
            outbox.sessionKey,
            outbox.agentId,
            updated ? message : chatOfflineQueueStorageError(),
            { routingSessionKey, presentationSessionKey: currentHost.sessionKey },
          );
          if (!updated) {
            return stop();
          }
          // A recorded command failure blocks its route, not unrelated inputs or fresh peer wakes.
          lane.freshAdmissions.delete(item.id);
          lane.pendingOptions.delete(item.id);
          lane.outcomes.set(item.id, "failed");
          blockRoute();
          continue;
        } finally {
          lane.commandLoad = undefined;
        }
        // Loading cannot consume admission or claim a command. Re-read the queue and all gates.
        continue;
      }
      const commandOwnerIsCurrent = captureChatConnectionOwner(host);
      const commandOwnerKey = outboxOwnerKey(host);
      const result = await executeQueuedCommand(
        host,
        outbox,
        item,
        lane,
        dependencies.sendQueuedChatMessage,
        () => reconcileStoredChatOutboxHead(host, outbox, item, dependencies),
      );
      // Deferral may outlive its account; never continue the scan in a replacement owner.
      if (
        !commandOwnerIsCurrent() ||
        outboxOwnerKey(host) !== commandOwnerKey ||
        result === "stop"
      ) {
        return stop();
      }
      if (result === "blocked") {
        blockRoute();
      }
      continue;
    }
    if (isUiGlobalSessionKey(outbox.sessionKey) && !outbox.agentId) {
      lane.freshAdmissions.delete(item.id);
      lane.pendingOptions.delete(item.id);
      return stop();
    }
    const freshAdmission = lane.freshAdmissions.delete(item.id);
    const pendingOptions = lane.pendingOptions.get(item.id);
    const offline =
      storedItem.offlineTarget && storedItem.sendAttempts === 0
        ? captureOfflineDelivery(host, scope, routingSessionKey)
        : undefined;
    const transferOfflineHead = () => {
      const next = offline?.resolve();
      if (!next) {
        return false;
      }
      lane.host = next;
      return true;
    };
    if (offline && !offline.isCurrent()) {
      if (transferOfflineHead()) {
        continue;
      }
      return stop();
    }
    let acceptedItem = item;
    let idleConfirmed = false;
    let offlineAdmission: QueuedChatSendOptions["offlineAdmission"];
    const backgroundRetry = !visible && reviewedRetry;
    const retryPane =
      visible && reviewedRetry ? (pendingOptions?.routingSessionKey ?? host.sessionKey) : undefined;
    const reconcileActiveRun = lane.reconcileActiveRun;
    if (!freshAdmission || !visible) {
      lane.reconcileActiveRun = false;
    }
    if (checkReceipt || (!backgroundRetry && (!freshAdmission || !visible))) {
      const readiness = reconcileStoredChatOutboxHead(
        host,
        outbox,
        storedItem,
        dependencies,
        reconcileActiveRun,
        offline?.isCurrent,
        checkReceipt,
        scan.signal,
      );
      if (checkReceipt) {
        blockRoute();
        pendingReceipts.add(routeKey);
        const settle = (result: StoredChatOutboxReadiness) => {
          pendingReceipts.delete(routeKey);
          if (result === "continue") {
            blockedRoutes.delete(routeKey);
          } else if (result === "stop") {
            stop();
          }
          if (!pendingReceipts.size) {
            deferredCommands?.forEach((key) => blockedRoutes.delete(key));
            deferredCommands = undefined;
          }
          lane.wakeReceiptScan?.();
        };
        void readiness.then(settle, (cause: unknown) => {
          receiptError = { cause };
          settle("stop");
        });
        continue;
      }
      const reconciled = await readiness;
      if (scan.signal.aborted) {
        continue;
      }
      if (reconciled === "stop" || reconciled === "blocked") {
        if (offline && !offline.isCurrent() && transferOfflineHead()) {
          continue;
        }
        if (reconciled === "stop") {
          return stop();
        }
        blockRoute();
        continue;
      }
      if (reconciled === "continue") {
        continue;
      }
      acceptedItem = reconciled.item;
      idleConfirmed = true;
      if (offline) {
        offlineAdmission = {
          mode: reconciled.admission ?? "history",
          isCurrent: offline.isCurrent,
        };
        if (!offline.isCurrent()) {
          if (transferOfflineHead()) {
            continue;
          }
          return stop();
        }
      }
    }
    const currentOutbox = readChatOutboxLane(host, scope);
    const currentItem = freshAdmission
      ? readQueuedMessageById(host, item.id)
      : currentOutbox?.queue.find((entry) => entry.id === item.id);
    if (!currentOutbox || !currentItem || !sameQueuedDeliveryVersion(currentItem, acceptedItem)) {
      lane.pendingOptions.delete(item.id);
      continue;
    }
    chatOutboxOwner(host).syncHost(host);
    const waitingForHistory = visible && !currentItem.sendAttempts && host.chatLoading;
    const sendOwnerIsCurrent = captureChatConnectionOwner(host);
    const sendOwnerKey = outboxOwnerKey(host);
    const sendingClient = host.client;
    const verifyBackgroundRetry = backgroundRetry
      ? (current: ChatQueueItem) =>
          sendOwnerIsCurrent() && outboxOwnerKey(host) === sendOwnerKey
            ? reconcileStoredChatOutboxHead(
                host,
                outbox,
                current,
                dependencies,
                reconcileActiveRun,
                offline?.isCurrent,
                true,
                scan.signal,
              )
            : Promise.resolve("stop" as const)
      : undefined;
    const retryGuard: RetryGuard = {
      matchesSession: (sessionKey) => areUiSessionKeysEquivalent(sessionKey, route),
    };
    const result = await dependencies.sendQueuedChatMessage(
      host,
      item.id,
      {
        ...pendingOptions,
        drainSignal: scan.signal,
        idleConfirmed,
        retryGuard,
        ...(offlineAdmission ? { offlineAdmission, routingSessionKey: host.sessionKey } : {}),
        ...(retryPane ? { routingSessionKey: retryPane } : {}),
        ...(!visible
          ? { routingSessionKey: backgroundRetry ? route : undefined, verifyBackgroundRetry }
          : {}),
        ...(chatOutboxOwner(host).hasVolatile(host, item.id) ? { storageMode: "memory" } : {}),
      },
      outbox.sessionKey,
    );
    if (!sendOwnerIsCurrent() || outboxOwnerKey(host) !== sendOwnerKey) {
      // An unsent offline head follows the pane that still shows its conversation.
      const next = offlineAdmission && result === "pending" ? offline?.resolve() : undefined;
      const unsent = next
        ? readChatOutboxLane(next, scope)?.queue.find((entry) => entry.id === item.id)
        : undefined;
      if (
        !next ||
        unsent?.sendAttempts !== 0 ||
        (unsent.sendState !== "waiting-idle" && unsent.sendState !== "waiting-reconnect")
      ) {
        return stop();
      }
      lane.outcomes.set(item.id, result);
      lane.pendingOptions.delete(item.id);
      lane.host = next;
      continue;
    }
    lane.outcomes.set(item.id, result);
    lane.pendingOptions.delete(item.id);
    if (result === "storage-failed") {
      return stop();
    }
    if (result === "pending") {
      const current = readChatOutboxLane(host, scope)?.queue.find((entry) => entry.id === item.id);
      if (
        offlineAdmission?.mode === "guarded" &&
        current?.sendAttempts === 0 &&
        offline &&
        host.client === sendingClient
      ) {
        retryGuard.resolveOwner = offline.resolve;
      }
      if (
        !current ||
        current.orderKey !== item.orderKey ||
        (current.attachmentPayload?.key !== item.attachmentPayload?.key &&
          (current.sendAttempts ?? 0) === (item.sendAttempts ?? 0) &&
          !consumeChatOutboxRetry(host, scopeKey, visible))
      ) {
        continue;
      }
      if (
        offlineAdmission &&
        current.sendAttempts === 0 &&
        (current.sendState === "waiting-idle" || current.sendState === "waiting-reconnect") &&
        !offlineAdmission.isCurrent() &&
        transferOfflineHead()
      ) {
        continue;
      }
      if (!pendingOptions?.pendingSettings && lane.freshAdmissions.size === 0) {
        // Recovery may bind the physical session; retain only wakes for that accepted version.
        lane.rerun =
          lane.rerun &&
          waitingForHistory &&
          getChatHistoryLoadState(host).phase === "idle" &&
          sameQueuedDeliveryVersion(current, acceptedItem) &&
          !chatOutboxOwner(host).deferSubmissionWake(scope, current, () => {
            void scheduleStoredChatOutboxDrain(host, scope, dependencies);
          });
      }
      blockRoute();
      continue;
    }
  }
}

export async function scheduleStoredChatOutboxDrain(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  dependencies: ChatOutboxDrainDependencies,
  itemId?: string,
  options?: QueuedChatSendOptions,
  changed?: boolean,
  reconcileActiveRun = false,
): Promise<QueuedChatSendResult | undefined> {
  const client = host.client;
  if (!host.connected || !client) {
    return undefined;
  }
  const key = storedChatOutboxScopeKey(scope);
  const lanes = storedChatOutboxLanes.get(client) ?? new Map<string, StoredChatOutboxDrainLane>();
  storedChatOutboxLanes.set(client, lanes);
  const existing = lanes.get(key);
  const ownsScope = (candidate: ChatHost) =>
    existing?.commandLoad?.isVisible(candidate) ??
    (existing?.waitingForVisibleOwner
      ? [...existing.waitingForVisibleOwner].some((route) =>
          visibleSessionMatches(candidate, route, scope.agentId),
        )
      : visibleStoredSessionMatches(candidate, scope.sessionKey, scope.agentId));
  const candidateOwnsScope = ownsScope(host);
  if (candidateOwnsScope) {
    noteRecoveryPane(host);
  }
  if (existing) {
    existing.reconcileActiveRun ||= reconcileActiveRun;
    const ownerRequestedRecovery = existing.host === host;
    const ownerConnectionChanged =
      !existing.owner.host.connected ||
      existing.owner.host.client !== client ||
      existing.owner.connectionEpoch !== existing.owner.host.connectionEpoch;
    if (
      !existing.host.connected ||
      existing.host.client !== client ||
      (!ownsScope(existing.host) && candidateOwnsScope)
    ) {
      existing.host = host;
      if (existing.commandLoad) {
        existing.commandLoad.isCurrent = captureChatConnectionOwner(host);
      }
      existing.rerun ||= Boolean(existing.waitingForVisibleOwner?.size) && candidateOwnsScope;
    }
    existing.rerun ||=
      (changed ?? ownerRequestedRecovery) || Boolean(itemId) || ownerConnectionChanged;
    existing.wakeReceiptScan?.();
    if (itemId && options) {
      existing.pendingOptions.set(itemId, options);
    }
    if (itemId) {
      existing.freshAdmissions.add(itemId);
    }
    const isCurrent = captureChatConnectionOwner(host);
    const ownerKey = outboxOwnerKey(host);
    const continueWaiting = () => {
      if (
        !itemId &&
        existing.waitingForVisibleOwner?.size &&
        isCurrent() &&
        outboxOwnerKey(host) === ownerKey &&
        ownsScope(host)
      ) {
        return scheduleStoredChatOutboxDrain(
          host,
          scope,
          dependencies,
          undefined,
          undefined,
          changed,
          reconcileActiveRun,
        );
      }
      return undefined;
    };
    if (!itemId && existing.pendingOptions.size) {
      // Admission can await this callback. Retain one latest wake per pane without self-waiting.
      if (!existing.deferredWakes) {
        const wakes: NonNullable<StoredChatOutboxDrainLane["deferredWakes"]> = new Map();
        existing.deferredWakes = wakes;
        void existing.promise.then(
          () => Promise.allSettled([...wakes.values()].map(async (wake) => wake())),
          () => undefined,
        );
      }
      existing.deferredWakes.set(host, continueWaiting);
      return undefined;
    }
    await existing.promise;
    const continuing = continueWaiting();
    if (continuing) {
      return continuing;
    }
    return itemId ? existing.outcomes.get(itemId) : undefined;
  }
  const lane: StoredChatOutboxDrainLane = {
    owner: { host, connectionEpoch: host.connectionEpoch },
    freshAdmissions: new Set(itemId ? [itemId] : []),
    host,
    outcomes: new Map(),
    pendingOptions: new Map(itemId && options ? [[itemId, options]] : []),
    promise: Promise.resolve(),
    reconcileActiveRun,
    rerun: false,
  };
  lanes.set(key, lane);
  // Publish the real promise before scanning; completion retires the lane before a waiter resumes.
  lane.promise = Promise.resolve().then(async () => {
    try {
      do {
        lane.rerun = false;
        lane.waitingForVisibleOwner = undefined;
        lane.owner = { host: lane.host, connectionEpoch: lane.host.connectionEpoch };
        await drainStoredChatOutbox(lane, scope, dependencies);
      } while (lane.rerun);
      settleChatOutboxRetry(client, key);
    } finally {
      if (lanes.get(key) === lane) {
        lanes.delete(key);
      }
    }
  });
  await lane.promise;
  return itemId ? lane.outcomes.get(itemId) : undefined;
}

export async function resumeStoredChatOutboxes(
  host: ChatHost,
  dependencies: ChatOutboxDrainDependencies,
  event?: GatewayEventFrame,
) {
  const client = host.client;
  if (!host.connected || !client) {
    return;
  }
  const outboxes = collectChatOutboxes(host, event);
  const observed = observedOutboxEvents.get(client) ?? new WeakSet<GatewayEventFrame>();
  observedOutboxEvents.set(client, observed);
  const changed = event ? !observed.has(event) : undefined;
  if (event && outboxes.length > 0) {
    observed.add(event);
  }
  const session = changed ? readSessionChangedEvent(event?.payload) : null;
  await Promise.allSettled(
    outboxes
      .filter(
        (outbox) =>
          !event ||
          changed ||
          storedChatOutboxLanes.get(client)?.has(storedChatOutboxScopeKey(outbox)),
      )
      .map((outbox) => {
        const owner =
          session?.hasActiveRun === false
            ? releaseIdleChatOutboxRetry(client, storedChatOutboxScopeKey(outbox), session.key)
            : undefined;
        return scheduleStoredChatOutboxDrain(
          owner ?? host,
          outbox,
          dependencies,
          undefined,
          undefined,
          changed,
        );
      }),
  );
}

export async function flushStoredChatOutbox(
  host: ChatHost,
  dependencies: ChatOutboxDrainDependencies,
) {
  const outbox = listStoredChatOutboxes(host).find((candidate) =>
    visibleStoredSessionMatches(host, candidate.sessionKey, candidate.agentId),
  );
  if (outbox) {
    await scheduleStoredChatOutboxDrain(host, outbox, dependencies, undefined, undefined, true);
  }
}
