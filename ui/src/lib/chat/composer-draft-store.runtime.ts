import { listen } from "../reactive/listener.ts";
import { attachmentSize, type StoredAttachment } from "./attachment-storage.ts";
import type {
  ChatGoalDraftMode,
  ChatReplyTarget,
  DurableChatDraftPresence,
  DurableComposerDraft,
  DurableComposerDraftScope,
} from "./chat-types.ts";
import { notifyDurableComposerDraftChanges } from "./composer-draft-changes.ts";
import {
  DRAFT_EXPIRY_MS,
  isActiveDraft,
  parseStoredDraft,
  storedDraftResult,
  type StoredDurableComposerDraft,
} from "./composer-draft-store-codec.ts";
import {
  draftRecordKey as recordKey,
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { restoreGoalDraft, storeGoalDraft } from "./goal-draft.ts";
import type { FoldedDraftSources } from "./outbox-recovery.ts";
import {
  CHAT_DRAFT_PREFIX,
  needsSeparateDraftKey,
  storedQuestionDraftScopeKey,
} from "./outbox-store-scope.ts";
import {
  hasStoredComposerDraftInput,
  parseStoredChatOutboxScope,
  storedChatOutboxScopeKey,
} from "./outbox-store.ts";

export type {
  DurableChatDraftPresence,
  DurableComposerDraft,
  DurableComposerDraftScope,
  DurableDraftModelSelection,
  DurableQuestionDraft,
} from "./chat-types.ts";

export { subscribeDurableComposerDraftChanges } from "./composer-draft-changes.ts";

const STORE_NAME = "composerDrafts";
const OWNER_INDEX = "ownerKey";
const CHAT_SCOPE_PREFIX = "chat:v3:";
const MAX_ACTIVE_DRAFTS_PER_OWNER = 20;
const MAX_DURABLE_DRAFT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

type ReadDurableComposerDraft = DurableComposerDraft & { writeId: string };

type DurableComposerDraftReadResult =
  | { status: "found"; draft: ReadDurableComposerDraft; pendingDictationIds?: readonly string[] }
  | {
      status: "not-found";
      revision?: number;
      writeId?: string;
      pendingDictationIds?: readonly string[];
    }
  | { status: "storage-failed" };

type DurableComposerDraftWriteResult =
  | { status: "persisted"; revision?: number; writeId?: string }
  | { status: "conflict" }
  | { status: "dictation-missing" }
  | { status: "payload-too-large"; revision?: number; writeId?: string }
  | { status: "storage-failed" };

let lastFenceRevision = 0;

let sweptDatabase: IDBDatabase | null = null;
async function openDraftDatabase(): Promise<IDBDatabase> {
  const database = await openControlUiDatabase();
  if (sweptDatabase !== database) {
    sweptDatabase = database;
    globalThis.setTimeout(() => void sweepExpiredRecords(database).catch(() => undefined), 0);
  }
  return database;
}

async function withDraftStore<const Result extends { status: string }>(
  operation: (store: IDBObjectStore) => Promise<Result>,
  abortOnError = false,
): Promise<Result | { status: "storage-failed" }> {
  let transaction: IDBTransaction | undefined;
  try {
    const database = await openDraftDatabase();
    transaction = database.transaction(STORE_NAME, "readwrite");
    return await operation(transaction.objectStore(STORE_NAME));
  } catch {
    if (abortOnError) {
      try {
        transaction?.abort();
      } catch {}
    }
    return { status: "storage-failed" };
  }
}

function ownerKey(
  scope: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">,
): string {
  return JSON.stringify([scope.gatewayOwner, scope.recoveryScope]);
}

function nextFenceRevision(baseline: number): number {
  const revision = Math.max(Date.now(), baseline + 1, lastFenceRevision + 1);
  lastFenceRevision = revision;
  return revision;
}

function tombstone(
  record: StoredDurableComposerDraft,
  now: number,
  revision = nextFenceRevision(record.revision),
): StoredDurableComposerDraft {
  return {
    ...record,
    revision,
    text: "",
    mentions: undefined,
    goalMode: undefined,
    previousInput: undefined,
    goalAttachments: undefined,
    replyTarget: undefined,
    modelSelection: undefined,
    permissionMode: undefined,
    attachments: [],
    questionDrafts: undefined,
    updatedAt: now,
    writeId: `fence:${revision}`,
    selectionAnnotations: undefined,
  };
}

function expiredRecord(
  record: StoredDurableComposerDraft,
  now: number,
): StoredDurableComposerDraft | null | undefined {
  if (isLegacyChatDraft(record) || record.updatedAt > now - DRAFT_EXPIRY_MS) {
    return undefined;
  }
  return isActiveDraft(record)
    ? { ...tombstone(record, now), pendingDictationIds: undefined }
    : null;
}

function visitStoredDrafts(
  request: IDBRequest<IDBCursorWithValue | null>,
  transaction: IDBTransaction,
  visit: (record: StoredDurableComposerDraft, cursor: IDBCursorWithValue) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      stopAbort();
      // A caller may already have written a draft before starting its pruning scan.
      // Rejecting alone would let that write and partial pruning commit.
      try {
        transaction.abort();
      } catch {}
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const stopAbort = listen(
      transaction,
      "abort",
      () => reject(transaction.error ?? new Error("Draft scan aborted")),
      { once: true },
    );
    listen(request, "error", () => fail(request.error ?? new Error("Draft scan failed")), {
      once: true,
    });
    listen(request, "success", () => {
      try {
        const cursor = request.result;
        if (!cursor) {
          stopAbort();
          resolve();
          return;
        }
        const record = parseStoredDraft(cursor.value);
        if (record) {
          visit(record, cursor);
        }
        cursor.continue();
      } catch (error) {
        fail(error);
      }
    });
  });
}

export async function listDurableChatDraftPresence(
  owner: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">,
): Promise<
  | { status: "ready"; presence: ReadonlyMap<string, DurableChatDraftPresence> }
  | { status: "storage-failed" }
> {
  try {
    const database = await openControlUiDatabase();
    const transaction = database.transaction(STORE_NAME, "readonly");
    const store = transaction.objectStore(STORE_NAME);
    const presence = new Map<string, DurableChatDraftPresence>();
    await Promise.all([
      transactionComplete(transaction),
      visitStoredDrafts(
        store.index(OWNER_INDEX).openCursor(ownerKey(owner)),
        transaction,
        (record) => {
          if (
            record.gatewayOwner !== owner.gatewayOwner ||
            record.recoveryScope !== owner.recoveryScope ||
            !record.scopeKey.startsWith(CHAT_SCOPE_PREFIX) ||
            isFoldedChatDraft(record)
          ) {
            return;
          }
          presence.set(
            record.scopeKey.slice(CHAT_SCOPE_PREFIX.length),
            record.updatedAt > Date.now() - DRAFT_EXPIRY_MS
              ? { revision: record.revision, active: isActiveDraft(record) }
              : { revision: Number.MAX_SAFE_INTEGER, active: false },
          );
        },
      ),
    ]);
    return { status: "ready", presence };
  } catch {
    return { status: "storage-failed" };
  }
}

async function sweepExpiredRecords(database: IDBDatabase): Promise<void> {
  const transaction = database.transaction(STORE_NAME, "readwrite");
  const store = transaction.objectStore(STORE_NAME);
  const now = Date.now();
  let changed = false;
  await Promise.all([
    transactionComplete(transaction),
    visitStoredDrafts(store.openCursor(), transaction, (record, cursor) => {
      const expired = expiredRecord(record, now);
      if (expired === null) {
        cursor.delete();
        changed = true;
      } else if (expired) {
        cursor.update(expired);
        changed = true;
      }
    }),
  ]);
  if (changed) {
    notifyDurableComposerDraftChanges();
  }
}

async function pruneOwnerRecords(
  store: IDBObjectStore,
  currentOwnerKey: string,
  now: number,
): Promise<void> {
  const active: Pick<StoredDurableComposerDraft, "key" | "updatedAt">[] = [];
  await visitStoredDrafts(
    store.index(OWNER_INDEX).openCursor(currentOwnerKey),
    store.transaction,
    (record, cursor) => {
      const expired = expiredRecord(record, now);
      if (expired === null) {
        cursor.delete();
      } else if (expired) {
        cursor.update(expired);
      } else if (isActiveDraft(record) && !isLegacyChatDraft(record)) {
        active.push({ key: record.key, updatedAt: record.updatedAt });
      }
    },
  );
  active.sort((left, right) => right.updatedAt - left.updatedAt);
  for (const { key } of active.slice(MAX_ACTIVE_DRAFTS_PER_OWNER)) {
    const record = parseStoredDraft(await requestResult(store.get(key)));
    if (!record) {
      store.transaction.abort();
      throw new Error("Draft disappeared during pruning");
    }
    store.put(tombstone(record, now));
  }
}

function isLegacyChatDraft(record: StoredDurableComposerDraft): boolean {
  return (
    !record.scopeKey.startsWith(CHAT_SCOPE_PREFIX) &&
    !record.scopeKey.startsWith("questions:v1:") &&
    !record.scopeKey.startsWith("comments:v1:") &&
    record.scopeKey.includes("\u0000agent:") &&
    isActiveDraft(record)
  );
}

function isFoldedChatDraft(record: StoredDurableComposerDraft): boolean {
  if (!record.scopeKey.startsWith(CHAT_SCOPE_PREFIX) || !record.scopeKey.includes("$")) {
    return false;
  }
  const key = record.scopeKey.slice(CHAT_SCOPE_PREFIX.length);
  const scope = !key.startsWith(CHAT_DRAFT_PREFIX) && parseStoredChatOutboxScope(key);
  return Boolean(scope && needsSeparateDraftKey(scope.sessionKey));
}

function consumedRecovery(record: StoredDurableComposerDraft) {
  return tombstone(record, Date.now(), isFoldedChatDraft(record) ? record.revision : undefined);
}

function isRecoverableChatDraft(
  record: StoredDurableComposerDraft,
  folded?: FoldedDraftSources,
): boolean {
  return (
    isLegacyChatDraft(record) ||
    (isFoldedChatDraft(record) &&
      (isActiveDraft(record) ||
        folded?.has(record.scopeKey.slice(CHAT_SCOPE_PREFIX.length)) === true) &&
      record.updatedAt > Date.now() - DRAFT_EXPIRY_MS)
  );
}

export type DurableComposerRecoveryEntry = {
  owner: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">;
  scopeKey: string;
  revision: number;
  writeId: string;
  updatedAt: number;
  text: string;
  goalMode?: ChatGoalDraftMode;
  replyTarget?: ChatReplyTarget;
  attachmentNames: string[];
};

export async function prepareDurableComposerRecovery(
  owner: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">,
  context?: { folded: FoldedDraftSources; isCurrent: () => boolean },
): Promise<
  | { status: "ready"; entries: DurableComposerRecoveryEntry[]; mirrored?: ReadonlySet<string> }
  | { status: "storage-failed" }
> {
  return withDraftStore(async (store) => {
    const sources: string[] = [];
    let activeCount = 0;
    // Legacy keys can sort before active destinations. Count the whole owner
    // before migrating anything so recovery cannot exceed the active draft limit.
    await visitStoredDrafts(
      store.index(OWNER_INDEX).openCursor(ownerKey(owner)),
      store.transaction,
      (record) => {
        if (isRecoverableChatDraft(record, context?.folded)) {
          sources.push(record.key);
        }
        if (isActiveDraft(record) && !isLegacyChatDraft(record)) {
          activeCount++;
        }
      },
    );
    const entries: DurableComposerRecoveryEntry[] = [];
    const mirrored = new Set<string>();
    let changed = false;
    for (const key of sources) {
      let record = parseStoredDraft(await requestResult(store.get(key)));
      if (!record) {
        throw new Error("Recovery draft disappeared during migration");
      }
      if (
        record.gatewayOwner !== owner.gatewayOwner ||
        record.recoveryScope !== owner.recoveryScope
      ) {
        throw new Error("Composer recovery owner mismatch");
      }
      const tab =
        context && isFoldedChatDraft(record)
          ? context.folded.get(record.scopeKey.slice(CHAT_SCOPE_PREFIX.length))
          : undefined;
      if (tab === "deferred") {
        continue;
      }
      if (!isActiveDraft(record)) {
        if (
          tab?.draftRevision &&
          record.revision > tab.draftRevision &&
          hasStoredComposerDraftInput(tab)
        ) {
          mirrored.add(record.scopeKey);
        }
        continue;
      }
      if (tab?.draftRevision && tab.draftRevision > record.revision) {
        if (!context?.isCurrent()) {
          store.transaction.abort();
          return { status: "storage-failed" };
        }
        changed = true;
        if (tab.draftAttachmentVersion !== (record.attachmentVersion ?? record.writeId)) {
          store.put(tombstone(record, Date.now(), tab.draftRevision));
          continue;
        }
        record = {
          ...record,
          revision: tab.draftRevision,
          writeId: `reconciled:${tab.draftRevision}`,
          attachmentVersion: tab.draftAttachmentVersion,
          text: tab.draft ?? "",
          mentions: tab.draftMentions,
          goalMode: tab.goalMode,
          previousInput: tab.previousInput,
          replyTarget: tab.replyTarget,
        };
        store.put(record);
        if (!isActiveDraft(record)) {
          continue;
        }
      }
      if (
        tab?.draftRevision &&
        hasStoredComposerDraftInput(tab) &&
        (record.revision > tab.draftRevision ||
          (record.revision === tab.draftRevision &&
            tab.draftAttachmentVersion === (record.attachmentVersion ?? record.writeId) &&
            record.text === (tab.draft ?? "")))
      ) {
        mirrored.add(record.scopeKey);
      }
      const originalScope = record.scopeKey.startsWith(CHAT_SCOPE_PREFIX)
        ? null
        : parseStoredChatOutboxScope(record.scopeKey);
      const identifiable =
        originalScope &&
        !needsSeparateDraftKey(originalScope.sessionKey) &&
        !["global", "main"].includes(originalScope.sessionKey);
      const scope = {
        ...owner,
        scopeKey: `${CHAT_SCOPE_PREFIX}${originalScope ? storedChatOutboxScopeKey(originalScope) : record.scopeKey}`,
      };
      const destination = identifiable
        ? await requestResult(store.get(recordKey(scope)))
        : undefined;
      const retired = parseStoredDraft(destination);
      if (
        identifiable &&
        retired &&
        !isActiveDraft(retired) &&
        retired.revision > record.revision
      ) {
        store.put(tombstone(record, Date.now()));
        changed = true;
      } else if (
        identifiable &&
        activeCount < MAX_ACTIVE_DRAFTS_PER_OWNER &&
        destination === undefined
      ) {
        store.put({
          ...record,
          key: recordKey(scope),
          scopeKey: scope.scopeKey,
          updatedAt: Date.now(),
        });
        activeCount++;
        store.put(tombstone(record, Date.now()));
        changed = true;
      } else {
        entries.push({
          owner: { gatewayOwner: record.gatewayOwner, recoveryScope: record.recoveryScope },
          scopeKey: record.scopeKey,
          revision: record.revision,
          writeId: record.writeId,
          updatedAt: record.updatedAt,
          text: record.text,
          ...(record.goalMode ? { goalMode: restoreGoalDraft(record) } : {}),
          ...(record.replyTarget ? { replyTarget: record.replyTarget } : {}),
          attachmentNames: record.attachments.map((a) => a.fileName ?? a.mimeType),
        });
      }
    }
    await transactionComplete(store.transaction);
    if (changed) {
      notifyDurableComposerDraftChanges();
    }
    return { status: "ready", entries, ...(mirrored.size ? { mirrored } : {}) };
  }, true);
}

export async function discardDurableComposerRecovery(
  owner: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">,
  source: DurableComposerRecoveryEntry,
  isCurrent: () => boolean,
): Promise<{ status: "discarded" | "conflict" | "storage-failed" }> {
  try {
    if (
      !isCurrent() ||
      source.owner.gatewayOwner !== owner.gatewayOwner ||
      source.owner.recoveryScope !== owner.recoveryScope
    ) {
      return { status: "conflict" };
    }
  } catch {
    return { status: "storage-failed" };
  }
  return withDraftStore(async (store) => {
    const scope = { ...owner, scopeKey: source.scopeKey };
    const original = parseStoredDraft(await requestResult(store.get(recordKey(scope))));
    if (
      !original ||
      !isRecoverableChatDraft(original) ||
      original.gatewayOwner !== owner.gatewayOwner ||
      original.recoveryScope !== owner.recoveryScope ||
      original.scopeKey !== source.scopeKey ||
      original.key !== recordKey(scope) ||
      original.ownerKey !== ownerKey(owner) ||
      original.revision !== source.revision ||
      original.writeId !== source.writeId ||
      !isCurrent()
    ) {
      store.transaction.abort();
      return { status: "conflict" };
    }
    store.put(consumedRecovery(original));
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return { status: "discarded" };
  }, true);
}

export async function restoreDurableComposerRecovery(
  destination: DurableComposerDraftScope,
  source: DurableComposerRecoveryEntry,
  expectedDestinationRevision: number,
  expectedDestinationWriteId: string | undefined,
  isCurrent: () => boolean,
  minimumRevision: number,
): Promise<DurableComposerDraftWriteResult> {
  return withDraftStore(async (store) => {
    const original = parseStoredDraft(
      await requestResult(store.get(recordKey({ ...destination, scopeKey: source.scopeKey }))),
    );
    const current = parseStoredDraft(await requestResult(store.get(recordKey(destination))));
    if (
      !isCurrent() ||
      !original ||
      !isRecoverableChatDraft(original) ||
      source.owner.gatewayOwner !== destination.gatewayOwner ||
      source.owner.recoveryScope !== destination.recoveryScope ||
      original.gatewayOwner !== destination.gatewayOwner ||
      original.recoveryScope !== destination.recoveryScope ||
      original.revision !== source.revision ||
      original.writeId !== source.writeId ||
      (current?.revision ?? 0) !== expectedDestinationRevision ||
      current?.writeId !== expectedDestinationWriteId ||
      (current && isActiveDraft(current))
    ) {
      store.transaction.abort();
      return { status: "conflict" };
    }
    const revision = nextFenceRevision(
      Math.max(minimumRevision, original.revision, current?.revision ?? 0),
    );
    store.put({
      ...original,
      key: recordKey(destination),
      scopeKey: destination.scopeKey,
      pendingDictationIds: current?.pendingDictationIds,
      revision,
      writeId: `recovered:${revision}`,
      updatedAt: Date.now(),
    });
    store.put(consumedRecovery(original));
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return { status: "persisted", revision };
  }, true);
}

export async function readDurableComposerDraft(
  scope: DurableComposerDraftScope,
): Promise<DurableComposerDraftReadResult> {
  return withDraftStore(async (store) => {
    const key = recordKey(scope);
    const value = await requestResult(store.get(key));
    const record = parseStoredDraft(value);
    const now = Date.now();
    if (record && recordKey(record) !== key) {
      store.transaction.abort();
      return { status: "storage-failed" };
    }
    const expired = record ? expiredRecord(record, now) : undefined;
    const current = expired === undefined ? record : expired;
    if (expired === null || (!record && value !== undefined)) {
      store.delete(key);
    } else if (expired) {
      store.put(expired);
    }
    await transactionComplete(store.transaction);
    if (expired !== undefined) {
      notifyDurableComposerDraftChanges();
    }
    return storedDraftResult(current);
  });
}

export async function updatePendingComposerDictation(
  scope: DurableComposerDraftScope,
  change: { add: string; isCurrent: () => boolean } | { remove: string },
) {
  return withDraftStore(async (store) => {
    const key = recordKey(scope);
    const record = parseStoredDraft(await requestResult(store.get(key)));
    const now = Date.now();
    const expired = record ? expiredRecord(record, now) : undefined;
    const current = expired === undefined ? record : expired;
    const pending = current?.pendingDictationIds ?? [];
    if ("add" in change && !change.isCurrent()) {
      store.transaction.abort();
      return { status: "conflict" };
    }
    const ids =
      "add" in change
        ? pending.includes(change.add)
          ? pending
          : [...pending, change.add]
        : pending.filter((id) => id !== change.remove);
    if ("add" in change || ids.length !== pending.length) {
      if (!ids.length && current?.revision === 0) {
        store.delete(key);
      } else {
        store.put({
          ...(current ?? {
            ...scope,
            key,
            ownerKey: ownerKey(scope),
            revision: 0,
            writeId: "pending-dictation",
            text: "",
            attachments: [],
            updatedAt: now,
          }),
          ...("add" in change ? { updatedAt: now } : {}),
          pendingDictationIds: ids.length ? ids : undefined,
        } satisfies StoredDurableComposerDraft);
      }
    }
    await transactionComplete(store.transaction);
    return { status: "persisted" };
  }, true);
}

export async function writeDurableComposerDraft(
  scope: DurableComposerDraftScope,
  draft: Omit<DurableComposerDraft, "attachments" | "goalAttachments"> & {
    attachments: StoredAttachment[];
    goalAttachments?: StoredAttachment[];
  },
  options: {
    expectedRevision: number;
    expectedWriteId?: string;
    expectedWriteIds?: readonly string[];
    writeId: string;
    consumeDictation?: { recordingId: string; isCurrent: () => boolean };
  },
): Promise<DurableComposerDraftWriteResult> {
  const payloads = new Set(
    [...draft.attachments, ...(draft.goalAttachments ?? [])].map(({ blob }) => blob),
  );
  const payloadBytes = [...payloads].reduce((total, blob) => total + attachmentSize({ blob }), 0);
  if (payloadBytes > MAX_DURABLE_DRAFT_ATTACHMENT_BYTES && draft.goalAttachments) {
    return writeDurableComposerDraft(scope, { ...draft, goalAttachments: undefined }, options);
  }
  if (payloadBytes > MAX_DURABLE_DRAFT_ATTACHMENT_BYTES) {
    const fallbackResult = await writeDurableComposerDraft(
      scope,
      { ...draft, attachments: [] },
      options,
    );
    return fallbackResult.status === "persisted"
      ? {
          status: "payload-too-large",
          revision: fallbackResult.revision,
          writeId: fallbackResult.writeId,
        }
      : fallbackResult;
  }
  return withDraftStore(async (store) => {
    const key = recordKey(scope);
    const current = parseStoredDraft(await requestResult(store.get(key)));
    const consumption = options.consumeDictation;
    const pending = current?.pendingDictationIds ?? [];
    if (consumption && !pending.includes(consumption.recordingId)) {
      store.transaction.abort();
      return { status: "dictation-missing" };
    }
    if (current?.revision === draft.revision) {
      store.transaction.abort();
      return current.writeId === options.writeId
        ? { status: "persisted", revision: current.revision, writeId: current.writeId }
        : { status: "conflict" };
    }
    const expectedCurrent = current
      ? (current.revision === options.expectedRevision &&
          (options.expectedWriteId === undefined || current.writeId === options.expectedWriteId)) ||
        options.expectedWriteIds?.includes(current.writeId) === true
      : options.expectedRevision === 0 && options.expectedWriteId === undefined;
    if (
      !expectedCurrent ||
      (current?.revision ?? 0) > draft.revision ||
      (consumption && !consumption.isCurrent())
    ) {
      store.transaction.abort();
      return { status: "conflict" };
    }
    const now = Date.now();
    const remaining = consumption
      ? pending.filter((id) => id !== consumption.recordingId)
      : pending;
    const record: StoredDurableComposerDraft = {
      key,
      ownerKey: ownerKey(scope),
      gatewayOwner: scope.gatewayOwner,
      recoveryScope: scope.recoveryScope,
      scopeKey: scope.scopeKey,
      revision: draft.revision,
      ...(draft.attachmentVersion !== undefined
        ? { attachmentVersion: draft.attachmentVersion }
        : {}),
      text: draft.text,
      ...(draft.mentions?.length ? { mentions: draft.mentions } : {}),
      ...storeGoalDraft(draft.goalMode),
      ...(draft.replyTarget ? { replyTarget: draft.replyTarget } : {}),
      ...(draft.modelSelection ? { modelSelection: draft.modelSelection } : {}),
      ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {}),
      attachments: draft.attachments,
      goalAttachments: draft.goalAttachments,
      ...(remaining.length ? { pendingDictationIds: remaining } : {}),
      ...(draft.questionDrafts?.length ? { questionDrafts: draft.questionDrafts } : {}),
      ...(draft.selectionAnnotations?.length
        ? { selectionAnnotations: draft.selectionAnnotations }
        : {}),
      updatedAt: now,
      writeId: options.writeId,
    };
    store.put(record);
    await pruneOwnerRecords(store, record.ownerKey, now);
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return { status: "persisted", revision: draft.revision, writeId: options.writeId };
  });
}

export async function retireDurableComposerDraft(
  scope: DurableComposerDraftScope,
  minimumRevision = 0,
  retireBeforeRevision?: number,
): Promise<DurableComposerDraftWriteResult> {
  return withDraftStore(async (store) => {
    const now = Date.now();
    const result = await retireDurableDraftInStore(
      store,
      scope,
      minimumRevision,
      retireBeforeRevision,
      now,
    );
    if (result.status === "conflict") {
      store.transaction.abort();
      return result;
    }
    await pruneOwnerRecords(store, ownerKey(scope), now);
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return result;
  });
}

async function retireDurableDraftInStore(
  store: IDBObjectStore,
  scope: DurableComposerDraftScope,
  minimumRevision: number,
  retireBeforeRevision: number | undefined,
  now: number,
): Promise<DurableComposerDraftWriteResult> {
  if (scope.scopeKey.startsWith(CHAT_SCOPE_PREFIX)) {
    await retireDurableDraftInStore(
      store,
      { ...scope, scopeKey: storedQuestionDraftScopeKey(scope.scopeKey) },
      minimumRevision,
      retireBeforeRevision,
      now,
    );
    await retireDurableDraftInStore(
      store,
      { ...scope, scopeKey: `comments:v1:${scope.scopeKey}` },
      minimumRevision,
      retireBeforeRevision,
      now,
    );
  }
  const key = recordKey(scope);
  const current = parseStoredDraft(await requestResult(store.get(key)));
  if (retireBeforeRevision !== undefined && (current?.revision ?? 0) >= retireBeforeRevision) {
    return { status: "conflict" };
  }
  const revision = nextFenceRevision(Math.max(minimumRevision, current?.revision ?? 0));
  const writeId = `retired:${revision}`;
  store.put({
    key,
    ownerKey: ownerKey(scope),
    gatewayOwner: scope.gatewayOwner,
    recoveryScope: scope.recoveryScope,
    scopeKey: scope.scopeKey,
    revision,
    text: "",
    attachments: [],
    questionDrafts: undefined,
    updatedAt: now,
    writeId,
  } satisfies StoredDurableComposerDraft);
  return { status: "persisted", revision, writeId };
}

export async function retireDurableComposerDrafts(
  owner: Pick<DurableComposerDraftScope, "gatewayOwner" | "recoveryScope">,
  retirements: readonly {
    scopeKey: string;
    minimumRevision: number;
    retireBeforeRevision: number;
  }[],
): Promise<"completed" | "storage-failed"> {
  const result = await withDraftStore(async (store) => {
    const now = Date.now();
    for (const retirement of retirements) {
      await retireDurableDraftInStore(
        store,
        { ...owner, scopeKey: retirement.scopeKey },
        retirement.minimumRevision,
        retirement.retireBeforeRevision,
        now,
      );
    }
    await pruneOwnerRecords(store, ownerKey(owner), now);
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return { status: "completed" };
  });
  return result.status;
}
