import { readOfflineStorageScope } from "../../app/boot-record.ts";
import type { ChatQueueItem } from "../../lib/chat/chat-types.ts";
import {
  INTERRUPTED_SETTINGS_WAIT_ERROR,
  MAX_STORED_QUEUE_ITEMS,
  normalizeStoredQueueItem,
  sameQueuedDeliveryVersion,
  type StoredComposerSession,
} from "../../lib/chat/outbox-store-codec.ts";
import { retireRemovedOutboxPayloads } from "../../lib/chat/outbox-store-payload-retirement.ts";
import {
  outboxPayloadMatchesOwner,
  outboxStorageScope,
  storedChatOutboxScopeKey,
  type ComposerStorageTarget,
  type StoredChatOutboxScope,
} from "../../lib/chat/outbox-store-scope.ts";
import {
  addInlineOutboxFailureRuns,
  applyStoredChatOutboxScope,
  notifyStoredChatOutboxChanges,
  readStoredOutboxStore as readStore,
  resolvePendingComposerSessions,
  storageTargetForComposer,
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
    !session?.draft &&
    !session?.goalMode &&
    !session?.replyTarget &&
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
  if (
    !item.id?.trim() ||
    (!item.text?.trim() &&
      !item.attachments?.length &&
      !item.attachmentPayload &&
      !item.attachmentStorageError) ||
    item.pendingRunId ||
    (item.sendState === "sending" && !item.sendRunId)
  ) {
    return null;
  }
  const attachments = (item.attachments ?? []).map((attachment) => {
    const { dataUrl: _dataUrl, previewUrl: _previewUrl, ...metadata } = attachment;
    if (item.attachmentPayload) {
      return metadata;
    }
    const dataUrl = getChatAttachmentDataUrl(attachment);
    if (dataUrl) {
      return Object.assign(metadata, { dataUrl });
    }
    return item.attachmentStorageError ? metadata : null;
  });
  if (item.attachments?.length && attachments.some((attachment) => attachment === null)) {
    return null;
  }
  const serialized = normalizeStoredQueueItem({
    ...applyStoredChatOutboxScope(item, scope),
    attachments: attachments.length ? attachments : undefined,
    ...(item.sendState === "waiting-model" ? { sendError: INTERRUPTED_SETTINGS_WAIT_ERROR } : {}),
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

function readAdmission(
  storage: Storage,
  target: ComposerStorageTarget,
  scope: StoredChatOutboxScope,
  expected: ChatQueueItem,
  replacedPayload?: ChatQueueItem["attachmentPayload"],
): "admitted" | "missing" | "unverified" {
  const store = readStore(storage, target);
  const row = store.sessions[storedChatOutboxScopeKey(scope)]?.queue?.find(
    (entry) => entry.id === expected.id,
  );
  if (!row) {
    const payload = expected.attachmentPayload?.key;
    const retained = [
      ...Object.values(store.sessions),
      ...Object.values(store.recovery).map((entry) => entry.session),
    ].some((session) =>
      session.queue?.some(
        (entry) =>
          entry.id === expected.id || (payload && entry.attachmentPayload?.key === payload),
      ),
    );
    return retained ? "unverified" : "missing";
  }
  if (!queueItemsEqual(row, expected, scope)) {
    return "unverified";
  }
  if (replacedPayload) {
    retireRemovedOutboxPayloads(storage, target, replacedPayload, store);
  }
  return "admitted";
}

export function verifyStoredChatQueueItem(
  state: ChatComposerScope,
  scope: StoredChatOutboxScope,
  item: ChatQueueItem,
  replacedPayload?: ChatQueueItem["attachmentPayload"],
): "admitted" | "missing" | "unverified" {
  const storage = getSafeSessionStorage();
  if (!storage || !outboxPayloadMatchesOwner(state, item)) {
    return "unverified";
  }
  try {
    const expected = serializeQueueItemForScope(item, scope);
    return expected
      ? readAdmission(storage, storageTargetForComposer(state), scope, expected, replacedPayload)
      : "unverified";
  } catch {
    return "unverified";
  }
}

export function admitStoredChatComposerQueueItemResult(
  state: ChatComposerScope,
  captured: ReturnType<typeof captureChatOutboxAdmission>,
  item: ChatQueueItem,
  replaces?: StoredChatQueueReplacement,
  onDurable?: () => void,
): ChatQueueAdmissionResult {
  const storage = getSafeSessionStorage();
  if (
    !storage ||
    !captured.scope.sessionKey.trim() ||
    captured.owner !== readOfflineStorageScope(state) ||
    captured.gatewayOwner !== storageTargetForComposer(state).gatewayOwner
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
    const target = storageTargetForComposer(state);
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
    const replacedPayload = replaces?.expected.attachmentPayload;
    writeStore(storage, target, store, {
      afterCommit: observedDurable,
      deferPayloadRetirement: Boolean(replacedPayload),
    });
    const result = readAdmission(storage, target, scope, serialized, replacedPayload);
    notifyStoredChatOutboxChanges();
    return result === "admitted" ? result : "unverified";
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
