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
import { deferResumedChatQueueItem, isStaleExplicitSteer } from "./chat-outbox-resume.ts";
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
import {
  canAdmitQueuedChatDelivery,
  reconnectSafeQueuedSendState,
} from "./chat-send-eligibility.ts";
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

export type QueuedChatSendResult = "sent" | "pending" | "failed" | "storage-failed" | "reselect";
export type QueuedChatStorageMode = "durable" | "memory";
export type QueuedChatSendOptions = PendingComposerSnapshot & {
  allowActiveRunSend?: boolean;
  idleConfirmed?: boolean;
  userInitiated?: boolean;
  submitSteer?: boolean;
  explicitSteer?: ChatQueueItem;
  resumeGoal?: (host: ChatHost, durable: ChatQueueItem) => boolean;
  stoppedRetry?: ChatQueueItem;
  onTurnBlocked?: () => void;
  refreshTarget?: ChatRefreshSendTarget;
  precedingRunIds?: readonly string[];
  queueModePendingHistory?: boolean;
  canDispatch?: () => boolean;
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
  ownerIsCurrent: () => boolean;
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

function captureDrainOwner(host: ChatHost) {
  const connected = captureChatConnectionOwner(host);
  const owner = outboxOwnerKey(host);
  return () => connected() && outboxOwnerKey(host) === owner;
}

function holdInvalidDestination(host: ChatHost, id: string) {
  return updateQueuedMessage(host, id, (entry) => ({
    ...entry,
    sendState: "held",
    sendError: t("chat.queue.destinationMismatch"),
  }));
}

function waitingForOfflineDelivery(item?: ChatQueueItem) {
  return (
    item?.sendAttempts === 0 &&
    (item.sendState === "waiting-reconnect" || item.sendState === "waiting-idle")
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
  if (!client || !host.connected) {
    return "stop";
  }
  const isCurrent = captureDrainOwner(host);
  const routingSessionKey = item.routingSessionKey;
  if (!hasValidQueuedRoutingSessionKey(item, outbox)) {
    if (holdInvalidDestination(host, item.id)) {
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
    waitingForOfflineDelivery(item) &&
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
  return recovery.reconcileStoredChatOutboxHead(
    host,
    outbox,
    item,
    client,
    isCurrent,
    (delayMs: number) => scheduleStoredChatOutboxRetry(host, outbox, delayMs, dependencies),
    ownsOfflineDelivery,
    description,
  );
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
    const eligible = (entry: ChatQueueItem, preferred?: string) => {
      if (skippedItemIds.has(entry.id)) {
        return false;
      }
      const key = chatOutboxConversationKey(host, outbox, entry);
      return (
        (preferred === undefined || key === preferred) &&
        (key === undefined || !blockedRoutes.has(key))
      );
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
    const head = (route?: string) =>
      chatOutboxHead(
        host,
        outbox.queue,
        (entry) => eligible(entry, route),
        scope,
        lane.freshAdmissions,
      );
    const storedItem =
      priorityItem ?? (preferred === undefined ? undefined : head(preferred)) ?? head();
    if (!storedItem) {
      return;
    }
    const freshItem = lane.freshAdmissions.has(storedItem.id);
    const located = freshItem ? chatOutboxOwner(host).locate(host, storedItem.id) : undefined;
    const item = located?.item ?? storedItem;
    const routeKey = chatOutboxConversationKey(host, outbox, item);
    if (routeKey === undefined) {
      // Durable decoding already records the hold; preserve its existing visible reason.
      if (
        (item.sendState !== "held" || !item.sendError) &&
        !holdInvalidDestination(host, item.id)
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
    const readLaneItem = (pane: ChatHost) =>
      readChatOutboxLane(pane, scope)?.queue.find((entry) => entry.id === item.id);
    const pendingOptions = lane.pendingOptions.get(item.id);
    if (
      pendingOptions?.resumeGoal &&
      (!located?.durable || !pendingOptions.resumeGoal(host, located.durable))
    ) {
      lane.freshAdmissions.delete(item.id);
      lane.pendingOptions.delete(item.id);
      continue;
    }
    const retry = pendingOptions?.stoppedRetry;
    if (
      (retry &&
        (!located?.durable ||
          !sameQueuedDeliveryVersion(item, retry) ||
          !sameQueuedDeliveryVersion(located.durable, retry))) ||
      isStaleExplicitSteer(host, scope, item, located?.durable, pendingOptions)
    ) {
      lane.freshAdmissions.delete(item.id);
      lane.pendingOptions.delete(item.id);
      blockRoute();
      continue;
    }
    if (deferResumedChatQueueItem(host, scope, item, pendingOptions)) {
      blockRoute();
      continue;
    }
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
    if (item.sendState === "failed" && !freshItem) {
      blockRoute();
      continue;
    }
    if (
      (savedAttempt && !sameQueuedDeliveryVersion(item, savedAttempt)) ||
      (!freshItem && chatOutboxOwner(host).hasPendingSubmission(outbox, storedItem)) ||
      (item.sendState === "held" &&
        !(
          freshItem &&
          item.retryAbortedAttempt &&
          pendingOptions?.retryAbortedAttempt === item.retryAbortedAttempt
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
            : readLaneItem(currentHost);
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
      const commandOwnerIsCurrent = captureDrainOwner(host);
      const result = await executeQueuedCommand(
        host,
        outbox,
        item,
        lane,
        dependencies.sendQueuedChatMessage,
        () => reconcileStoredChatOutboxHead(host, outbox, item, dependencies),
      );
      // Deferral may outlive its account; never continue the scan in a replacement owner.
      if (!commandOwnerIsCurrent() || result === "stop") {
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
    if ((!freshItem || !visible) && !canAdmitQueuedChatDelivery(host, scope, item)) {
      blockRoute();
      continue;
    }
    const freshAdmission = lane.freshAdmissions.delete(item.id);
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
    const sendOwnerIsCurrent = captureDrainOwner(host);
    const sendingClient = host.client;
    const verifyBackgroundRetry = backgroundRetry
      ? (current: ChatQueueItem) =>
          sendOwnerIsCurrent()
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
    const result = await dependencies.sendQueuedChatMessage(
      host,
      item.id,
      {
        ...pendingOptions,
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
    let successor: ChatHost | undefined;
    if (!sendOwnerIsCurrent()) {
      // An unsent offline head follows the pane that still shows its conversation.
      successor = offlineAdmission && result === "pending" ? offline?.resolve() : undefined;
      if (!successor || !waitingForOfflineDelivery(readLaneItem(successor))) {
        return stop();
      }
    }
    lane.pendingOptions.delete(item.id);
    if (result === "reselect") {
      continue;
    }
    lane.outcomes.set(item.id, result);
    if (successor) {
      lane.host = successor;
      continue;
    }
    if (result === "storage-failed") {
      return stop();
    }
    if (result === "pending") {
      const current = readLaneItem(host);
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
        waitingForOfflineDelivery(current) &&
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
  const isCurrent = captureChatConnectionOwner(host);
  if (existing) {
    existing.reconcileActiveRun ||= reconcileActiveRun;
    const ownerRequestedRecovery = existing.host === host;
    if (
      !existing.host.connected ||
      existing.host.client !== client ||
      (!ownsScope(existing.host) && candidateOwnsScope)
    ) {
      existing.host = host;
      if (existing.commandLoad) {
        existing.commandLoad.isCurrent = isCurrent;
      }
      existing.rerun ||= Boolean(existing.waitingForVisibleOwner?.size) && candidateOwnsScope;
    }
    existing.rerun ||=
      (changed ?? ownerRequestedRecovery) || Boolean(itemId) || !existing.ownerIsCurrent();
    if (existing.host === host) {
      existing.ownerIsCurrent = isCurrent;
    }
    if (itemId && options) {
      existing.pendingOptions.set(itemId, options);
    }
    if (itemId) {
      existing.freshAdmissions.add(itemId);
    }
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
    ownerIsCurrent: isCurrent,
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
      if (!lane.ownerIsCurrent()) {
        return;
      }
      do {
        lane.rerun = false;
        lane.waitingForVisibleOwner = undefined;
        lane.ownerIsCurrent = captureChatConnectionOwner(lane.host);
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
  if (!outboxes.length) {
    return;
  }
  const observed = observedOutboxEvents.get(client) ?? new WeakSet<GatewayEventFrame>();
  observedOutboxEvents.set(client, observed);
  const changed = event ? !observed.has(event) : undefined;
  if (event) {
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
