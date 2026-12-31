import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { createDeferredCore, type Deferred } from "../../../../src/shared/deferred.js";
import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { compareChatQueueOrder } from "../../lib/chat/chat-queue-order.ts";
import type {
  ChatAttachment,
  ChatQueueItem,
  ChatReplyTarget,
  HumanMention,
} from "../../lib/chat/chat-types.ts";
import {
  chatOutboxAttentionOwners,
  notifyChatOutboxAttentionChanges,
  outboxOwnerKey,
  storedChatOutboxItemNeedsReview,
} from "../../lib/chat/outbox-owner-registry.ts";
import { sameQueuedDeliveryVersion } from "../../lib/chat/outbox-store-codec.ts";
import {
  readStoredChatOutbox as read,
  listStoredChatOutboxes as listOutboxes,
  type StoredChatOutbox,
  listStoredChatOutboxesResult,
} from "../../lib/chat/outbox-store-projection.ts";
import {
  outboxPayloadMatchesOwner,
  outboxStorageScope,
  type StoredChatOutboxScope as Scope,
  storedChatOutboxScopeKey,
} from "../../lib/chat/outbox-store-scope.ts";
import {
  subscribeStoredChatOutboxChanges,
  type captureChatOutboxAdmission,
  type ChatComposerScope,
} from "../../lib/chat/outbox-store.ts";
import type { SessionSelectionHost } from "../../lib/sessions/navigation.ts";
import { resolveStoredUiConversationIdentity } from "../../lib/sessions/session-key.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";
import { retireChatFailureInMemory } from "./chat-failure-evidence.ts";
import { ChatOutboxAdmissions } from "./chat-outbox-admissions.ts";
import {
  chatOutboxItemMatchesPane,
  projectChatOutboxItem,
  isActiveLocal,
  hasActiveChatOutboxProjection,
  hasWaitingModelProjection,
  reconcileChatOutboxProjection,
  locateLocalOutboxItem,
  positionChatOutboxItem,
  type ChatOutboxLiveProjection,
  type ChatOutboxHost as Host,
  type ChatOutboxHostProjection as HostProjection,
} from "./chat-outbox-owner.projection.ts";
import { publishChatOutboxQueue, replaceChatOutboxQueue } from "./chat-outbox-queue.ts";
import {
  protectChatOutboxFromReload,
  type ChatOutboxReloadBinding,
  type CapturedChatOutboxInput,
} from "./chat-outbox-reload-recovery.ts";
import {
  forgetParkedChatQueueItem,
  hasParkedChatQueueRows,
  readParkedChatQueueRows,
} from "./chat-queue-parked.ts";
import {
  type StoredChatQueueReplacement,
  admitStoredChatComposerQueueItemResult,
  updateStoredChatComposerQueueItems,
  verifyStoredChatQueueItem,
} from "./composer-queue-persistence.ts";
import {
  captureOutboxPayloadOwner,
  failOutboxPayload,
  prepareOutboxPayload,
  retireOutboxPayload,
} from "./outbox-payloads.ts";

type PromptReceipt = { item: ChatQueueItem; current?(): boolean; removed?(): boolean };
export const projectedPrompts = new WeakMap<object, PromptReceipt>();
type Composer = ChatComposerScope & { outboxRecovery?: ChatOutboxReloadBinding };
type LiveProjection = ChatOutboxLiveProjection<Host> & { onSubmissionReleased?: () => void };
type SubmittedDraft = {
  draftText: string;
  attachments: readonly ChatAttachment[];
  mentions?: readonly HumanMention[];
  replyTarget?: ChatReplyTarget | null;
};
type VolatileInput = { scope: Scope; item: ChatQueueItem; owner: Host; draft?: SubmittedDraft };
type PendingSend = {
  host: Host;
  client: Host["client"];
  matchesSelection: (selection: SessionSelectionHost) => boolean;
  scopeKey: string | null;
};
const LIVE_VERSION_KEYS = ["sendRunId", "sendAttempts", "sendState", "sendError"] as const;

type PayloadUpdate = Pick<ChatQueueItem, "attachments" | "attachmentPayload"> & {
  attachmentStorageError?: undefined;
};
// Payload bytes outlive transport progress for the same input; changed destinations, edits,
// or attachment metadata still reject a delayed result.
function samePayloadInput(
  source: ChatQueueItem,
  current: ChatQueueItem,
  update: PayloadUpdate,
): boolean {
  const reference = current.attachmentPayload;
  const matchesReference = (expected: ChatQueueItem["attachmentPayload"]) =>
    reference?.key === expected?.key &&
    reference?.tabId === expected?.tabId &&
    reference?.recoveryScope === expected?.recoveryScope;
  const metadata = (item: ChatQueueItem) =>
    item.attachments?.map((attachment) => [
      attachment.id,
      attachment.mimeType,
      attachment.origin,
      attachment.fileName,
      attachment.sizeBytes,
      attachment.browserAnnotation,
      attachment.selectionAnnotation,
      attachment.workContext,
    ]);
  const alreadyAdopted =
    update.attachmentPayload !== undefined && matchesReference(update.attachmentPayload);
  return (
    (matchesReference(source.attachmentPayload) || alreadyAdopted) &&
    sameQueuedDeliveryVersion(
      {
        ...current,
        attachmentPayload: source.attachmentPayload,
        sendState: source.sendState,
        sendAttempts: source.sendAttempts,
        orderKey: source.orderKey,
        sessionId: source.sessionId === undefined ? undefined : current.sessionId,
      },
      source,
    ) &&
    stableStringify(metadata(current)) ===
      stableStringify(metadata(alreadyAdopted ? { ...source, ...update } : source))
  );
}

class ChatOutboxGatewayOwner {
  readonly admissions = new ChatOutboxAdmissions(() => this.prune());
  readonly savedInputs = new Map<string, PromptReceipt>();
  attentionRevision = 0;
  private readonly hosts = new Map<Host, HostProjection>();
  private readonly panes = new Set<Host>();
  private readonly pendingSends = new Set<PendingSend>();
  private deliveryProgress?: Deferred;
  private readonly live = new Map<string, Map<string, LiveProjection>>();
  private readonly volatile = new Map<string, VolatileInput>();
  private readonly staged = new WeakMap<ChatQueueItem, { active: boolean }>();
  private readonly hydrating = new Set<string>();
  private readonly unverifiedDiscards = new Map<string, { scope: Scope; item: ChatQueueItem }>();
  private unsubscribe: (() => void) | null = null;
  readonly reloadRecovery = protectChatOutboxFromReload({
    ownerKey: () => this.ownerGatewayKey,
    inputs: this.volatile,
    hasWaitingInput: () => this.admissions.hasWaitingInput,
    pending: (id) => Boolean(this.admissions.pending(id)),
    discard: (captured) =>
      this.remove(captured.entry.owner, captured.item.id, { discard: true, captured }),
    retainedAttachmentIds: (collect) => {
      const ids = new Set<string>();
      for (const owner of owners.values()) {
        collect(ids, owner.hosts, owner.live, owner.volatile);
      }
      return ids;
    },
  });
  constructor(readonly ownerGatewayKey: string) {}
  private publishAttention(): void {
    this.reloadRecovery.changed();
    this.attentionRevision += 1;
    notifyChatOutboxAttentionChanges(this.ownerGatewayKey);
  }
  private state(host: Host): HostProjection {
    const previous = hostOwners.get(host);
    if (previous && previous !== this) {
      previous.retireHost(host);
    }
    hostOwners.set(host, this);
    const existing = this.hosts.get(host);
    if (existing) {
      return existing;
    }
    host.chatQueue = host.chatQueue.filter((item) => outboxPayloadMatchesOwner(host, item));
    const scope = resolveStoredUiConversationIdentity(host, host.sessionKey);
    const durableSeen = new Set(read(host, scope)?.queue.map((item) => item.id));
    const created: HostProjection = { byScope: new Map(), durableSeen };
    if (!previous && host.chatQueue.length) {
      created.byScope.set(storedChatOutboxScopeKey(scope), {
        scope,
        queue: host.chatQueue.filter(
          (item) => !this.volatile.has(item.id) && outboxPayloadMatchesOwner(host, item),
        ),
      });
    }
    this.hosts.set(host, created);
    return created;
  }
  private retireHost(host: Host): void {
    this.admissions.cancelRequests(host);
    this.resetSending(host);
    this.hosts.delete(host);
    for (const entry of this.volatile.values()) {
      if (entry.owner === host && !["failed", "held"].includes(entry.item.sendState ?? "")) {
        entry.item = {
          ...entry.item,
          sendState:
            entry.item.sendRunId && entry.item.sessionId && entry.item.sendState !== "waiting-model"
              ? "waiting-reconnect"
              : "held",
        };
      }
    }
    for (const [key, entries] of this.live) {
      for (const [id, entry] of entries) {
        if (entry.owner === host) {
          entries.delete(id);
        }
      }
      this.pruneLiveScope(key, entries);
    }
    this.prune(host);
    this.publishAttention();
  }
  durable(host: Composer, id: string) {
    return listOutboxes(host).find(({ queue }) => queue.some((item) => item.id === id));
  }
  private locateResult(host: Host, id: string) {
    this.settlePausedDiscards(host);
    const result = listStoredChatOutboxesResult(host);
    if (result.status === "unavailable") {
      const local = this.locateFromOutbox(host, id);
      // Only explicit volatile or uncommitted staged custody can change without
      // reading storage. A projected durable row is not evidence of absence.
      return local && (this.volatile.has(id) || this.staged.get(local.item)?.active)
        ? local
        : ("storage-failed" as const);
    }
    return this.locateFromOutbox(
      host,
      id,
      result.outboxes.find(({ queue }) => queue.some((item) => item.id === id)),
    );
  }
  private locateFromOutbox(host: Host, id: string, outbox?: StoredChatOutbox) {
    const captured =
      outbox ?? this.volatile.get(id)?.scope ?? locateLocalOutboxItem(this.state(host), id)?.scope;
    if (!captured) {
      return undefined;
    }
    const scope = { sessionKey: captured.sessionKey, agentId: captured.agentId };
    const item = this.snapshot(host, scope, outbox?.queue ?? []).find((row) => row.id === id);
    return item ? { item, scope, durable: outbox?.queue.find((row) => row.id === id) } : undefined;
  }
  locate(host: Host, id: string) {
    const result = this.locateResult(host, id);
    return result === "storage-failed" ? this.locateFromOutbox(host, id) : result;
  }
  private readLive(key: string, id: string, durable?: ChatQueueItem): LiveProjection | undefined {
    const entries = this.live.get(key);
    if (!entries) {
      return undefined;
    }
    const live = entries.get(id);
    if (
      (live?.item.sendRunId && live.item.sendRunId === this.savedInputs.get(id)?.item.sendRunId) ||
      (live?.expectedDurableVersion &&
        (!durable || !sameQueuedDeliveryVersion(live.expectedDurableVersion, durable))) ||
      (live?.submissionIsCurrent && !live.submissionIsCurrent())
    ) {
      entries.delete(id);
      this.pruneLiveScope(key, entries);
      return undefined;
    }
    return live;
  }
  private pruneLiveScope(key: string, entries: ReadonlyMap<string, LiveProjection>): void {
    if (!entries.size) {
      this.live.delete(key);
    }
  }
  private observeDurable(id: string): void {
    const volatile = this.volatile.get(id);
    if (volatile) {
      if (this.admissions.pending(id)?.row === volatile.item) {
        return;
      }
      this.replaceStage(volatile.item);
    }
    this.admissions.release(id);
    if (this.volatile.delete(id)) {
      for (const [pane, projection] of this.hosts) {
        projection.durableSeen.add(id);
        const custody = locateLocalOutboxItem(projection, id);
        custody?.queue.splice(custody.index, 1);
        if (hostOwners.get(pane) !== this) {
          this.prune(pane);
        }
      }
    }
  }
  snapshot(host: Host, scope: Scope, durable = read(host, scope)?.queue ?? []): ChatQueueItem[] {
    const key = storedChatOutboxScopeKey(scope);
    const state = this.state(host);
    const local = state.byScope.get(key)?.queue ?? [];
    const visible = durable.map((item) => {
      const pending = local.find((entry) => entry.id === item.id);
      const stage = pending && this.staged.get(pending);
      if (stage) {
        stage.active = false;
      }
      state.durableSeen.add(item.id);
      this.observeDurable(item.id);
      const live = this.readLive(key, item.id, item)?.item;
      return pending?.pendingRunId || pending?.sendState === "waiting-model"
        ? pending
        : live && live.sendRunId === item.sendRunId
          ? live
          : pending && pending.sendRunId === item.sendRunId
            ? projectChatOutboxItem(item, pending)
            : item;
    });
    const durableIds = new Set(durable.map((item) => item.id));
    visible.push(...local.filter((item) => !durableIds.has(item.id) && isActiveLocal(state, item)));
    for (const entry of this.volatile.values()) {
      if (storedChatOutboxScopeKey(entry.scope) === key && !durableIds.has(entry.item.id)) {
        visible.push(entry.item);
      }
    }
    this.prune(host);
    return visible
      .filter((item) => outboxPayloadMatchesOwner(host, item))
      .toSorted(compareChatQueueOrder);
  }
  syncHost(host: Host, options: { notify?: boolean } = {}): void {
    if (this.ownerGatewayKey !== outboxOwnerKey(host)) {
      chatOutboxOwner(host).syncHost(host, options);
      return;
    }
    readOfflineStorageScope(host);
    this.settlePausedDiscards(host);
    try {
      this.savedInputs.forEach((saved, id) => saved.removed?.() && this.savedInputs.delete(id));
    } catch {}
    this.syncSending(host);
    this.admissions.verifyPending(host);
    const previousQueue = host.chatQueue;
    const scope = resolveStoredUiConversationIdentity(host, host.sessionKey);
    const replacementId =
      host.chatQueuedEdit && this.admissions.pending(host.chatQueuedEdit.id)?.row?.id;
    const queue = this.snapshot(host, scope).filter(
      (item) => item.id !== replacementId && chatOutboxItemMatchesPane(host, scope, item),
    );
    if (queue.length || previousQueue.length) {
      replaceChatOutboxQueue(host, queue, options.notify);
    }
    for (const item of host.chatQueue) {
      const key = item.attachmentPayload?.key;
      if (
        !key ||
        item.attachmentStorageError ||
        this.hydrating.has(key) ||
        item.attachments?.every((attachment) => getChatAttachmentDataUrl(attachment))
      ) {
        continue;
      }
      this.hydrating.add(key);
      const isCurrent = captureOutboxPayloadOwner(host);
      void prepareOutboxPayload(host, item)
        .then((result) => {
          const discardCopy = () => {
            if (result.status === "ready" && result.update.attachmentPayload?.key !== key) {
              retireOutboxPayload(result.update);
            }
          };
          if (!isCurrent()) {
            discardCopy();
            return;
          }
          const outbox = this.durable(host, item.id);
          const current = outbox?.queue.find((row) => row.id === item.id);
          if (!outbox || current?.attachmentPayload?.key !== key) {
            discardCopy();
            return;
          }
          if (result.status === "ready") {
            const adopted = this.adoptPayload(host, item, result.update);
            if (!adopted || typeof adopted === "string") {
              if (!adopted || adopted === "storage-failed") {
                discardCopy();
              }
              return;
            }
          } else if (this.admissions.canMutate(item.id)) {
            updateStoredChatComposerQueueItems(
              host,
              outbox.sessionKey,
              [{ expected: current, next: failOutboxPayload(current, result.reason) }],
              outbox.agentId,
            );
          }
          this.publish(host);
        })
        .finally(() => this.hydrating.delete(key));
    }
    this.publishAttention();
  }
  publish(origin?: Host, reconcile = false): void {
    if (origin && outboxOwnerKey(origin) === this.ownerGatewayKey) {
      this.syncHost(origin);
    }
    for (const pane of this.panes) {
      if (pane !== origin) {
        if (reconcile) {
          this.reconcile(pane, this.state(pane));
        }
        this.syncHost(pane);
      }
    }
  }
  adoptSubscriptions(host: Composer): void {
    const previous = subscriptions.get(host)?.binding.owner;
    if (!previous || previous === this) {
      return;
    }
    const adopted: Host[] = [];
    for (const pane of previous.panes) {
      if (outboxOwnerKey(pane) !== this.ownerGatewayKey) {
        continue;
      }
      const subscription = subscriptions.get(pane)!;
      subscription.binding = { owner: this };
      previous.retireHost(pane);
      hostOwners.delete(pane);
      pane.chatQueue = [];
      previous.detach(pane);
      this.attach(pane);
      adopted.push(pane);
    }
    if (adopted.length) {
      this.publish();
      adopted.filter((pane) => !pane.chatQueue.length).forEach(publishChatOutboxQueue);
    }
  }
  private attach(host: Host): void {
    this.panes.add(host);
    this.unsubscribe ??= subscribeStoredChatOutboxChanges(() => this.publish(undefined, true));
  }
  private detach(host: Host): void {
    this.admissions.cancelRequests(host);
    this.resetSending(host);
    this.panes.delete(host);
    if (!this.panes.size) {
      this.unsubscribe?.();
      this.unsubscribe = null;
    }
    this.prune(host);
  }
  subscribe(host: Host, onDiscard?: (item: ChatQueueItem) => void): () => void {
    const subscription = { binding: { owner: this }, onDiscard };
    subscriptions.set(host, subscription);
    this.attach(host);
    this.reconcile(host, this.state(host));
    this.syncHost(host, { notify: false });
    return () => {
      if (subscriptions.get(host) !== subscription) {
        return;
      }
      subscriptions.set(host, null);
      subscription.binding.owner.detach(host);
    };
  }
  *paneBindings() {
    for (const pane of owners.get(this.ownerGatewayKey)?.panes ?? []) {
      const binding = chatOutboxPaneBinding(pane);
      if (binding) {
        yield binding;
      }
    }
  }
  private reconcile(host: Host, state: HostProjection): void {
    const outboxes = listOutboxes(host);
    const durableIds = new Set(outboxes.flatMap((outbox) => outbox.queue.map((item) => item.id)));
    for (const { queue } of state.byScope.values()) {
      for (const item of queue) {
        const stage = this.staged.get(item);
        if (stage && durableIds.has(item.id)) {
          stage.active = false;
        }
      }
    }
    reconcileChatOutboxProjection(state, durableIds, (id) => this.observeDurable(id));
  }
  retirePendingRun(host: Host, runId: string): ChatQueueItem[] {
    const removed = host.chatQueue.filter((item) => item.pendingRunId === runId);
    const scope = resolveStoredUiConversationIdentity(host, host.sessionKey);
    const state = this.state(host);
    const local = state.byScope.get(storedChatOutboxScopeKey(scope));
    if (local) {
      local.queue = local.queue.filter((item) => item.pendingRunId !== runId);
    }
    for (const item of removed) {
      this.volatile.delete(item.id);
    }
    this.syncHost(host);
    return removed;
  }
  stage(host: Host, scope: Scope, item: ChatQueueItem): ChatQueueItem {
    const state = this.state(host);
    const local = locateLocalOutboxItem(state, item.id);
    const stage = this.staged.get(item) ??
      (local && this.staged.get(local.queue[local.index]!)) ?? {
        active: !state.durableSeen.has(item.id),
      };
    // Mark before publishing the projection so synchronous observers see its
    // real custody. Weak tokens follow copies without retaining finished input.
    this.staged.set(item, stage);
    return this.keep(host, scope, item);
  }
  private replaceStage(previous: ChatQueueItem, next?: ChatQueueItem): void {
    const stage = this.staged.get(previous);
    if (!stage) {
      return;
    }
    if (next) {
      this.staged.set(next, stage);
    } else {
      stage.active = false;
    }
  }
  releaseProjection(host: Host, id: string): void {
    const state = this.hosts.get(host);
    const local = state && locateLocalOutboxItem(state, id);
    if (local) {
      this.replaceStage(local.queue[local.index]!);
      local.queue.splice(local.index, 1);
      this.prune(host);
    }
  }
  keep(
    host: Host,
    { sessionKey, agentId }: Scope,
    item: ChatQueueItem,
    retryable = false,
    draft?: SubmittedDraft,
  ): ChatQueueItem {
    const scope = { sessionKey, agentId };
    if (retryable && draft && outboxOwnerKey(host) !== this.ownerGatewayKey) {
      this.volatile.set(item.id, { scope, item, owner: host, draft });
      this.publishAttention();
      this.publish();
      return item;
    }
    const state = this.state(host);
    const key = storedChatOutboxScopeKey(scope);
    const retained = [
      ...(read(host, scope)?.queue ?? []),
      ...[...this.volatile.values()]
        .filter((entry) => storedChatOutboxScopeKey(entry.scope) === key)
        .map((entry) => entry.item),
      ...[...this.hosts.values()].flatMap(
        (projection) =>
          projection.byScope.get(key)?.queue.filter((entry) => isActiveLocal(projection, entry)) ??
          [],
      ),
    ];
    const positioned = positionChatOutboxItem(host, scope, item, retained);
    const stage =
      this.staged.get(item) ??
      this.staged.get(retained.find((entry) => entry.id === item.id) ?? item);
    if (draft && item.attachmentPayload && !stage?.active) {
      this.staged.set(positioned, { active: true });
    } else if (stage) {
      this.staged.set(positioned, stage);
    }
    if (!outboxPayloadMatchesOwner(host, positioned)) {
      return positioned;
    }
    if (retryable || this.volatile.has(item.id)) {
      const local = locateLocalOutboxItem(state, item.id);
      local?.queue.splice(local.index, 1);
      this.volatile.set(item.id, {
        scope,
        item: positioned,
        owner: host,
        draft: draft ?? this.volatile.get(item.id)?.draft,
      });
      this.publish(host);
      return positioned;
    }
    const queue = [...(state.byScope.get(key)?.queue ?? [])];
    const index = queue.findIndex((entry) => entry.id === item.id);
    if (index < 0) {
      queue.push(positioned);
    } else {
      queue[index] = positioned;
    }
    queue.sort(compareChatQueueOrder);
    state.byScope.set(key, { scope, queue });
    this.syncHost(host);
    return positioned;
  }
  change(
    host: Host,
    id: string,
    update?: (item: ChatQueueItem) => ChatQueueItem,
    retryable = false,
  ): ChatQueueItem | null {
    if (this.admissions.pending(id)?.sourceId) {
      return null;
    }
    const volatile = this.volatile.get(id);
    if (volatile) {
      const current = volatile.item;
      if (update) {
        volatile.item = update(current);
        this.replaceStage(current, volatile.item);
        volatile.owner = host;
      } else {
        if (volatile.draft && this.staged.get(current)?.active) {
          retireOutboxPayload(current);
        }
        this.replaceStage(current);
        this.volatile.delete(id);
      }
      this.publishAttention();
      this.publish(host);
      this.prune();
      return update ? volatile.item : current;
    }
    const state = this.state(host);
    const match = locateLocalOutboxItem(state, id);
    if (!match) {
      this.prune(host);
      return null;
    }
    const current = match.queue[match.index]!;
    if (update) {
      const next = update(current);
      this.replaceStage(current, next);
      if (retryable) {
        return this.keep(host, match.scope, next, true);
      }
      match.queue[match.index] = next;
      this.syncHost(host);
      return next;
    }
    const stored = this.durable(host, id)?.queue.find((item) => item.id === id);
    if (stored) {
      state.durableSeen.add(id);
      match.queue[match.index] = projectChatOutboxItem(stored, current);
    } else {
      this.replaceStage(current);
      match.queue.splice(match.index, 1);
    }
    this.syncHost(host);
    return current;
  }
  adoptPayload(
    host: Host,
    source: ChatQueueItem,
    update: PayloadUpdate,
  ): ChatQueueItem | "storage-failed" | "unverified" | "superseded" | null {
    if (this.ownerGatewayKey !== outboxOwnerKey(host) || !this.admissions.canMutate(source.id)) {
      return null;
    }
    const located = this.locate(host, source.id);
    if (!located || !samePayloadInput(source, located.item, update)) {
      return null;
    }
    const { item: current, scope, durable } = located;
    const next = { ...current, ...update };
    if (!durable) {
      return this.change(host, source.id, () => next);
    }
    const changed =
      durable.attachmentPayload?.key !== next.attachmentPayload?.key ||
      durable.attachmentStorageError !== next.attachmentStorageError;
    if (changed) {
      const committedItem = { ...durable, ...update };
      const key = storedChatOutboxScopeKey(scope);
      const live = this.live.get(key)?.get(source.id);
      const rebase = () => {
        // Storage notification reads live receipts synchronously; rebase only the still-owned one.
        if (live && this.live.get(key)?.get(source.id) === live) {
          live.item = { ...live.item, ...update };
          if (live.expectedDurableVersion) {
            live.expectedDurableVersion = { ...live.expectedDurableVersion, ...update };
          }
        }
      };
      const outcome = updateStoredChatComposerQueueItems(
        host,
        scope.sessionKey,
        [{ expected: durable, next: committedItem }],
        scope.agentId,
        undefined,
        rebase,
      );
      if (outcome !== "committed") {
        return outcome === "failed" ? "storage-failed" : outcome === "stale" ? null : outcome;
      }
    }
    const latest = this.locate(host, source.id);
    return latest && samePayloadInput(source, latest.item, update)
      ? this.keep(host, latest.scope, { ...latest.item, ...update })
      : "superseded";
  }

  update(
    host: Host,
    updates: readonly { id: string; update: (item: ChatQueueItem) => ChatQueueItem }[],
    onPersistence?: (outcome: ReturnType<typeof updateStoredChatComposerQueueItems>) => void,
  ): Array<ChatQueueItem | null> | null {
    const rows: Array<{
      item: ChatQueueItem;
      scope: Scope;
      durable?: ChatQueueItem;
      next: ChatQueueItem;
    }> = [];
    for (const { id, update } of updates) {
      if (!this.admissions.canMutate(id)) {
        return null;
      }
      const located = this.locateResult(host, id);
      if (located === "storage-failed") {
        onPersistence?.("failed");
        return null;
      }
      if (!located) {
        return null;
      }
      rows.push({ ...located, next: update(located.item) });
    }
    const durableRows = rows.filter((row) => row.durable);
    const outboxScope = durableRows[0]?.scope;
    const outcome = outboxScope
      ? updateStoredChatComposerQueueItems(
          host,
          outboxScope.sessionKey,
          durableRows.map(({ item, next }) => ({ expected: item, next })),
          outboxScope.agentId,
        )
      : "committed";
    onPersistence?.(outcome);
    const applied = outcome === "committed";
    for (const { item, scope, next } of durableRows) {
      const live = next.sendState === "sending" || next.sendState === "executing-command";
      if (applied) {
        if (next.sendState === "waiting-model") {
          this.keep(host, scope, next);
        } else {
          this.change(host, item.id);
        }
        this.projectLive(host, scope, item.id, live ? next : undefined);
      } else if (live) {
        this.syncHost(host);
      } else {
        this.projectLive(host, scope, item.id);
      }
    }
    if (!applied) {
      return null;
    }
    return rows.map(({ item, durable, next }) =>
      durable ? next : this.change(host, item.id, () => next),
    );
  }
  admit(
    host: Host,
    captured: ReturnType<typeof captureChatOutboxAdmission>,
    item: ChatQueueItem,
    replaces?: StoredChatQueueReplacement,
    onUnverifiedRetry?: (row: ChatQueueItem) => void,
  ) {
    if (outboxStorageScope(host) !== JSON.stringify([captured.gatewayOwner, captured.owner])) {
      return "storage-failed";
    }
    if (
      !this.admissions.canMutate(item.id) ||
      (replaces && !this.admissions.canMutate(replaces.id))
    ) {
      return "source-changed";
    }
    const positioned = this.keep(host, captured.scope, item);
    const volatileSource = replaces && this.volatile.get(replaces.id);
    const replacesFailedDraft =
      replaces &&
      volatileSource?.draft &&
      volatileSource.item.sendState === "failed" &&
      sameQueuedDeliveryVersion(volatileSource.item, replaces.expected);
    const result = admitStoredChatComposerQueueItemResult(
      host,
      captured,
      positioned,
      replacesFailedDraft ? undefined : replaces,
      () => {
        // All copies share this token. A committed or observed durable row revokes
        // rollback even when readback fails or the caller still holds an older copy.
        const stage = this.staged.get(positioned);
        if (stage) {
          stage.active = false;
        }
      },
    );
    if (result === "unverified" && onUnverifiedRetry) {
      if (this.volatile.get(item.id)?.item === positioned) {
        onUnverifiedRetry(positioned);
        this.publishAttention();
      }
    } else if (result === "unverified") {
      this.volatile.delete(item.id);
      this.keep(host, captured.scope, positioned);
    }
    if (result === "admitted") {
      this.observeDurable(item.id);
      if (item.sendState !== "waiting-model") {
        this.change(host, item.id);
      }
    }
    return result;
  }
  settleRetry(item: ChatQueueItem, outcome: "admitted" | "missing"): void {
    const entry = this.volatile.get(item.id);
    if (entry?.item !== item) {
      return;
    }
    if (outcome === "admitted") {
      this.observeDurable(item.id);
    } else if (entry.draft && item.attachmentPayload) {
      this.staged.set(item, { active: true });
    }
    this.publishAttention();
  }
  canReviewPaused(scope: Scope, item: ChatQueueItem): boolean {
    const key = storedChatOutboxScopeKey(scope);
    return (
      !this.admissions.pending(item.id) &&
      !this.volatile.has(item.id) &&
      !this.savedInputs.has(item.id) &&
      !this.readLive(key, item.id, item) &&
      !hasWaitingModelProjection(this.hosts.values(), key, item.id) &&
      !this.findPane((pane) => pane.chatQueuedEdit?.id === item.id)
    );
  }
  removeStored(
    host: Composer,
    scope: Scope,
    item: ChatQueueItem,
    discard?: boolean,
    retirement?: Pick<PromptReceipt, "removed">,
  ) {
    if (this.ownerGatewayKey !== outboxOwnerKey(host) || !outboxPayloadMatchesOwner(host, item)) {
      return "failed" as const;
    }
    const outcome = updateStoredChatComposerQueueItems(
      host,
      scope.sessionKey,
      [{ expected: item, next: null }],
      scope.agentId,
      discard ? true : undefined,
      undefined,
      retirement,
    );
    const key = JSON.stringify([storedChatOutboxScopeKey(scope), item.id]);
    if (
      outcome === "unverified" &&
      discard &&
      readParkedChatQueueRows(this.ownerGatewayKey, scope)?.has(item.id)
    ) {
      const { sessionKey, agentId } = scope;
      this.unverifiedDiscards.set(key, { scope: { sessionKey, agentId }, item });
    } else if (outcome === "committed") {
      this.unverifiedDiscards.delete(key);
    }
    return outcome;
  }
  settlePausedDiscards(host: Composer) {
    const removed: Array<{ scope: Scope; item: ChatQueueItem }> = [];
    if (this.ownerGatewayKey === outboxOwnerKey(host)) {
      for (const [key, entry] of this.unverifiedDiscards) {
        const result = verifyStoredChatQueueItem(host, entry.scope, entry.item);
        if (result !== "unverified") {
          this.unverifiedDiscards.delete(key);
          if (result === "missing") {
            removed.push(entry);
          }
        }
      }
      for (const { scope, item } of removed) {
        this.finishPausedDiscard(host, scope, item);
      }
    }
    return { removed: removed.map(({ item }) => item), pending: this.unverifiedDiscards.size > 0 };
  }
  finishPausedDiscard(host: Composer, scope: Scope, item: ChatQueueItem): void {
    forgetParkedChatQueueItem(this.ownerGatewayKey, scope, item.id);
    this.admissions.release(item.id);
    this.publish(undefined, true);
    this.finishDiscard(host, scope, item);
    this.prune();
  }
  private finishDiscard(host: Composer, scope: Scope, item: ChatQueueItem): void {
    if (item.sendRunId) {
      this.admissions.cancelRequests(
        host,
        { sessionKey: item.routingSessionKey ?? scope.sessionKey, agentId: scope.agentId },
        item.sendRunId,
      );
    }
    for (const pane of this.panes) {
      subscriptions.get(pane)?.onDiscard?.(item);
    }
  }
  remove(
    host: Host,
    id: string,
    options?: {
      discard?: boolean;
      captured?: CapturedChatOutboxInput<VolatileInput>;
      onPersistence?: (outcome: ReturnType<typeof updateStoredChatComposerQueueItems>) => void;
    },
  ): ChatQueueItem | null {
    const captured = options?.captured;
    if (!this.admissions.canMutate(id)) {
      return null;
    }
    if (
      captured &&
      (this.volatile.get(id) !== captured.entry ||
        captured.entry.item !== captured.item ||
        [...owners.values()].some((owner) =>
          owner.findPane((pane) => pane.chatQueuedEdit?.id === id),
        ))
    ) {
      return null;
    }
    delete this.savedInputs.get(id)?.current;
    const located = captured
      ? { scope: captured.entry.scope, item: captured.item, durable: undefined }
      : this.locateResult(host, id);
    if (located === "storage-failed") {
      options?.onPersistence?.("failed");
      return null;
    }
    const durable = located?.durable;
    const local = host.chatQueue.find((item) => item.id === id);
    const live = located && this.readLive(storedChatOutboxScopeKey(located.scope), id, durable);
    if (
      live &&
      live.owner !== host &&
      !(local && durable && LIVE_VERSION_KEYS.every((key) => local[key] === durable[key]))
    ) {
      this.syncHost(host);
      return null;
    }
    if (located?.durable) {
      const outcome = this.removeStored(
        host,
        located.scope,
        located.item,
        options?.discard,
        this.savedInputs.get(id) ?? projectedPrompts.get(located.item),
      );
      // The row can disappear before failed verification; retirement needs the recorded outcome.
      options?.onPersistence?.(outcome);
      if (outcome !== "committed") {
        if (outcome === "unverified" && projectedPrompts.has(located.item)) {
          this.projectLive(host, located.scope, id);
        }
        this.syncHost(host);
        return null;
      }
    }
    forgetParkedChatQueueItem(
      this.ownerGatewayKey,
      located?.scope ?? resolveStoredUiConversationIdentity(host, host.sessionKey),
      id,
    );
    if (located) {
      if (!durable && options?.discard && located.item.sendState === "failed") {
        retireChatFailureInMemory(host, located.scope, located.item.supersededFailureRunId);
      }
      projectedPrompts.delete(located.item);
      this.savedInputs.delete(id);
      this.admissions.release(id);
      this.projectLive(host, located.scope, id);
      this.change(host, id);
    }
    this.publish(undefined, true);
    if (located && options?.discard) {
      this.finishDiscard(host, located.scope, located.item);
    }
    return located?.item ?? null;
  }
  failedDraft(id: string): SubmittedDraft | undefined {
    const entry = this.volatile.get(id);
    return entry?.item.sendState === "failed" ? entry.draft : undefined;
  }
  hasVolatile(_host: Host, id: string): boolean {
    return this.volatile.has(id) && !this.admissions.pending(id);
  }
  findPane(matches: (host: Host) => boolean) {
    return [...this.panes].find(matches);
  }
  waitForDeliveryProgress() {
    return (this.deliveryProgress ??= createDeferredCore()).promise;
  }
  syncSending(host: Host): void {
    this.deliveryProgress?.resolve();
    this.deliveryProgress = undefined;
    if (typeof host.chatSending !== "boolean" || outboxOwnerKey(host) !== this.ownerGatewayKey) {
      return;
    }
    this.state(host);
    const selection = {
      sessionKey: host.sessionKey,
      hello: host.hello ?? null,
      assistantAgentId: host.assistantAgentId,
      agentsList: host.agentsList,
    };
    let sending = false;
    let scopeKey: string | null = null;
    for (const pending of this.pendingSends) {
      if (
        pending.host.client !== pending.client ||
        outboxOwnerKey(pending.host) !== this.ownerGatewayKey
      ) {
        this.pendingSends.delete(pending);
      } else if (pending.matchesSelection(selection)) {
        sending = true;
        scopeKey = pending.scopeKey ?? scopeKey;
      }
    }
    host.chatSendingScopeKey = scopeKey;
    host.chatSending = sending;
    this.prune(host);
  }
  private publishSending(origin: Host): void {
    this.syncSending(origin);
    for (const pane of this.panes) {
      if (pane !== origin) {
        this.syncSending(pane);
      }
    }
  }
  resetSending(host: Host): void {
    for (const pending of this.pendingSends) {
      if (pending.host === host) {
        this.pendingSends.delete(pending);
      }
    }
    this.publishSending(host);
    this.prune(host);
  }
  beginSending(
    host: Host,
    matchesSelection: PendingSend["matchesSelection"],
    scope?: Scope,
  ): () => void {
    this.state(host);
    const pending = {
      host,
      client: host.client,
      matchesSelection,
      scopeKey: scope ? storedChatOutboxScopeKey(scope) : null,
    };
    // Retained panes share delivery activity, including a legacy Retry's captured
    // presentation target. A pane-local receipt hides active sends after navigation.
    this.pendingSends.add(pending);
    this.publishSending(host);
    return () => {
      if (this.pendingSends.delete(pending)) {
        this.publishSending(host);
        this.prune(host);
      }
    };
  }
  hasPendingSubmission(scope: Scope, item: ChatQueueItem): boolean {
    const live = this.readLive(storedChatOutboxScopeKey(scope), item.id, item);
    return Boolean(live?.submissionIsCurrent);
  }
  deferSubmissionWake(scope: Scope, item: ChatQueueItem, wake: () => void): boolean {
    const live = this.readLive(storedChatOutboxScopeKey(scope), item.id, item);
    if (!live?.submissionIsCurrent) {
      return false;
    }
    live.onSubmissionReleased = wake;
    return true;
  }
  needsReview(scope: Scope, item: ChatQueueItem): boolean {
    const key = storedChatOutboxScopeKey(scope);
    return (
      !this.readLive(key, item.id, item) &&
      !hasWaitingModelProjection(this.hosts.values(), key, item.id) &&
      storedChatOutboxItemNeedsReview(item)
    );
  }
  beginSubmission(
    host: Host,
    id: string,
    options: { inline: boolean; isCurrent: () => boolean },
  ): { release(): void } | undefined {
    const located = this.locate(host, id);
    if (
      !located?.durable ||
      located.item.sendState !== "waiting-idle" ||
      located.durable.sendState !== "waiting-idle" ||
      !located.item.sendRunId ||
      (located.item.sendAttempts ?? 0) !== 0 ||
      located.item.sendRequestStartedAtMs !== undefined
    ) {
      return undefined;
    }
    const key = storedChatOutboxScopeKey(located.scope);
    const entries = this.live.get(key) ?? new Map<string, LiveProjection>();
    const projection: LiveProjection = {
      item: options.inline ? { ...located.item, sendState: "submitting" } : located.item,
      owner: host,
      expectedDurableVersion: located.durable,
      submissionIsCurrent: options.isCurrent,
    };
    entries.set(id, projection);
    this.live.set(key, entries);
    this.publish(host);
    return {
      release: () => {
        if (this.live.get(key)?.get(id) !== projection) {
          return;
        }
        this.projectLive(host, located.scope, id);
        if (projection.onSubmissionReleased && options.isCurrent()) {
          projection.onSubmissionReleased();
        }
      },
    };
  }
  private projectLive(host: Host, scope: Scope, id: string, item?: ChatQueueItem): void {
    const key = storedChatOutboxScopeKey(scope);
    const live = this.live.get(key) ?? new Map<string, LiveProjection>();
    if (item) {
      live.set(id, { item, owner: host });
      this.live.set(key, live);
    } else {
      live.delete(id);
      this.pruneLiveScope(key, live);
    }
    this.publish(host);
    this.prune(host);
  }
  // Abort may run before a pane is enrolled. Read custody without creating a foreground projection.
  retainedQueueIds(host: Composer, scope: Scope): ReadonlySet<string> {
    const key = storedChatOutboxScopeKey(scope);
    const ids = new Set(read(host, scope)?.queue.map((item) => item.id));
    for (const state of this.hosts.values()) {
      state.byScope.get(key)?.queue.forEach((item) => ids.add(item.id));
    }
    for (const id of this.live.get(key)?.keys() ?? []) {
      ids.add(id);
    }
    for (const entry of this.volatile.values()) {
      if (storedChatOutboxScopeKey(entry.scope) === key) {
        ids.add(entry.item.id);
      }
    }
    return ids;
  }
  allItems(host: Host): ChatQueueItem[] {
    const durable = listOutboxes(host).flatMap((outbox) =>
      this.snapshot(host, outbox, outbox.queue),
    );
    const local = [...this.state(host).byScope.values()].flatMap(({ queue }) => queue);
    const items = new Map(
      [...local, ...durable, ...[...this.volatile.values()].map((entry) => entry.item)].map(
        (item) => [item.id, item],
      ),
    );
    this.prune(host);
    return [...items.values()].filter((item) => outboxPayloadMatchesOwner(host, item));
  }
  private prune(host?: Host): void {
    const state = host ? this.hosts.get(host) : undefined;
    if (host && state && !this.panes.has(host) && !hasActiveChatOutboxProjection(state)) {
      this.hosts.delete(host);
    }
    const empty = () =>
      !this.unsubscribe &&
      !this.pendingSends.size &&
      !this.savedInputs.size &&
      !this.live.size &&
      !this.hosts.size &&
      !this.volatile.size &&
      !this.admissions.hasRequests &&
      !this.unverifiedDiscards.size &&
      !hasParkedChatQueueRows(this.ownerGatewayKey);
    if (empty()) {
      queueMicrotask(() => {
        if (empty() && owners.get(this.ownerGatewayKey) === this) {
          owners.delete(this.ownerGatewayKey);
          chatOutboxAttentionOwners.delete(this.ownerGatewayKey);
          this.reloadRecovery.dispose();
        }
      });
    }
  }
}
const owners = new Map<string, ChatOutboxGatewayOwner>();
const hostOwners = new WeakMap<Host, ChatOutboxGatewayOwner>();
export type ChatOutboxPaneBinding = { readonly owner: ChatOutboxGatewayOwner };
const subscriptions = new WeakMap<
  Composer,
  { binding: ChatOutboxPaneBinding; onDiscard?: (item: ChatQueueItem) => void } | null
>();
export function chatOutboxPaneBinding(host: Host) {
  const subscription = subscriptions.get(host);
  return subscription ? subscription.binding : subscription;
}
export function chatOutboxOwner(host: Composer): ChatOutboxGatewayOwner {
  const key = outboxOwnerKey(host);
  const owner = owners.get(key) ?? new ChatOutboxGatewayOwner(key);
  owners.set(key, owner);
  chatOutboxAttentionOwners.set(key, owner);
  owner.reloadRecovery.bind(host.outboxRecovery);
  owner.adoptSubscriptions(host);
  return owner;
}
