import { readOfflineStorageScope } from "../../app/boot-record.ts";
import { t } from "../../i18n/index.ts";
import { isCapturedInterrupt } from "../../lib/chat/chat-queue-order.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  MAX_STORED_QUEUE_ITEMS,
  normalizeStoredQueueItem,
  sameQueuedDeliveryVersion,
  type StoredComposerSession,
} from "../../lib/chat/outbox-store-codec.ts";
import {
  outboxPayloadMatchesOwner,
  outboxStorageScope,
  storedChatOutboxScopeKey,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
import {
  addInlineOutboxFailureRuns,
  applyStoredChatOutboxScope,
  hasStoredComposerDraftInput,
  notifyStoredChatOutboxChanges,
  readStoredOutboxStore as readStore,
  resolvePendingComposerSessions,
  storageTargetForComposer,
  storedQueueSendState,
  writeStoredOutboxStore as writeStore,
  type captureChatOutboxAdmission,
  type ChatComposerScope,
  type StoredComposerState,
} from "../../lib/chat/outbox-store.ts";
import { getSafeSessionStorage } from "../../local-storage.ts";
import { getChatAttachmentDataUrl } from "./attachment-payload-store.ts";

export type StoredChatQueueReplacement = {
  id: string;
  expected: ChatQueueItem;
};

function writeStoredComposerSession(
  store: StoredComposerState,
  storeSessionKey: string,
  session: StoredComposerSession | null,
  queue: ChatQueueItem[],
): void {
  if (
    (!session || !hasStoredComposerDraftInput(session)) &&
    session?.draftRevision === undefined &&
    queue.length === 0
  ) {
    delete store.sessions[storeSessionKey];
    return;
  }
  const { queue: _queue, updatedAt: _updatedAt, ...draft } = session ?? {};
  store.sessions[storeSessionKey] = {
    ...draft,
    ...(queue.length ? { queue } : {}),
    updatedAt: Date.now(),
  };
}

export function serializeQueueItemForScope(
  item: ChatQueueItem,
  scope: StoredChatOutboxScope,
): ChatQueueItem | null {
  if (item.pendingRunId || (item.sendState === "sending" && !item.sendRunId)) {
    return null;
  }
  const attachments = [];
  for (const attachment of item.attachments ?? []) {
    const { dataUrl: _dataUrl, previewUrl: _previewUrl, ...metadata } = attachment;
    const dataUrl = item.attachmentPayload ? undefined : getChatAttachmentDataUrl(attachment);
    if (!dataUrl && !item.attachmentPayload && !item.attachmentStorageError) {
      return null;
    }
    attachments.push(dataUrl ? { ...metadata, dataUrl } : metadata);
  }
  const inFlight = item.sendState === "sending" || item.sendState === "waiting-reconnect";
  const key = item.sendAttempts ? "chat.queue.checkReceipt" : "chat.sendErrors.reviewDraft";
  const serialized = normalizeStoredQueueItem({
    ...applyStoredChatOutboxScope(item, scope),
    attachments: attachments.length ? attachments : undefined,
    ...(item.sendState === "waiting-model" ? { sendError: INTERRUPTED_SETTINGS_WAIT_ERROR } : {}),
    ...(inFlight && isCapturedInterrupt(item) ? { sendState: "held", sendError: t(key) } : {}),
  });
  return serialized;
}

function queueItemVersionMatches(
  stored: ChatQueueItem,
  expected: ChatQueueItem,
  scope: StoredChatOutboxScope,
  removing = false,
): boolean {
  // Deletion must compare captured provenance, including an invalid held destination.
  const canonicalExpected = removing
    ? normalizeStoredQueueItem(expected, scope)
    : serializeQueueItemForScope(expected, scope);
  if (canonicalExpected && isCapturedInterrupt(expected)) {
    const sendState = storedQueueSendState(expected);
    canonicalExpected.sendState = sendState === "sending" ? "held" : sendState;
    if (stored.attachmentStorageError !== canonicalExpected.attachmentStorageError) {
      return false;
    }
  }
  return Boolean(canonicalExpected && sameQueuedDeliveryVersion(stored, canonicalExpected));
}

function queueItemsEqual(
  stored: ChatQueueItem,
  canonicalExpected: ChatQueueItem,
  scope: StoredChatOutboxScope,
): boolean {
  const canonicalStored = serializeQueueItemForScope(stored, scope);
  return Boolean(
    canonicalStored && JSON.stringify(canonicalStored) === JSON.stringify(canonicalExpected),
  );
}

export type ChatQueueAdmissionResult =
  | "admitted"
  | "source-changed"
  | "full"
  | "storage-failed"
  | "unverified";

export function admitStoredChatComposerQueueItemResult(
  state: ChatComposerScope,
  captured: ReturnType<typeof captureChatOutboxAdmission>,
  item: ChatQueueItem,
  replaces?: StoredChatQueueReplacement,
  onDurable?: () => void,
): ChatQueueAdmissionResult {
  const storage = getSafeSessionStorage();
  const target = storageTargetForComposer(state);
  if (
    !storage ||
    !captured.scope.sessionKey.trim() ||
    captured.owner !== readOfflineStorageScope(state) ||
    captured.gatewayOwner !== target.gatewayOwner
  ) {
    return "storage-failed";
  }
  // Once bytes have a durable owner, failed readback cannot grant a memory-only
  // admission with a second delivery identity.
  let durable = false;
  const observedDurable = () => {
    durable = true;
    onDurable?.();
  };
  try {
    const store = readStore(storage, target);
    const scope = captured.scope;
    const owned = { ...item, storageScope: item.storageScope ?? outboxStorageScope(state) };
    const serialized = outboxPayloadMatchesOwner(state, owned)
      ? serializeQueueItemForScope(owned, scope)
      : null;
    if (!serialized) {
      return "storage-failed";
    }
    const migrated = resolvePendingComposerSessions(store, state);
    const storeSessionKey = storedChatOutboxScopeKey(scope);
    const session = store.sessions[storeSessionKey] ?? null;
    const storedQueue = session?.queue ?? [];
    if (
      replaces &&
      !storedQueue.some(
        (entry) =>
          entry.id === replaces.id && queueItemVersionMatches(entry, replaces.expected, scope),
      )
    ) {
      return "source-changed";
    }
    const queue = storedQueue.filter((entry) => entry.id !== replaces?.id);
    const existing = queue.find((entry) => entry.id === serialized.id);
    if (existing) {
      observedDurable();
      if (!queueItemsEqual(existing, serialized, scope)) {
        return "unverified";
      }
      if (migrated) {
        writeStore(storage, target, store);
        notifyStoredChatOutboxChanges();
      }
      return "admitted";
    }
    if (queue.length >= MAX_STORED_QUEUE_ITEMS) {
      return "full";
    }
    writeStoredComposerSession(store, storeSessionKey, session, [...queue, serialized]);
    if (captured.inlineFailureRunIds?.length) {
      addInlineOutboxFailureRuns(store, storeSessionKey, captured.inlineFailureRunIds);
    }
    if (captured.awaitingDefaults) {
      store.sessions[storeSessionKey]!.awaitingDefaults = true;
    }
    writeStore(storage, target, store, { afterCommit: observedDurable });
    const persisted = readStore(storage, target).sessions[storeSessionKey]?.queue?.find(
      (entry) => entry.id === serialized.id,
    );
    const admitted = Boolean(persisted && queueItemsEqual(persisted, serialized, scope));
    notifyStoredChatOutboxChanges();
    return admitted ? "admitted" : "unverified";
  } catch {
    return durable ? "unverified" : "storage-failed";
  }
}

export function updateStoredChatComposerQueueItems(
  state: ChatComposerScope,
  sessionKey: string,
  updates: readonly { expected: ChatQueueItem; next: ChatQueueItem | null }[],
  agentId?: string,
  discardRejected?: true,
  beforeNotify?: () => void,
  retirement: { removed?: () => boolean } = {},
): "committed" | "superseded" | "stale" | "failed" | "unverified" {
  if (updates.length === 0) {
    return "committed";
  }
  const storage = getSafeSessionStorage();
  if (
    !storage ||
    !sessionKey.trim() ||
    updates.some(({ expected, next }) => (next ? expected.id !== next.id : !expected.id.trim()))
  ) {
    return "failed";
  }
  let written = false;
  try {
    const target = storageTargetForComposer(state);
    const store = readStore(storage, target);
    const scope = {
      sessionKey,
      agentId: agentId ?? updates[0]!.expected.agentId ?? updates[0]!.next?.agentId,
    };
    const storeSessionKey = storedChatOutboxScopeKey(scope);
    const session = store.sessions[storeSessionKey] ?? null;
    const nextQueue = (session?.queue ?? []).slice();
    let changed = false;
    for (const { expected, next } of updates) {
      const index = nextQueue.findIndex((entry) => entry.id === expected.id);
      if (index < 0 && next === null) {
        continue;
      }
      if (
        index < 0 ||
        !queueItemVersionMatches(nextQueue[index]!, expected, scope, next === null)
      ) {
        return "stale";
      }
      if (next === null) {
        const row = nextQueue[index]!;
        if (discardRejected && row.sendState === "failed" && row.supersededFailureRunId) {
          const retired = (store.retiredFailureRuns ??= {});
          const runId = row.supersededFailureRunId;
          (retired[storeSessionKey] ??= []).push(runId);
        }
        nextQueue.splice(index, 1);
      } else {
        const serializedNext = serializeQueueItemForScope(next, scope);
        if (!serializedNext) {
          return "failed";
        }
        nextQueue[index] = serializedNext;
      }
      changed = true;
    }
    if (!changed) {
      return "committed";
    }
    const isPersisted = () => {
      const persistedQueue = readStore(storage, target).sessions[storeSessionKey]?.queue ?? [];
      return updates.every(({ expected, next }) => {
        const persisted = persistedQueue.find((entry) => entry.id === expected.id);
        if (next === null) {
          return !persisted;
        }
        const serializedNext = serializeQueueItemForScope(next, scope);
        if (
          persisted &&
          serializedNext &&
          isCapturedInterrupt(next) &&
          next.storageScope === outboxStorageScope(state) &&
          persisted.storageScope === outboxStorageScope(state, true)
        ) {
          serializedNext.storageScope = persisted.storageScope;
        }
        return Boolean(
          persisted && serializedNext && queueItemsEqual(persisted, serializedNext, scope),
        );
      });
    };
    writeStoredComposerSession(store, storeSessionKey, session, nextQueue);
    writeStore(storage, target, store, {
      afterCommit: () => {
        written = true;
      },
    });
    // Payload custody must rebase live receipts after a verified commit, before synchronous readers.
    if (beforeNotify) {
      try {
        if (!isPersisted()) {
          return "superseded";
        }
        beforeNotify();
      } finally {
        notifyStoredChatOutboxChanges();
      }
    } else {
      notifyStoredChatOutboxChanges();
    }
    retirement.removed = isPersisted;
    return isPersisted() ? "committed" : "superseded";
  } catch {
    // Accepted Storage writes keep their payload custody even when a later read fails.
    return written ? "unverified" : "failed";
  }
}
