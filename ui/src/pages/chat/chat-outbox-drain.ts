import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { pendingReconnectDispatch } from "../../app/connection-bootstrap.ts";
import { t } from "../../i18n/index.ts";
import { isCapturedInterrupt } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { outboxOwnerKey } from "../../lib/chat/outbox-owner-registry.ts";
import {
  hasValidQueuedRoutingSessionKey,
  sameQueuedDeliveryVersion,
} from "../../lib/chat/outbox-store-codec.ts";
import {
  listStoredChatOutboxes,
  type StoredChatOutbox,
} from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { recordingTarget } from "../../lib/chat/recording-target.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { isSessionTurnOpen } from "../../lib/session-run-state.ts";
import {
  visibleSessionMatches,
  visibleStoredSessionMatches,
  visibleDeliverySessionMatches,
} from "../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  isUiGlobalSessionKey,
  resolveStoredUiConversationIdentity,
} from "../../lib/sessions/session-key.ts";
import { readSessionChangedEvent } from "../../lib/sessions/session-row-reconcile.ts";
import type { ChatCommandTarget } from "./chat-commands.ts";
import { captureChatConnectionOwner } from "./chat-connection-owner.ts";
import {
  chatHistoryRequests,
  type ChatInterruptTarget,
  type ChatRefreshSendTarget,
  getChatHistoryLoadState,
} from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import { CHAT_OUTBOX_RETRY_DEFAULT_MS } from "./chat-outbox-retry-delay.ts";
import {
  consumeChatOutboxRetry,
  hasPendingChatOutboxRetry,
  hasScheduledInterruptRetry,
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
import { chatOutboxRequiresIdle, isChatQueueItemPaused } from "./chat-queue-pause.ts";
import {
  anyChatOutboxPaneMatches,
  type ChatQueueScopedSessionHost,
  readQueuedMessageById,
  removeQueuedMessage,
  updateQueuedMessage,
} from "./chat-queue.ts";
import { retainReconnectReply } from "./chat-reconnect-reply.ts";
import type { ChatHost, PendingComposerSnapshot } from "./chat-send-contract.ts";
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

export function chatOutboxHead(
  host: ChatQueueScopedSessionHost,
  queue: readonly ChatQueueItem[],
  eligible: (entry: ChatQueueItem) => boolean,
  scope?: StoredChatOutboxScope,
  fresh?: ReadonlySet<string>,
) {
  const reviewOnly = (item: ChatQueueItem) => {
    const held = item.sendState === "held" || item.sendState === "failed";
    const unsent = !item.sendAttempts && item.sendRequestStartedAtMs === undefined;
    const bound = (pane: ChatQueueScopedSessionHost) => {
      const retry = chatHistoryRequests(pane).interruptRetries.get(item.id);
      if (!retry) {
        return retry === null;
      }
      const target = scope ?? {
        sessionKey: item.sessionKey ?? pane.sessionKey,
        agentId: item.agentId,
      };
      return hasScheduledInterruptRetry(pane, storedChatOutboxScopeKey(target), item.id);
    };
    const draft = held && unsent && isCapturedInterrupt(item);
    return draft && !anyChatOutboxPaneMatches(host, bound);
  };
  return queue.find(
    (entry) =>
      (fresh?.has(entry.id) ||
        (!isChatQueueItemPaused(host, scope, entry) &&
          !reviewOnly(entry) &&
          (entry.sendState !== "failed" || entry.localCommandName || entry.offlineTarget))) &&
      eligible(entry),
  );
}

export type StoredChatOutboxReadiness =
  | "stop"
  | "blocked"
  | "continue"
  | {
      status: "send";
      item: ChatQueueItem;
      backgroundRetryLeaf?: string | null;
      backgroundRevision?: string | null;
    };

export type QueuedChatSendResult = "sent" | "pending" | "failed" | "storage-failed";
export type QueuedChatStorageMode = "durable" | "memory";
export type QueuedChatSendOptions = PendingComposerSnapshot & {
  allowActiveRunSend?: boolean;
  idleConfirmed?: boolean;
  userInitiated?: boolean;
  refreshTarget?: ChatRefreshSendTarget;
  queueModePendingHistory?: boolean;
  interrupted?: ChatInterruptTarget & {
    branch: Map<string, ChatInterruptTarget | null>;
    subscription?: Promise<boolean>;
    retryAfterMs?: number;
  };
  canDispatch?: () => boolean;
  retryGuard?: RetryGuard;
  offlineAdmission?: { isCurrent: () => boolean };
  expectedLeafEntryId?: string | null;
  backgroundRevision?: string | null;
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
) {
  const key = storedChatOutboxScopeKey(scope);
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
): Promise<StoredChatOutboxReadiness> {
  const client = host.client;
  const connectionEpoch = host.connectionEpoch;
  if (!client || !host.connected) {
    return "stop";
  }
  const ownerKey = outboxOwnerKey(host);
  const isCurrent = () =>
    host.connected &&
    host.client === client &&
    host.connectionEpoch === connectionEpoch &&
    outboxOwnerKey(host) === ownerKey;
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
  if (!requiresIdle && !verifyRetry && !item.sendError && !recordingTarget(item.attachments)) {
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
  return recovery.reconcileStoredChatOutboxHead(
    host,
    outbox,
    item,
    client,
    isCurrent,
    (delayMs: number) => scheduleStoredChatOutboxRetry(host, outbox, delayMs, dependencies),
    ownsOfflineDelivery,
    verifyRetry,
  );
}

function chatOutboxHeadBlocker(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  lane: StoredChatOutboxDrainLane | undefined,
  retryPending: (freshId?: string) => boolean,
): GatewaySessionRow | "hold" | "retry" | "sync" | undefined {
  const { id, sendState, routingSessionKey } = item;
  const route = routingSessionKey ?? scope.sessionKey;
  const stored = routingSessionKey === undefined;
  const readReview = stored ? storedChatProviderReviewRow : chatProviderReviewRow;
  const review = readReview(host, route, scope.agentId);
  if (review?.providerReview) {
    return review;
  }
  const holdReason = stored ? storedChatSendHoldReason : chatSendHoldReason;
  if (holdReason(host, route, false, scope.agentId)) {
    return "hold";
  }
  const fresh = lane?.freshAdmissions.has(id);
  if (retryPending(fresh ? id : undefined)) {
    return "retry";
  }
  if (sendState === "failed" && !fresh) {
    return "hold";
  }
  if (
    (sendState === "held" &&
      !(
        fresh &&
        lane?.pendingOptions.get(id)?.interrupted &&
        chatOutboxDeliveryTarget(scope, item).matches(host, route, scope.agentId)
      )) ||
    sendState === "executing-command" ||
    (sendState === "waiting-model" && !lane?.pendingOptions.has(id)) ||
    isQueuedMessageBeingEdited(host, id)
  ) {
    return "sync";
  }
  return undefined;
}

export function findAdvancingChatInput(host: ChatHost): ChatQueueItem | undefined {
  const client = host.client;
  const blocked = new Set<string>();
  return chatOutboxHead(host, host.chatQueue, (item) => {
    const { sendState: state, sessionKey = host.sessionKey, agentId } = item;
    if (
      state === "submitting" ||
      state === "waiting-model" ||
      state === "sending" ||
      state === "executing-command"
    ) {
      return true;
    }
    const scope = resolveStoredUiConversationIdentity(host, sessionKey, agentId);
    const key = chatOutboxConversationKey(host, scope, item);
    if (!client || key === undefined || blocked.has(key)) {
      return false;
    }
    const scopeKey = storedChatOutboxScopeKey(scope);
    const lane = storedChatOutboxLanes.get(client)?.get(scopeKey);
    const pending = (freshId?: string) => !freshId && hasPendingChatOutboxRetry(client, scopeKey);
    if (chatOutboxHeadBlocker(host, scope, item, lane, pending)) {
      blocked.add(key);
      return false;
    }
    return true;
  });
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
  const stop = () => {
    // A global failure cannot spend peer wakes recorded before it.
    lane.waitingForVisibleOwner = undefined;
    lane.rerun = false;
  };
  let executeQueuedCommand:
    | (typeof import("./chat-command-dispatch.runtime.ts"))["executeQueuedChatCommand"]
    | undefined;
  while (true) {
    const host = lane.host;
    // Recovery can be revoked across an awaited read. Do not resolve a new
    // outbox owner until its connection scope is ready again.
    if (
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
      return key === undefined || !blockedRoutes.has(key);
    };
    const priorityItem = outbox.queue.find(
      (entry) =>
        lane.freshAdmissions.has(entry.id) &&
        (entry.queueMode === "steer" ||
          entry.queueMode === "interrupt" ||
          (entry.intent && lane.pendingOptions.get(entry.id)?.allowActiveRunSend)) &&
        eligible(entry),
    );
    const dispatch = pendingReconnectDispatch(host.client);
    const selected = dispatch && outbox.queue.find((entry) => entry.sendRunId === dispatch.runId);
    const preferred = selected && chatOutboxConversationKey(host, outbox, selected);
    const storedItem =
      priorityItem ??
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
      return;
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
    const blockRoute = () => {
      blockedRoutes.add(routeKey);
    };
    const visible = matches(host, route, outbox.agentId);
    const consumeRetry = (freshId?: string) =>
      !(freshId && retryDeferred) && consumeChatOutboxRetry(host, scopeKey, visible, freshId);
    const blocker = chatOutboxHeadBlocker(host, outbox, item, lane, consumeRetry);
    if (blocker) {
      if (
        typeof blocker === "object" &&
        !holdProviderReviewQueuedInputs(host, blocker.key, blocker.agentId ?? outbox.agentId)
      ) {
        surfaceChatDeliveryFailure(
          host,
          outbox.sessionKey,
          outbox.agentId,
          chatOfflineQueueStorageError(),
          { routingSessionKey },
        );
        return stop();
      }
      if (blocker === "sync") {
        chatOutboxOwner(host).syncHost(host);
      }
      retryDeferred ||= blocker === "retry";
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
    if (
      (savedAttempt && !sameQueuedDeliveryVersion(item, savedAttempt)) ||
      (!freshItem && chatOutboxOwner(host).hasPendingSubmission(outbox, storedItem))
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
    if (item.localCommandName) {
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
    let backgroundRevision: string | null | undefined;
    let idleConfirmed = false;
    let offlineAdmission: QueuedChatSendOptions["offlineAdmission"];
    const backgroundRetry = !visible && reviewedRetry;
    const retryPane =
      visible && reviewedRetry ? (pendingOptions?.routingSessionKey ?? host.sessionKey) : undefined;
    const reconcileActiveRun = lane.reconcileActiveRun;
    if (!freshAdmission || !visible) {
      lane.reconcileActiveRun = false;
    }
    if (!backgroundRetry && (!freshAdmission || !visible)) {
      const reconciled = await reconcileStoredChatOutboxHead(
        host,
        outbox,
        storedItem,
        dependencies,
        reconcileActiveRun,
        offline?.isCurrent,
      );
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
      backgroundRevision = reconciled.backgroundRevision;
      idleConfirmed = true;
      if (offline) {
        offlineAdmission = { isCurrent: offline.isCurrent };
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
              )
            : Promise.resolve("stop" as const)
      : undefined;
    const retryGuard: RetryGuard = {
      matchesSession: (sessionKey) => areUiSessionKeysEquivalent(sessionKey, route),
    };
    const interruptBranch = pendingOptions?.interrupted?.branch;
    let result: QueuedChatSendResult;
    try {
      result = await dependencies.sendQueuedChatMessage(
        host,
        item.id,
        {
          ...pendingOptions,
          backgroundRevision,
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
    } finally {
      if (interruptBranch?.get(item.id) === null) {
        interruptBranch.delete(item.id);
      }
    }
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
        offlineAdmission &&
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
      const delayMs =
        retryGuard.interruptDelayMs ??
        (pendingOptions?.interrupted?.busy && retryGuard.awaitingIdle
          ? CHAT_OUTBOX_RETRY_DEFAULT_MS
          : undefined);
      if (
        delayMs !== undefined &&
        pendingOptions?.interrupted &&
        interruptBranch === chatHistoryRequests(host).interruptRetries &&
        interruptBranch.get(item.id) &&
        !isChatQueueItemPaused(host, scope, current)
      ) {
        pendingOptions.interrupted.retryAfterMs = retryGuard.interruptDelayMs;
        const retry = () => {
          const owns = sendOwnerIsCurrent() && outboxOwnerKey(host) === sendOwnerKey;
          const next = owns && readQueuedMessageById(host, item.id);
          if (next && sameQueuedDeliveryVersion(next, current)) {
            void scheduleStoredChatOutboxDrain(host, scope, dependencies, item.id, pendingOptions);
          }
        };
        retryGuard.interruptId = item.id;
        retryGuard.resume = retry;
        scheduleChatOutboxRetry(host, scopeKey, delayMs, retry, retryGuard);
      }
      if (pendingOptions?.interrupted && !chatOutboxHead(host, [current], () => true, scope)) {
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
