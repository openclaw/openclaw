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
    const key = JSON.stringify([
      owner.gatewayOwner,
      owner.recoveryScope,
      owner.queueId,
      generateUUID(),
    ]);
    store.add({ key, owner, bytes, attachments: stored } satisfies StoredPayload);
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
