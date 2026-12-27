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
  OUTBOX_BACKFILL_PENDING,
  OUTBOX_PAYLOAD_STORE,
  OUTBOX_TOTALS_KEY,
  OUTBOX_USAGE_STORE,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";

export { OUTBOX_PAYLOAD_STORE };
const MAX_PAYLOAD_BYTES = 25 * 1024 * 1024;
const MAX_RETAINED_PAYLOADS = 1000;
const MAX_RETAINED_BYTES = 250 * 1024 * 1024;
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

type PayloadTotals = { count: number; bytes: bigint };

type StoredPayloadTotals = PayloadTotals | typeof OUTBOX_BACKFILL_PENDING;

async function readPayloadTotals(usage: IDBObjectStore): Promise<StoredPayloadTotals> {
  const stored: unknown = await requestResult(usage.get(OUTBOX_TOTALS_KEY));
  if (stored === OUTBOX_BACKFILL_PENDING) {
    return stored;
  }
  if (
    !isRecord(stored) ||
    typeof stored.count !== "number" ||
    !Number.isSafeInteger(stored.count) ||
    stored.count < 0 ||
    typeof stored.bytes !== "bigint" ||
    stored.bytes < 0n ||
    (stored.count === 0 && stored.bytes !== 0n)
  ) {
    throw new Error("Invalid outbox payload totals");
  }
  return { count: stored.count, bytes: stored.bytes };
}

async function backfillPayloadTotals(
  payloads: IDBObjectStore,
  usage: IDBObjectStore,
): Promise<PayloadTotals> {
  const totals = { count: 0, bytes: 0n };
  const request = payloads.openCursor();
  await new Promise<void>((resolve, reject) => {
    const transaction = usage.transaction;
    listen(
      transaction,
      "abort",
      () => reject(transaction.error ?? new Error("Outbox scan aborted")),
      { once: true },
    );
    listen(request, "error", () => reject(request.error ?? new Error("Outbox scan failed")), {
      once: true,
    });
    listen(request, "success", () => {
      try {
        const cursor = request.result;
        if (!cursor) {
          resolve();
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
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
  usage.put(totals, OUTBOX_TOTALS_KEY);
  return totals;
}

async function updatePayloadUsage<T>(
  change: (
    payloads: IDBObjectStore,
    usage: IDBObjectStore,
    totals: StoredPayloadTotals,
  ) => T | Promise<T>,
  options?: IDBTransactionOptions,
): Promise<T> {
  const database = await openControlUiDatabase();
  const transaction = database.transaction(
    [OUTBOX_PAYLOAD_STORE, OUTBOX_USAGE_STORE],
    "readwrite",
    options,
  );
  const completed = transactionComplete(transaction);
  try {
    const payloads = transaction.objectStore(OUTBOX_PAYLOAD_STORE);
    const usage = transaction.objectStore(OUTBOX_USAGE_STORE);
    const [result] = await Promise.all([
      readPayloadTotals(usage).then((totals) => change(payloads, usage, totals)),
      completed,
    ]);
    return result;
  } catch (error) {
    try {
      transaction.abort();
    } catch {}
    await completed.catch(() => {});
    throw error;
  }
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
    return await updatePayloadUsage<PayloadResult<PayloadReference>>(
      async (payloads, usage, storedTotals) => {
        const totals =
          storedTotals === OUTBOX_BACKFILL_PENDING
            ? await backfillPayloadTotals(payloads, usage)
            : storedTotals;
        const nextBytes = totals.bytes + BigInt(bytes);
        if (totals.count >= MAX_RETAINED_PAYLOADS || nextBytes > MAX_RETAINED_BYTES) {
          return { status: "failed", reason: "capacity" };
        }
        const key = JSON.stringify([
          owner.gatewayOwner,
          owner.recoveryScope,
          owner.queueId,
          generateUUID(),
        ]);
        payloads.add({ key, owner, bytes, attachments: stored } satisfies StoredPayload);
        usage.add({ bytes, tabId: owner.tabId, recoveryScope: owner.recoveryScope }, [key]);
        usage.put({ count: totals.count + 1, bytes: nextBytes }, OUTBOX_TOTALS_KEY);
        return {
          status: "ready",
          value: { key, recoveryScope: owner.recoveryScope, tabId: owner.tabId },
        };
      },
      { durability: "strict" },
    );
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
    await updatePayloadUsage(async (payloads, usage, totals) => {
      if (totals === OUTBOX_BACKFILL_PENDING) {
        // No charges exist yet. The first writer will account for the surviving rows.
        for (const { key, recoveryScope } of owned) {
          const row: unknown = await requestResult(payloads.get(key));
          if (
            isRecord(row) &&
            isRecord(row.owner) &&
            row.owner.tabId === tabId &&
            typeof row.owner.recoveryScope === "string" &&
            row.owner.recoveryScope === recoveryScope
          ) {
            payloads.delete(key);
          }
        }
        return;
      }
      for (const { key, recoveryScope } of owned) {
        const payloadKey = payloads.getKey(key);
        const chargeRow = usage.get([key]);
        const [present, charge]: [IDBValidKey | undefined, unknown] = await Promise.all([
          requestResult(payloadKey),
          requestResult(chargeRow),
        ]);
        if (present === undefined && charge === undefined) {
          continue;
        }
        if (
          present === undefined ||
          !isRecord(charge) ||
          typeof charge.bytes !== "number" ||
          !Number.isSafeInteger(charge.bytes) ||
          charge.bytes < 0
        ) {
          throw new Error("Invalid outbox payload charge");
        }
        if (charge.tabId !== tabId || charge.recoveryScope !== recoveryScope) {
          continue;
        }
        totals.count -= 1;
        totals.bytes -= BigInt(charge.bytes);
        if (totals.count < 0 || totals.bytes < 0n || (!totals.count && totals.bytes !== 0n)) {
          throw new Error("Invalid outbox payload totals");
        }
        payloads.delete(key);
        usage.delete([key]);
      }
      usage.put(totals, OUTBOX_TOTALS_KEY);
    });
  } catch {}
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
