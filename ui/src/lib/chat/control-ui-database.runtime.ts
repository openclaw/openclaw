import { listen } from "../reactive/listener.ts";

const DATABASE_NAME = "openclaw-control-ui";
const DATABASE_VERSION = 2;
const BASE_STORES = ["outboxPayloads", "composerDrafts"];
const OPENING_STORES = ["openingOutbox", "openingBindings"];
const STORE_NAME = "composerDrafts";
const OWNER_INDEX = "ownerKey";
const once = { once: true };

// Callers may observe the same handle independently; listeners stay additive.
export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    listen(request, "success", () => resolve(request.result), once);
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

function createDatabaseOpener(name: string, version: number, stores: string[]) {
  let databasePromise: Promise<IDBDatabase> | null = null;
  return function openDatabase(): Promise<IDBDatabase> {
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
      const fail = (error: unknown) => {
        release();
        reject(error);
      };
      const open = (requestedVersion?: number) => {
        const request =
          requestedVersion === undefined
            ? indexedDB.open(name)
            : indexedDB.open(name, requestedVersion);
        let blocked = false;
        listen(
          request,
          "upgradeneeded",
          () => {
            const database = request.result;
            for (const name of stores) {
              const store = database.objectStoreNames.contains(name)
                ? request.transaction?.objectStore(name)
                : database.createObjectStore(name, { keyPath: "key" });
              if (name === STORE_NAME && store && !store.indexNames.contains(OWNER_INDEX)) {
                store.createIndex(OWNER_INDEX, OWNER_INDEX, { unique: false });
              }
            }
          },
          once,
        );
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
            if (
              !stores.every((store) => database.objectStoreNames.contains(store)) ||
              (stores.includes(STORE_NAME) &&
                !database
                  .transaction(STORE_NAME)
                  .objectStore(STORE_NAME)
                  .indexNames.contains(OWNER_INDEX))
            ) {
              database.close();
              fail(new Error("IndexedDB schema is missing required stores or indexes"));
              return;
            }
            // Browser-forced closure does not emit versionchange.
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
            if (
              !blocked &&
              requestedVersion !== undefined &&
              request.error?.name === "VersionError"
            ) {
              try {
                open();
              } catch (error) {
                fail(error);
              }
              return;
            }
            fail(request.error ?? new Error("IndexedDB open failed"));
          },
          once,
        );
        listen(
          request,
          "blocked",
          () => {
            // Keep the rejected promise until this open finishes, so another
            // request cannot queue behind it and wait without a blocked event.
            blocked = true;
            reject(new Error("IndexedDB upgrade was blocked"));
          },
          once,
        );
      };
      try {
        open(version);
      } catch (error) {
        queueMicrotask(() => fail(error));
      }
    });
    databasePromise = opening;
    return opening;
  };
}

export const openControlUiDatabase = createDatabaseOpener(
  DATABASE_NAME,
  DATABASE_VERSION,
  BASE_STORES,
);
const openSeparateOpeningDatabase = createDatabaseOpener(
  "openclaw-control-ui-opening",
  1,
  OPENING_STORES,
);

export async function openOpeningOutboxDatabase(): Promise<IDBDatabase> {
  // Preserve outboxes written by the old v4 build without upgrading stock's v2.
  const legacy = await openControlUiDatabase().catch(() => undefined);
  if (legacy && OPENING_STORES.every((store) => legacy.objectStoreNames.contains(store))) {
    return legacy;
  }
  return openSeparateOpeningDatabase();
}
