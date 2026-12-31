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
import { recordingTarget } from "./recording-target.ts";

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
): Promise<{ count: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    const request = store.openCursor();
    let count = 0;
    let bytes = 0;
    // Quota accounting must not retain an array containing every queued attachment.
    listen(request, "success", () => {
      try {
        const cursor = request.result;
        if (!cursor) {
          resolve({ count, bytes });
          return;
        }
        const value: unknown = cursor.value;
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
): Promise<PayloadResult<PayloadReference>> {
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
    const { count, bytes: retainedBytes } = await readRetainedPayloadUsage(store).catch(
      async (error: unknown) => {
        await completed;
        throw error;
      },
    );
    if (count >= MAX_RETAINED_PAYLOADS || retainedBytes + bytes > MAX_RETAINED_BYTES) {
      await completed;
      return { status: "failed", reason: "capacity" };
    }
    const recording = item?.sessionKey && recordingTarget(item.attachments) ? item : undefined;
    const key = recording?.sessionKey
      ? recordingPrefix(owner, { sessionKey: recording.sessionKey, agentId: recording.agentId }) +
        generateUUID()
      : JSON.stringify([owner.gatewayOwner, owner.recoveryScope, owner.queueId, generateUUID()]);
    const payload: StoredPayload = { key, owner, bytes, attachments: stored };
    if (recording) {
      payload.recording = {
        ...recording,
        attachments: recording.attachments?.map(
          ({ dataUrl: _data, previewUrl: _preview, ...meta }) => meta,
        ),
      };
    }
    store.add(payload);
    await completed;
    return {
      status: "ready",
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
    for (const reference of owned) {
      store.delete(reference.key);
    }
    await transactionComplete(transaction);
  } catch {}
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
  const result: ChatQueueItem[] = [];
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
      (value.owner.tabId !== tabId && active.has(`openclaw-outbox:${value.owner.tabId}`))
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
    store.put({ ...value, owner: { ...value.owner, tabId } });
    result.push(item);
  }
  await completed;
  return result;
}

export async function renewCancelledRecording(item: ChatQueueItem, next: string) {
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
  store.put({ ...value, recording: { ...value.recording, sendRunId: next } });
  await transactionComplete(tx);
  return true;
}

const TAB_STORAGE_KEY = "openclaw.control.outboxTab.v1";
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
          .request(`openclaw-outbox:${id}`, { ifAvailable: true }, (lock) => {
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
