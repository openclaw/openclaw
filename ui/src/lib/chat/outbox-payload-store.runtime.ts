import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getSafeSessionStorage } from "../../local-storage.ts";
import { listen } from "../reactive/listener.ts";
import { generateUUID } from "../uuid.ts";
import {
  attachmentSize,
  usesTemporaryWebKitStorage,
  type StoredAttachment,
} from "./attachment-storage.ts";
import type { ChatQueueItem } from "./chat-types.ts";
import {
  openControlUiDatabase,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { normalizeStoredQueueItem } from "./outbox-store-codec.ts";
import { storedChatOutboxScopeKey, type StoredChatOutboxScope } from "./outbox-store-scope.ts";
import { recordingTarget, saveRecording } from "./recording-target.ts";

export const OUTBOX_PAYLOAD_STORE = "outboxPayloads";
const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const MAX_RETAINED_BYTES = 250 * 1024 * 1024;
const MAX_RETAINED_PAYLOADS = 1000;
export type OutboxPayloadFailure = "capacity" | "unavailable" | "missing";
export type PayloadReference = NonNullable<ChatQueueItem["attachmentPayload"]>;
export type PayloadOwner = {
  tabId: string;
  gatewayOwner: string;
  recoveryScope: string;
  queueId: string;
};
export type PayloadResult<T> =
  | { status: "ready"; value: T }
  | { status: "failed"; reason: OutboxPayloadFailure };
type StoredPayload = {
  key: string;
  owner: PayloadOwner;
  bytes: number;
  attachments: StoredAttachment[];
  recording?: ChatQueueItem;
};

export function outboxPayloadStorageFailure(error: unknown): {
  status: "failed";
  reason: OutboxPayloadFailure;
} {
  return {
    status: "failed",
    reason:
      error instanceof DOMException && error.name === "QuotaExceededError"
        ? "capacity"
        : "unavailable",
  };
}

function readRetainedPayloadUsage(
  store: IDBObjectStore,
  submission?: { prefix: string; item: ChatQueueItem },
): Promise<{ count: number; bytes: number; localOnly: boolean }> {
  return new Promise((resolve, reject) => {
    const request = store.openCursor();
    let count = 0;
    let bytes = 0;
    let localOnly = false;
    // Quota accounting must not retain an array containing every queued attachment.
    listen(request, "success", () => {
      try {
        const cursor = request.result;
        if (!cursor) {
          resolve({ count, bytes, localOnly });
          return;
        }
        const value: unknown = cursor.value;
        if (
          submission &&
          !localOnly &&
          typeof cursor.key === "string" &&
          cursor.key.startsWith(submission.prefix) &&
          isRecord(value) &&
          isRecord(value.recording) &&
          value.recording.sendRunId === submission.item.sendRunId
        ) {
          const earlier = normalizeStoredQueueItem(value.recording);
          const previous = recordingTarget(earlier?.attachments);
          const target = recordingTarget(submission.item.attachments);
          localOnly =
            earlier?.savedRecording === "local" ||
            !previous ||
            previous.sessionId !== target?.sessionId ||
            previous.leaf !== target.leaf;
        }
        count += 1;
        bytes +=
          isRecord(value) &&
          typeof value.bytes === "number" &&
          Number.isSafeInteger(value.bytes) &&
          value.bytes >= 0
            ? value.bytes
            : MAX_RETAINED_BYTES;
        cursor.continue();
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    listen(request, "error", () => reject(request.error ?? new Error("IndexedDB request failed")), {
      once: true,
    });
  });
}

export async function writeOutboxPayload(
  owner: PayloadOwner,
  attachments: StoredAttachment[],
  item?: ChatQueueItem,
): Promise<PayloadResult<PayloadReference> & { localOnly?: boolean }> {
  const bytes = attachments.reduce((total, attachment) => total + attachmentSize(attachment), 0);
  if (bytes > MAX_PAYLOAD_BYTES) {
    return { status: "failed", reason: "capacity" };
  }
  try {
    const stored =
      usesTemporaryWebKitStorage() && attachments.some(({ blob }) => blob instanceof Blob)
        ? await Promise.all(
            attachments.map(async ({ blob, ...metadata }) => ({
              ...metadata,
              blob: blob instanceof Blob ? await blob.arrayBuffer() : blob,
            })),
          )
        : attachments;
    const database = await openControlUiDatabase();
    const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite", {
      durability: "strict",
    });
    const completed = transactionComplete(transaction);
    const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
    const submission =
      item?.sessionKey && item.sendRunId && recordingTarget(item.attachments)
        ? {
            prefix: recordingPrefix(owner, { sessionKey: item.sessionKey, agentId: item.agentId }),
            item,
          }
        : undefined;
    const {
      count,
      bytes: retainedBytes,
      localOnly,
    } = await readRetainedPayloadUsage(store, submission).catch(async (error: unknown) => {
      await completed;
      throw error;
    });
    if (count >= MAX_RETAINED_PAYLOADS || retainedBytes + bytes > MAX_RETAINED_BYTES) {
      await completed;
      return { status: "failed", reason: "capacity" };
    }
    const recording = submission?.item;
    const key = submission
      ? submission.prefix + generateUUID()
      : JSON.stringify([owner.gatewayOwner, owner.recoveryScope, owner.queueId, generateUUID()]);
    const payload: StoredPayload = { key, owner, bytes, attachments: stored };
    if (recording) {
      payload.recording = {
        ...(localOnly ? saveRecording(recording, "local") : recording),
        attachments: recording.attachments?.map(
          ({ dataUrl: _data, previewUrl: _preview, ...meta }) => meta,
        ),
      };
    }
    store.add(payload);
    await completed;
    return {
      status: "ready",
      ...(localOnly ? { localOnly } : {}),
      value: {
        key,
        recoveryScope: owner.recoveryScope,
        tabId: owner.tabId,
      },
    };
  } catch (error) {
    return outboxPayloadStorageFailure(error);
  }
}

export async function removeOutboxPayloads(references: readonly PayloadReference[]): Promise<void> {
  try {
    const tabId = await outboxPayloadTab();
    const owned = references.filter((reference) => reference.tabId === tabId);
    if (!owned.length) {
      return;
    }
    const database = await openControlUiDatabase();
    const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite");
    const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
    await Promise.all([
      transactionComplete(transaction),
      ...owned.map(async ({ key }) => {
        const row: unknown = await requestResult(store.get(key));
        if (isRecord(row) && isRecord(row.owner) && row.owner.tabId === tabId) {
          store.delete(key);
        }
      }),
    ]);
  } catch {}
}

export async function transferOutboxPayloads(
  keys: readonly string[],
  from: string,
  to: string,
): Promise<void> {
  if (!keys.length) {
    return;
  }
  const database = await openControlUiDatabase();
  const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite", {
    durability: "strict",
  });
  const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
  await Promise.all([
    transactionComplete(transaction),
    ...keys.map(async (key) => {
      const row: unknown = await requestResult(store.get(key));
      if (isRecord(row) && isRecord(row.owner) && row.owner.tabId === from) {
        store.put({ ...row, owner: { ...row.owner, tabId: to } });
      }
    }),
  ]);
}

function recordingPrefix(
  owner: Pick<PayloadOwner, "gatewayOwner" | "recoveryScope">,
  scope: StoredChatOutboxScope,
) {
  return (
    JSON.stringify([
      "recording",
      owner.gatewayOwner,
      owner.recoveryScope,
      storedChatOutboxScopeKey(scope),
    ]) + ":"
  );
}

export async function recoverClosedRecordings(
  owner: Pick<PayloadOwner, "gatewayOwner" | "recoveryScope">,
  scope: StoredChatOutboxScope,
  current: () => boolean,
  known: (id: string) => boolean,
  accepted: (runId: string) => boolean,
): Promise<ChatQueueItem[]> {
  if (typeof indexedDB === "undefined" || typeof IDBKeyRange === "undefined" || !current()) {
    return [];
  }
  const database = await openControlUiDatabase();
  const prefix = recordingPrefix(owner, scope);
  const keys = await requestResult(
    database
      .transaction(OUTBOX_PAYLOAD_STORE)
      .objectStore(OUTBOX_PAYLOAD_STORE)
      .getAllKeys(IDBKeyRange.bound(prefix, prefix + "\uffff")),
  );
  if (!keys.length || !current()) {
    return [];
  }
  const tabId = await outboxPayloadTab();
  const locks = await globalThis.navigator?.locks?.query?.();
  const active = new Set(locks?.held?.map((lock) => lock.name));
  const result = new Map<string, ChatQueueItem>();
  const transaction = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite");
  const store = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
  const completed = transactionComplete(transaction);
  for (const key of keys) {
    const value: unknown = await requestResult(store.get(key));
    if (!current()) {
      break;
    }
    if (
      typeof key !== "string" ||
      !isRecord(value) ||
      !isRecord(value.owner) ||
      !isRecord(value.recording) ||
      value.key !== key ||
      value.owner.gatewayOwner !== owner.gatewayOwner ||
      value.owner.recoveryScope !== owner.recoveryScope ||
      typeof value.owner.tabId !== "string" ||
      (value.owner.tabId !== tabId && active.has(outboxTabLockName(value.owner.tabId)))
    ) {
      continue;
    }
    const attachmentPayload = { key, tabId, recoveryScope: owner.recoveryScope };
    const item = normalizeStoredQueueItem({ ...value.recording, attachmentPayload }, scope);
    const target = recordingTarget(item?.attachments);
    if (
      !item ||
      !target ||
      item.id !== value.owner.queueId ||
      item.sessionKey !== scope.sessionKey ||
      item.agentId !== scope.agentId ||
      !item.sendRunId ||
      known(item.id)
    ) {
      continue;
    }
    if (accepted(item.sendRunId)) {
      store.delete(key);
      continue;
    }
    const previous = result.get(item.sendRunId);
    if (previous?.attachmentPayload) {
      if (item.savedRecording !== "local" || previous.savedRecording === "local") {
        store.delete(key);
        continue;
      }
      store.delete(previous.attachmentPayload.key);
    }
    store.put({ ...value, owner: { ...value.owner, tabId } });
    result.set(item.sendRunId, item);
  }
  await completed;
  return [...result.values()];
}

export async function persistRecordingOutcome(item: ChatQueueItem, next: string | null) {
  const ref = item.attachmentPayload;
  if (!ref) {
    return true;
  }
  const tabId = await outboxPayloadTab();
  const database = await openControlUiDatabase();
  const tx = database.transaction(OUTBOX_PAYLOAD_STORE, "readwrite");
  const store = tx.objectStore(OUTBOX_PAYLOAD_STORE);
  const value: unknown = await requestResult(store.get(ref.key));
  if (
    !isRecord(value) ||
    !isRecord(value.owner) ||
    !isRecord(value.recording) ||
    tabId !== ref.tabId ||
    value.owner.tabId !== tabId ||
    value.owner.queueId !== item.id ||
    value.owner.recoveryScope !== ref.recoveryScope ||
    value.recording.sendRunId !== item.sendRunId
  ) {
    return false;
  }
  const recording = next
    ? { ...value.recording, sendRunId: next }
    : { ...value.recording, sendState: "failed", savedRecording: "local" };
  store.put({ ...value, recording });
  await transactionComplete(tx);
  return true;
}

const TAB_STORAGE_KEY = "openclaw.control.outboxTab.v1";
export const outboxTabLockName = (tabId: string) => `openclaw-outbox:${tabId}`;
let tabPromise: Promise<string> | null = null;
export function outboxPayloadTab(): Promise<string> {
  return (tabPromise ??= (async () => {
    const storage = getSafeSessionStorage();
    if (!storage) {
      throw new Error("Outbox ownership unavailable");
    }
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      const id = generateUUID();
      storage.setItem(TAB_STORAGE_KEY, id);
      return id;
    }
    const claim = (id: string) =>
      new Promise<boolean>((resolve, reject) => {
        void locks
          .request(outboxTabLockName(id), { ifAvailable: true }, (lock) => {
            resolve(Boolean(lock));
            return lock ? new Promise<void>(() => {}) : undefined;
          })
          .catch(reject);
      });
    const previous = storage.getItem(TAB_STORAGE_KEY);
    const id = previous && (await claim(previous)) ? previous : generateUUID();
    if (id !== previous && !(await claim(id))) {
      throw new Error("Outbox ownership unavailable");
    }
    storage.setItem(TAB_STORAGE_KEY, id);
    return id;
  })().catch((error: unknown) => {
    tabPromise = null;
    throw error;
  }));
}
