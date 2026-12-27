import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { listen } from "../reactive/listener.ts";
import type { DurableComposerDraftScope } from "./chat-types.ts";

const DATABASE_NAME = "openclaw-control-ui";
const DATABASE_VERSION = 3;
export const OUTBOX_PAYLOAD_STORE = "outboxPayloads";
export const OUTBOX_USAGE_STORE = "outboxPayloadUsage";
export const OUTBOX_TOTALS_KEY = "totals";
export const MAX_RETAINED_BYTES = 250 * 1024 * 1024;
const STORE_NAME = "composerDrafts";
const OWNER_INDEX = "ownerKey";
let databasePromise: Promise<IDBDatabase> | null = null;
const once = { once: true };

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    listen(
      request,
      "success",
      () => {
        try {
          resolve(request.result);
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
          request.transaction?.abort();
        }
      },
      once,
    );
    listen(
      request,
      "error",
      () => reject(request.error ?? new Error("IndexedDB request failed")),
      once,
    );
  });
}

export function transactionComplete(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    listen(transaction, "complete", () => resolve(), once);
    const failed = (event: Event) =>
      reject(
        transaction.error ??
          new Error(`IndexedDB transaction ${event.type === "abort" ? "aborted" : "failed"}`),
      );
    listen(transaction, "abort", failed, once);
    listen(transaction, "error", failed, once);
  });
}

function initializeOutboxUsage(database: IDBDatabase, payloads?: IDBObjectStore) {
  const usage = database.createObjectStore(OUTBOX_USAGE_STORE);
  const totals = { count: 0, bytes: 0n };
  if (!payloads) {
    usage.add(totals, OUTBOX_TOTALS_KEY);
    return;
  }
  const request = payloads.openCursor();
  listen(request, "success", () => {
    try {
      const cursor = request.result;
      if (!cursor) {
        usage.add(totals, OUTBOX_TOTALS_KEY);
        return;
      }
      const row: unknown = cursor.value;
      const charge =
        isRecord(row) &&
        typeof row.bytes === "number" &&
        Number.isSafeInteger(row.bytes) &&
        row.bytes >= 0
          ? row.bytes
          : MAX_RETAINED_BYTES;
      const owner = isRecord(row) && isRecord(row.owner) ? row.owner : undefined;
      usage.add(
        {
          bytes: charge,
          tabId: typeof owner?.tabId === "string" ? owner.tabId : null,
          recoveryScope: typeof owner?.recoveryScope === "string" ? owner.recoveryScope : null,
        },
        [cursor.primaryKey],
      );
      totals.count += 1;
      totals.bytes += BigInt(charge);
      cursor.continue();
    } catch {
      try {
        usage.transaction.abort();
      } catch {}
    }
  });
}

export function openControlUiDatabase(): Promise<IDBDatabase> {
  if (databasePromise) {
    return databasePromise;
  }
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB is unavailable"));
  }
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const release = () => {
      if (databasePromise === opening) {
        databasePromise = null;
      }
    };
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    listen(
      request,
      "upgradeneeded",
      (event) => {
        const database = request.result;
        const hadPayloads = database.objectStoreNames.contains(OUTBOX_PAYLOAD_STORE);
        const payloads = hadPayloads
          ? request.transaction!.objectStore(OUTBOX_PAYLOAD_STORE)
          : database.createObjectStore(OUTBOX_PAYLOAD_STORE, { keyPath: "key" });
        if ("oldVersion" in event && typeof event.oldVersion === "number" && event.oldVersion < 3) {
          initializeOutboxUsage(database, hadPayloads ? payloads : undefined);
        }
        const store = database.objectStoreNames.contains(STORE_NAME)
          ? request.transaction?.objectStore(STORE_NAME)
          : database.createObjectStore(STORE_NAME, { keyPath: "key" });
        if (store && !store.indexNames.contains(OWNER_INDEX)) {
          store.createIndex(OWNER_INDEX, OWNER_INDEX, { unique: false });
        }
      },
      once,
    );
    let blocked = false;
    listen(
      request,
      "success",
      () => {
        const database = request.result;
        if (blocked) {
          database.close();
          release();
          return;
        }
        listen(database, "close", release, once);
        listen(database, "versionchange", () => {
          database.close();
          release();
        });
        resolve(database);
      },
      once,
    );
    listen(
      request,
      "error",
      () => {
        release();
        reject(request.error ?? new Error("IndexedDB open failed"));
      },
      once,
    );
    listen(
      request,
      "blocked",
      () => {
        blocked = true;
        reject(new Error("IndexedDB upgrade was blocked"));
      },
      once,
    );
  });
  databasePromise = opening;
  return opening;
}

export function draftRecordKey(scope: DurableComposerDraftScope): string {
  return JSON.stringify([scope.gatewayOwner, scope.recoveryScope, scope.scopeKey]);
}

export async function readStoredComposerRecord(key: string): Promise<unknown> {
  const database = await openControlUiDatabase();
  return requestResult(database.transaction(STORE_NAME).objectStore(STORE_NAME).get(key));
}

export async function hasStoredComposerDrafts(): Promise<boolean> {
  try {
    const database = await openControlUiDatabase();
    const store = database.transaction(STORE_NAME).objectStore(STORE_NAME);
    return (await requestResult(store.openKeyCursor())) !== null;
  } catch {
    return true;
  }
}
