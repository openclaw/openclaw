import { traceChatOutbox } from "../../api/gateway-chat-decision-trace.ts";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import {
  listStoredChatOutboxes,
  type StoredChatOutbox,
} from "../../lib/chat/outbox-store-projection.ts";
import type { StoredChatOutboxScope } from "../../lib/chat/outbox-store-scope.ts";
import { storedChatOutboxScopeKey } from "../../lib/chat/outbox-store.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { visibleSessionMatches } from "../../lib/sessions/navigation.ts";
import { isUiGlobalSessionKey } from "../../lib/sessions/session-key.ts";
import {
  captureChatCommandTarget,
  confirmConversationResetForCurrentSession,
  dispatchChatSlashCommand,
  readChatResetTargetAccess,
  type ChatCommandTarget,
} from "./chat-commands.ts";
import { setChatError } from "./chat-history-state.ts";
import { chatOutboxOwner } from "./chat-outbox-owner.ts";
import {
  consumeChatOutboxRetry,
  scheduleChatOutboxRetry,
  settleChatOutboxRetry,
} from "./chat-outbox-retry.ts";
import { collectChatOutboxes, readChatOutboxLane } from "./chat-outbox-scopes.ts";
import { chatProviderReviewRow, holdProviderReviewQueuedInputs } from "./chat-provider-review.ts";
import { parkedChatQueueRows } from "./chat-queue-pause.ts";
import { readQueuedMessageById, updateQueuedMessage } from "./chat-queue.ts";
import type { PendingComposerSnapshot } from "./chat-send-composer.ts";
import type { ChatHost } from "./chat-send-contract.ts";
import {
  chatSendHoldReason,
  chatOfflineQueueStorageError,
  surfaceChatDeliveryFailure,
} from "./chat-send-support.ts";
import { isQueuedMessageBeingEdited } from "./queued-message-edit.ts";
import { isChatBusy } from "./run-lifecycle.ts";

export type QueuedChatSendResult = "sent" | "pending" | "failed";
export type QueuedChatStorageMode = "durable" | "memory";
export type QueuedChatSendOptions = PendingComposerSnapshot & {
  earlyFollowUpMode?: "queue" | "steer" | "interrupt";
  /** Set only by the durable lane after selecting its actual FIFO head. */
  isDurableHead?: () => boolean;
  /** Fresh selected-session sends may let the Gateway resolve its effective active-run mode. */
  allowActiveRunSend?: boolean;
  /** The selected follow-up mode was captured before the first history result. */
  queueModePendingHistory?: boolean;
  /** Confirmation-triggered sends retain their UI owner across preparation waits. */
  canDispatch?: () => boolean;
  /** Exact submit-time leaf; restored drains omit it so intervening advances park the draft. */
  expectedLeafEntryId?: string | null;
  pendingSettings?: Promise<boolean>;
  /** Recognized remote commands remain editable when the Gateway rejects them. */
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
  waitingForVisibleOwner?: boolean;
};

const observedOutboxEvents = new WeakMap<GatewayBrowserClient, WeakSet<GatewayEventFrame>>();

const UNCERTAIN_CLEAR_SUCCESSOR_ERROR =
  "A preceding /clear may have completed. Review the current conversation before retrying.";

const storedChatOutboxLanes = new WeakMap<
  GatewayBrowserClient,
  Map<string, StoredChatOutboxDrainLane>
>();

export function scheduleStoredChatOutboxRetry(
  host: ChatHost,
  scope: StoredChatOutboxScope,
  delayMs: number,
  dependencies: ChatOutboxDrainDependencies,
) {
  const key = storedChatOutboxScopeKey(scope);
  scheduleChatOutboxRetry(
    host,
    key,
    delayMs,
    (owner) => void scheduleStoredChatOutboxDrain(owner, scope, dependencies),
  );
}

async function reconcileStoredChatOutboxHead(
  host: ChatHost,
  outbox: StoredChatOutbox,
  item: ChatQueueItem,
  dependencies: ChatOutboxDrainDependencies,
  reconcileActiveRun = false,
): Promise<"blocked" | "continue" | "send"> {
  const client = host.client;
  const connectionEpoch = host.connectionEpoch;
  if (!client || !host.connected) {
    return "blocked";
  }
  const isCurrent = () =>
    host.connected && host.client === client && host.connectionEpoch === connectionEpoch;
  let recovery: typeof import("./chat-outbox-readiness.ts");
  try {
    recovery = await import("./chat-outbox-readiness.ts");
  } catch (error) {
    if (isCurrent()) {
      surfaceChatDeliveryFailure(host, outbox.sessionKey, outbox.agentId, formatUiError(error));
    }
    return "blocked";
  }
  if (!isCurrent()) {
    return "blocked";
  }
  return recovery.reconcileStoredChatOutboxHead(
    host,
    outbox,
    item,
    client,
    connectionEpoch,
    (delayMs: number) => scheduleStoredChatOutboxRetry(host, outbox, delayMs, dependencies),
    reconcileActiveRun,
  );
}

async function drainStoredChatOutbox(
  lane: StoredChatOutboxDrainLane,
  scope: StoredChatOutboxScope,
  dependencies: ChatOutboxDrainDependencies,
): Promise<void> {
  while (true) {
    const host = lane.host;
    if (chatProviderReviewRow(host, scope.sessionKey, scope.agentId)?.providerReview) {
      holdProviderReviewQueuedInputs(host, scope.sessionKey, scope.agentId);
      return;
    }
    const admissionFence = chatOutboxOwner(host).admissions.has(scope);
    const hold = chatSendHoldReason(host, scope.sessionKey, false, scope.agentId);
    if (!host.connected || !host.client || admissionFence || hold) {
      traceChatOutbox("drain-block", {
        connected: host.connected,
        admissionFence,
        hold: Boolean(hold),
      });
      return;
    }
    const outbox = readChatOutboxLane(host, scope);
    if (!outbox) {
      return;
    }
    // Fresh active-run sends bypass older rows, including when the Gateway resolves the mode.
    const first = outbox.queue[0];
    const freshActiveRunItem = first?.earlyAdmission
      ? undefined
      : outbox.queue.find(
          (entry) =>
            lane.freshAdmissions.has(entry.id) &&
            (entry.queueMode ||
              (!entry.intent && lane.pendingOptions.get(entry.id)?.allowActiveRunSend)),
        );
    // Rows parked by Stop leave only through Resume or an explicit send (retry, steer, edit).
    const parked = parkedChatQueueRows(host, scope);
    const storedItem =
      freshActiveRunItem ??
      outbox.queue.find(
        (entry) =>
          lane.freshAdmissions.has(entry.id) ||
          (!parked?.has(entry.id) && (entry.sendState !== "failed" || entry.localCommandName)),
      );
    if (!storedItem) {
      return;
    }
    const freshItem = lane.freshAdmissions.has(storedItem.id);
    traceChatOutbox("drain-head", {
      id: storedItem.id,
      state: storedItem.sendState,
      fresh: freshItem,
      queued: outbox.queue.length,
      pendingSubmission: chatOutboxOwner(host).hasPendingSubmission(outbox, storedItem),
    });
    const item = freshItem
      ? (readQueuedMessageById(host, storedItem.id) ?? storedItem)
      : storedItem;
    if (item.sendState === "failed" && !freshItem) {
      return;
    }
    if (
      // Browser input still belongs to the foreground submitter. Only its fresh
      // admission may deliver this version; passive wakes must not drop its fence.
      (!freshItem && chatOutboxOwner(host).hasPendingSubmission(outbox, storedItem)) ||
      item.sendState === "held" ||
      item.sendState === "executing-command" ||
      (item.sendState === "waiting-model" && !lane.pendingOptions.has(item.id)) ||
      // An open edit owns this row: sending the superseded text would deliver a
      // message the operator is visibly rewriting. The queue behind it waits,
      // which is the same contract the row's held position promises.
      isQueuedMessageBeingEdited(host, item.id)
    ) {
      chatOutboxOwner(host).syncHost(host);
      return;
    }
    const visible = visibleSessionMatches(host, outbox.sessionKey, outbox.agentId);
    if (item.localCommandName) {
      const setCommandState = (sendState: ChatQueueItem["sendState"], sendError?: string) =>
        updateQueuedMessage(host, item.id, (entry) => ({
          ...entry,
          sendError,
          sendState,
        }));
      // Local commands bypass server FIFO, so live accepted work still fences them.
      if (!visible || isChatBusy(host)) {
        lane.waitingForVisibleOwner = !visible;
        lane.freshAdmissions.delete(item.id);
        lane.pendingOptions.delete(item.id);
        return;
      }
      chatOutboxOwner(host).syncHost(host);
      if (item.localCommandName === "reset") {
        const resetTarget = captureChatCommandTarget(host);
        if (!resetTarget) {
          setCommandState("failed", "The Gateway connection changed. Retry the command.");
          return;
        }
        const initialAccess = readChatResetTargetAccess(host, resetTarget);
        if (!initialAccess.allowed) {
          setCommandState("failed", initialAccess.reason);
          setChatError(host, initialAccess.reason);
          return;
        }
        const confirmation = await confirmConversationResetForCurrentSession(host, {
          sessionKey: outbox.sessionKey,
          ...(outbox.agentId ? { agentId: outbox.agentId } : {}),
        });
        if (confirmation === "deferred") {
          setCommandState("waiting-idle");
          return;
        }
        if (confirmation === "cancelled") {
          if (!chatOutboxOwner(host).remove(host, item.id)) {
            return;
          }
          continue;
        }
        const currentAccess = readChatResetTargetAccess(host, resetTarget);
        if (!currentAccess.allowed) {
          setCommandState("failed", currentAccess.reason);
          setChatError(host, currentAccess.reason);
          return;
        }
        lane.pendingOptions.set(item.id, {
          ...lane.pendingOptions.get(item.id),
          target: resetTarget,
        });
        const result = await dependencies.sendQueuedChatMessage(
          host,
          item.id,
          lane.pendingOptions.get(item.id),
          outbox.sessionKey,
        );
        traceChatOutbox("drain-result", { id: item.id, result });
        lane.outcomes.set(item.id, result);
        lane.pendingOptions.delete(item.id);
        if (result !== "sent") {
          return;
        }
        continue;
      }
      // Consume the live admission token before command execution or manual retry.
      const freshAdmission = lane.freshAdmissions.delete(item.id);
      lane.pendingOptions.delete(item.id);
      if (!freshAdmission) {
        const reconciled = await reconcileStoredChatOutboxHead(host, outbox, item, dependencies);
        if (reconciled === "blocked") {
          return;
        }
        if (reconciled === "continue") {
          continue;
        }
      }
      if (chatSendHoldReason(host, outbox.sessionKey, false, outbox.agentId)) {
        return;
      }
      // Claim before execution to preserve FIFO and crash-review state.
      const claimed = setCommandState("executing-command");
      if (!claimed) {
        return;
      }
      const commandClient = host.client;
      const commandConnectionEpoch = host.connectionEpoch;
      const commandScopeIsCurrent = () =>
        host.connected &&
        host.client === commandClient &&
        host.connectionEpoch === commandConnectionEpoch &&
        visibleSessionMatches(host, outbox.sessionKey, outbox.agentId);
      const failCommand = (error: string, expose = false): void => {
        const updated = setCommandState("failed", error);
        if (!updated || expose) {
          surfaceChatDeliveryFailure(
            host,
            outbox.sessionKey,
            outbox.agentId,
            updated ? error : chatOfflineQueueStorageError(),
          );
        }
      };
      try {
        const dispatchResult = await dispatchChatSlashCommand(
          host,
          claimed.localCommandName ?? item.localCommandName,
          claimed.localCommandArgs ?? "",
        );
        if (dispatchResult === "deferred") {
          setCommandState("waiting-idle");
          return;
        }
        if (dispatchResult === "failed") {
          // A still-current scope already saw the dispatcher's inline error.
          // After a route switch the dispatcher withholds it and the pane is
          // gone, so the terminal failure must surface globally. A stale scope
          // with the pane still visible (connection replaced) keeps the failed
          // queue chip instead: the new connection owns the inline surface.
          const commandStillCurrent = commandScopeIsCurrent();
          const error =
            (commandStillCurrent ? host.lastError : null) ??
            `Command /${item.localCommandName} failed.`;
          const paneHidden = !visibleSessionMatches(host, outbox.sessionKey, outbox.agentId);
          return failCommand(error, !commandStillCurrent && paneHidden);
        }
        if (dispatchResult === "uncertain") {
          const currentOutbox = readChatOutboxLane(host, outbox);
          const currentIndex =
            currentOutbox?.queue.findIndex((entry) => entry.id === item.id) ?? -1;
          const successor = currentIndex >= 0 ? currentOutbox?.queue[currentIndex + 1] : undefined;
          if (
            successor &&
            !updateQueuedMessage(host, successor.id, (entry) => ({
              ...entry,
              sendError: UNCERTAIN_CLEAR_SUCCESSOR_ERROR,
              sendState: "held",
            }))
          ) {
            setChatError(host, chatOfflineQueueStorageError());
            // Keep the claimed clear row as the reload-safe barrier.
            return;
          }
        }
        if (!chatOutboxOwner(host).remove(host, item.id)) {
          surfaceChatDeliveryFailure(
            host,
            outbox.sessionKey,
            outbox.agentId,
            chatOfflineQueueStorageError(),
          );
          return;
        }
        if (dispatchResult === "uncertain") {
          // /clear is not chat.send; its successor still requires explicit review.
          return;
        }
        if (commandScopeIsCurrent()) {
          setChatError(host, null);
        }
      } catch (err) {
        return failCommand(formatUiError(err), true);
      }
      continue;
    }
    if (isUiGlobalSessionKey(outbox.sessionKey) && !outbox.agentId) {
      lane.freshAdmissions.delete(item.id);
      lane.pendingOptions.delete(item.id);
      return;
    }
    // Consume provenance before await; only never-attempted rows need idle readiness.
    const freshAdmission = lane.freshAdmissions.delete(item.id);
    const pendingOptions = lane.pendingOptions.get(item.id);
    if (!freshAdmission || !visible) {
      // Consume before await so passive reruns stay cheap and a new foreground
      // request arriving during reconciliation retains its own wake.
      const reconcileActiveRun = lane.reconcileActiveRun;
      lane.reconcileActiveRun = false;
      // History reconciles canonical stored versions, not the live row's transport alias.
      const reconciled = await reconcileStoredChatOutboxHead(
        host,
        outbox,
        storedItem,
        dependencies,
        reconcileActiveRun,
      );
      if (reconciled === "blocked") {
        return;
      }
      if (reconciled === "continue") {
        continue;
      }
    }
    const currentOutbox = readChatOutboxLane(host, scope);
    const currentItem = freshAdmission
      ? readQueuedMessageById(host, item.id)
      : currentOutbox?.queue.find((entry) => entry.id === item.id);
    if (!currentOutbox || !currentItem || !sameQueuedDeliveryVersion(currentItem, item)) {
      lane.pendingOptions.delete(item.id);
      continue;
    }
    chatOutboxOwner(host).syncHost(host);
    const result = await dependencies.sendQueuedChatMessage(
      host,
      item.id,
      {
        ...pendingOptions,
        isDurableHead:
          storedItem.id === first?.id
            ? () =>
                listStoredChatOutboxes(host).some((candidate) => candidate.queue[0]?.id === item.id)
            : undefined,
        ...(!visible ? { routingSessionKey: undefined } : {}),
        ...(chatOutboxOwner(host).hasVolatile(host, item.id) ? { storageMode: "memory" } : {}),
      },
      outbox.sessionKey,
    );
    traceChatOutbox("drain-result", { id: item.id, result });
    lane.outcomes.set(item.id, result);
    lane.pendingOptions.delete(item.id);
    if (result === "pending") {
      const current = readChatOutboxLane(host, scope)?.queue.find((entry) => entry.id === item.id);
      if (
        !current ||
        current.orderKey !== item.orderKey ||
        (current.attachmentPayload?.key !== item.attachmentPayload?.key &&
          (current.sendAttempts ?? 0) === (item.sendAttempts ?? 0) &&
          !consumeChatOutboxRetry(host, storedChatOutboxScopeKey(scope), visible))
      ) {
        // Reselect after removal, reordering, or concurrent Blob adoption, while
        // preserving transport attempts and Gateway retry delays.
        continue;
      }
      // A later submission still owns its wakeup if this row became stale while waiting.
      if (!pendingOptions?.pendingSettings && lane.freshAdmissions.size === 0) {
        lane.rerun = false;
      }
      return;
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
  traceChatOutbox("schedule", {
    id: itemId,
    connected: host.connected,
    changed,
    reconcileActiveRun,
    epoch: host.connectionEpoch,
  });
  if (!host.connected || !client) {
    traceChatOutbox("schedule-block", { id: itemId, reason: "disconnected" });
    return undefined;
  }
  const key = storedChatOutboxScopeKey(scope);
  const lanes = storedChatOutboxLanes.get(client) ?? new Map<string, StoredChatOutboxDrainLane>();
  storedChatOutboxLanes.set(client, lanes);
  const candidateOwnsScope = visibleSessionMatches(host, scope.sessionKey, scope.agentId);
  if (consumeChatOutboxRetry(host, key, candidateOwnsScope, itemId)) {
    traceChatOutbox("schedule-block", { id: itemId, reason: "retry-backoff" });
    return undefined;
  }
  // Drain ownership follows the live client, never a disconnected pending RPC.
  const existing = lanes.get(key);
  if (existing) {
    existing.reconcileActiveRun ||= reconcileActiveRun;
    const ownerRequestedRecovery = existing.host === host;
    const ownerConnectionChanged =
      !existing.owner.host.connected ||
      existing.owner.host.client !== client ||
      existing.owner.connectionEpoch !== existing.owner.host.connectionEpoch;
    // Keep a connected visible owner for local commands across split-pane reruns.
    if (
      !existing.host.connected ||
      existing.host.client !== client ||
      (!visibleSessionMatches(existing.host, scope.sessionKey, scope.agentId) && candidateOwnsScope)
    ) {
      existing.host = host;
      existing.rerun ||= existing.waitingForVisibleOwner === true && candidateOwnsScope;
    }
    existing.rerun ||=
      (changed ?? ownerRequestedRecovery) || Boolean(itemId) || ownerConnectionChanged;
    if (itemId && options) {
      existing.pendingOptions.set(itemId, options);
    }
    if (itemId) {
      existing.freshAdmissions.add(itemId);
    }
    if (!itemId && existing.pendingOptions.size) {
      return undefined;
    }
    await existing.promise;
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
  lane.promise = (async () => {
    do {
      lane.rerun = false;
      lane.waitingForVisibleOwner = false;
      lane.owner = { host: lane.host, connectionEpoch: lane.host.connectionEpoch };
      await drainStoredChatOutbox(lane, scope, dependencies);
    } while (lane.rerun);
  })();
  try {
    await lane.promise;
    settleChatOutboxRetry(client, key);
    return itemId ? lane.outcomes.get(itemId) : undefined;
  } finally {
    if (lanes.get(key) === lane) {
      lanes.delete(key);
    }
  }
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
  if (outboxes.length)
    traceChatOutbox("wake", {
      event: event?.event,
      seq: event?.seq,
      changed,
      outboxes: outboxes.length,
    });
  if (event && outboxes.length > 0) {
    observed.add(event);
  }
  await Promise.allSettled(
    outboxes
      .filter(
        (outbox) =>
          !event ||
          changed ||
          storedChatOutboxLanes.get(client)?.has(storedChatOutboxScopeKey(outbox)),
      )
      .map((outbox) =>
        scheduleStoredChatOutboxDrain(host, outbox, dependencies, undefined, undefined, changed),
      ),
  );
}

export async function flushStoredChatOutbox(
  host: ChatHost,
  dependencies: ChatOutboxDrainDependencies,
) {
  const outbox = listStoredChatOutboxes(host).find((candidate) =>
    visibleSessionMatches(host, candidate.sessionKey, candidate.agentId),
  );
  if (outbox) {
    await scheduleStoredChatOutboxDrain(host, outbox, dependencies, undefined, undefined, true);
  }
}
