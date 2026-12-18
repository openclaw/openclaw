import { listen } from "../reactive/listener.ts";
import { attachmentBlob, attachmentSize, type StoredAttachment } from "./attachment-storage.ts";
import type {
  ChatGoalDraftMode,
  ChatReplyTarget,
  DurableChatDraftPresence,
  DurableComposerDraft,
  DurableComposerDraftScope,
} from "./chat-types.ts";
import { notifyDurableComposerDraftChanges } from "./composer-draft-changes.ts";
import { parseStoredDraft, type StoredDurableComposerDraft } from "./composer-draft-store-codec.ts";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { restoreGoalDraft, storeGoalDraft } from "./goal-draft.ts";
import { parseStoredChatOutboxScope, storedChatOutboxScopeKey } from "./outbox-store.ts";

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
const DRAFT_EXPIRY_MS = 7 * 24 * 60 * 60 * 1_000;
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

function recordKey(scope: DurableComposerDraftScope): string {
  return JSON.stringify([scope.gatewayOwner, scope.recoveryScope, scope.scopeKey]);
}

function nextFenceRevision(baseline: number): number {
  const revision = Math.max(Date.now(), baseline + 1, lastFenceRevision + 1);
  lastFenceRevision = revision;
  return revision;
}

function isActiveDraft(record: StoredDurableComposerDraft): boolean {
  return Boolean(
    record.text ||
    record.goalMode ||
    record.replyTarget ||
    record.modelSelection ||
    record.permissionMode ||
    record.attachments.length > 0 ||
    record.questionDrafts?.length ||
    record.selectionAnnotations?.length,
  );
}

function tombstone(record: StoredDurableComposerDraft, now: number): StoredDurableComposerDraft {
  const revision = nextFenceRevision(record.revision);
  return {
    ...record,
    revision,
    text: "",
    mentions: undefined,
    goalMode: undefined,
    previousInput: undefined,
    goalPreviousAttachments: undefined,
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
            !record.scopeKey.startsWith(CHAT_SCOPE_PREFIX)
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
): Promise<
  { status: "ready"; entries: DurableComposerRecoveryEntry[] } | { status: "storage-failed" }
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
        if (isLegacyChatDraft(record)) {
          sources.push(record.key);
        } else if (isActiveDraft(record)) {
          activeCount++;
        }
      },
    );
    const entries: DurableComposerRecoveryEntry[] = [];
    let changed = false;
    for (const key of sources) {
      const record = parseStoredDraft(await requestResult(store.get(key)));
      if (!record) {
        throw new Error("Recovery draft disappeared during migration");
      }
      if (
        record.gatewayOwner !== owner.gatewayOwner ||
        record.recoveryScope !== owner.recoveryScope
      ) {
        throw new Error("Composer recovery owner mismatch");
      }
      const originalScope = parseStoredChatOutboxScope(record.scopeKey);
      const identifiable = originalScope && !["global", "main"].includes(originalScope.sessionKey);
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
          attachmentNames: [
            ...record.attachments,
            ...(record.goalPreviousAttachments?.filter((entry) => typeof entry !== "number") ?? []),
          ].map((a) => a.fileName ?? a.mimeType),
        });
      }
    }
    await transactionComplete(store.transaction);
    if (changed) {
      notifyDurableComposerDraftChanges();
    }
    return { status: "ready", entries };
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
      !isLegacyChatDraft(original) ||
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
    store.put(tombstone(original, Date.now()));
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
      !isLegacyChatDraft(original) ||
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
    store.put(tombstone(original, Date.now()));
    await transactionComplete(store.transaction);
    notifyDurableComposerDraftChanges();
    return { status: "persisted", revision };
  }, true);
}

export async function readDurableComposerDraft(
  scope: DurableComposerDraftScope,
): Promise<DurableComposerDraftReadResult> {
  return withDraftStore(async (store) => {
    const value = await requestResult(store.get(recordKey(scope)));
    const record = parseStoredDraft(value);
    const now = Date.now();
    if (
      record &&
      (record.gatewayOwner !== scope.gatewayOwner ||
        record.recoveryScope !== scope.recoveryScope ||
        record.scopeKey !== scope.scopeKey)
    ) {
      store.transaction.abort();
      return { status: "storage-failed" };
    }
    const expired = record ? expiredRecord(record, now) : undefined;
    const current = expired === undefined ? record : expired;
    if (expired === null || (!record && value !== undefined)) {
      store.delete(record?.key ?? recordKey(scope));
    } else if (expired) {
      store.put(expired);
    }
    await transactionComplete(store.transaction);
    if (expired !== undefined) {
      notifyDurableComposerDraftChanges();
    }
    if (!current || !isActiveDraft(current)) {
      return {
        status: "not-found",
        ...(current ? { revision: current.revision, writeId: current.writeId } : {}),
        ...(current?.pendingDictationIds?.length
          ? { pendingDictationIds: current.pendingDictationIds }
          : {}),
      };
    }
    const attachment = ({ blob, ...metadata }: StoredAttachment, slot: string) => ({
      ...metadata,
      draftId:
        metadata.draftId ??
        `legacy:${JSON.stringify([
          current.key,
          current.attachmentVersion ?? current.writeId,
          slot,
        ])}`,
      blob: attachmentBlob(blob, metadata.mimeType),
    });
    return {
      status: "found",
      ...(current.pendingDictationIds?.length
        ? { pendingDictationIds: current.pendingDictationIds }
        : {}),
      draft: {
        revision: current.revision,
        ...(current.attachmentVersion !== undefined
          ? { attachmentVersion: current.attachmentVersion }
          : {}),
        writeId: current.writeId,
        text: current.text,
        ...(current.mentions?.length ? { mentions: current.mentions } : {}),
        ...(current.goalMode ? { goalMode: restoreGoalDraft(current) } : {}),
        ...(current.replyTarget ? { replyTarget: current.replyTarget } : {}),
        ...(current.modelSelection ? { modelSelection: current.modelSelection } : {}),
        ...(current.permissionMode ? { permissionMode: current.permissionMode } : {}),
        attachments: current.attachments.map((entry, index) =>
          attachment(entry, `active:${index}`),
        ),
        ...(current.goalPreviousAttachments
          ? {
              goalPreviousAttachments: current.goalPreviousAttachments.map((entry, index) =>
                typeof entry === "number" ? entry : attachment(entry, `original:${index}`),
              ),
            }
          : {}),
        ...(current.questionDrafts?.length ? { questionDrafts: current.questionDrafts } : {}),
        ...(current.selectionAnnotations?.length
          ? { selectionAnnotations: current.selectionAnnotations }
          : {}),
      },
    };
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
  draft: DurableComposerDraft<StoredAttachment>,
  options: {
    expectedRevision: number;
    expectedWriteId?: string;
    expectedWriteIds?: readonly string[];
    writeId: string;
    consumeDictation?: { recordingId: string; isCurrent: () => boolean };
  },
): Promise<DurableComposerDraftWriteResult> {
  const activeBytes = draft.attachments.reduce(
    (total, attachment) => total + attachmentSize(attachment),
    0,
  );
  const payloadBytes =
    activeBytes +
    (draft.goalPreviousAttachments?.reduce<number>(
      (total, entry) => total + (typeof entry === "number" ? 0 : attachmentSize(entry)),
      0,
    ) ?? 0);
  if (payloadBytes > MAX_DURABLE_DRAFT_ATTACHMENT_BYTES) {
    const activeFits = activeBytes <= MAX_DURABLE_DRAFT_ATTACHMENT_BYTES;
    const originalBytes = draft.goalPreviousAttachments?.reduce<number>((total, entry) => {
      const original = typeof entry === "number" ? draft.attachments[entry] : entry;
      return total + (original ? attachmentSize(original) : 0);
    }, 0);
    let attachments = activeFits ? draft.attachments : [];
    let goalPreviousAttachments: typeof draft.goalPreviousAttachments;
    if (
      originalBytes !== undefined &&
      originalBytes <= MAX_DURABLE_DRAFT_ATTACHMENT_BYTES &&
      draft.goalPreviousAttachments
    ) {
      let remaining = MAX_DURABLE_DRAFT_ATTACHMENT_BYTES - originalBytes;
      const shared = new Set(
        draft.goalPreviousAttachments.filter((entry) => typeof entry === "number"),
      );
      const indices = new Map<number, number>();
      attachments = draft.attachments.filter((attachment, index) => {
        if (!shared.has(index)) {
          const bytes = attachmentSize(attachment);
          if (bytes > remaining) {
            return false;
          }
          remaining -= bytes;
        }
        indices.set(index, indices.size);
        return true;
      });
      goalPreviousAttachments = draft.goalPreviousAttachments.map((entry) =>
        typeof entry === "number" ? indices.get(entry)! : entry,
      );
    }
    const fallbackResult = await writeDurableComposerDraft(
      scope,
      { ...draft, attachments, goalPreviousAttachments },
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
      ...(draft.goalMode?.action === "edit" && draft.goalPreviousAttachments
        ? { goalPreviousAttachments: draft.goalPreviousAttachments }
        : {}),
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
      { ...scope, scopeKey: `questions:v1:${scope.scopeKey}` },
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
