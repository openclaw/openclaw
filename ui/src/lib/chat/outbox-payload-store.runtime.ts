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
  OUTBOX_OWNER_INDEX,
  OUTBOX_PAYLOAD_STORE,
  OUTBOX_TOTALS_KEY,
  OUTBOX_USAGE_STORE,
  requestResult,
  transactionComplete,
} from "./control-ui-database.runtime.ts";
import { normalizeStoredQueueItem } from "./outbox-store-codec.ts";
import { storedChatOutboxScopeKey, type StoredChatOutboxScope } from "./outbox-store-scope.ts";
import { recordingTarget, saveRecording } from "./recording-target.ts";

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

async function recordingMustStayLocal(store: IDBObjectStore, prefix: string, item: ChatQueueItem) {
  const range =
    typeof IDBKeyRange === "undefined" ? undefined : IDBKeyRange.bound(prefix, prefix + "\uffff");
  const keys = await requestResult(store.getAllKeys(range));
  const target = recordingTarget(item.attachments);
  for (const key of keys) {
    if (typeof key !== "string" || !key.startsWith(prefix)) {
      continue;
    }
    const value: unknown = await requestResult(store.get(key));
    if (
      isRecord(value) &&
      isRecord(value.recording) &&
      value.recording.sendRunId === item.sendRunId
    ) {
      const earlier = normalizeStoredQueueItem(value.recording);
      const previous = recordingTarget(earlier?.attachments);
      if (
        earlier?.savedRecording === "local" ||
        !previous ||
        previous.sessionId !== target?.sessionId ||
        previous.leaf !== target.leaf
      ) {
        return true;
      }
    }
  }
  return false;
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
    const submission =
      item?.sessionKey && item.sendRunId && recordingTarget(item.attachments)
        ? {
            prefix: recordingPrefix(owner, { sessionKey: item.sessionKey, agentId: item.agentId }),
            item,
          }
        : undefined;
    return await updatePayloadUsage<PayloadResult<PayloadReference> & { localOnly?: boolean }>(
      async (payloads, usage, storedTotals) => {
        const totals =
          storedTotals === OUTBOX_BACKFILL_PENDING
            ? await backfillPayloadTotals(payloads, usage)
            : storedTotals;
        const nextBytes = totals.bytes + BigInt(bytes);
        if (totals.count >= MAX_RETAINED_PAYLOADS || nextBytes > MAX_RETAINED_BYTES) {
          return { status: "failed", reason: "capacity" };
        }
        const localOnly =
          submission &&
          (await recordingMustStayLocal(payloads, submission.prefix, submission.item));
        const recording = submission?.item;
        const key = submission
          ? submission.prefix + generateUUID()
          : JSON.stringify([
              owner.gatewayOwner,
              owner.recoveryScope,
              owner.queueId,
              generateUUID(),
            ]);
        const payload: StoredPayload = { key, owner, bytes, attachments: stored };
        if (recording) {
          payload.recording = {
            ...(localOnly ? saveRecording(recording, "local") : recording),
            attachments: recording.attachments?.map(
              ({ dataUrl: _data, previewUrl: _preview, ...meta }) => meta,
            ),
          };
        }
        payloads.add(payload);
        usage.add({ bytes, tabId: owner.tabId, recoveryScope: owner.recoveryScope }, [key]);
        usage.put({ count: totals.count + 1, bytes: nextBytes }, OUTBOX_TOTALS_KEY);
        return {
          status: "ready",
          ...(localOnly ? { localOnly } : {}),
          value: { key, recoveryScope: owner.recoveryScope, tabId: owner.tabId },
        };
      },
      { durability: "strict" },
    );
  } catch (error) {
    return outboxPayloadStorageFailure(error);
  }
}

function checkPayloadCharge(charge: unknown) {
  if (
    !isRecord(charge) ||
    typeof charge.bytes !== "number" ||
    !Number.isSafeInteger(charge.bytes) ||
    charge.bytes < 0
  ) {
    throw new Error("Invalid outbox payload charge");
  }
  return { bytes: charge.bytes, tabId: charge.tabId, recoveryScope: charge.recoveryScope };
}

async function readPayloadCharge(usage: IDBObjectStore, key: string) {
  return checkPayloadCharge(await requestResult(usage.get([key])));
}

function releaseCharge(usage: IDBObjectStore, totals: PayloadTotals, key: string, bytes: number) {
  totals.count -= 1;
  totals.bytes -= BigInt(bytes);
  if (totals.count < 0 || totals.bytes < 0n || (!totals.count && totals.bytes !== 0n)) {
    throw new Error("Invalid outbox payload totals");
  }
  usage.delete([key]);
  usage.put(totals, OUTBOX_TOTALS_KEY);
}

export type PayloadMove = { from: PayloadReference; to: PayloadReference };

export async function moveOutboxPayloads(moves: readonly PayloadMove[]): Promise<void> {
  if (!moves.length) {
    return;
  }
  await updatePayloadUsage(
    async (payloads, usage, totals) => {
      for (const { from, to } of moves) {
        const row: unknown = await requestResult(payloads.get(from.key));
        if (!isRecord(row) || !isRecord(row.owner) || row.owner.tabId !== from.tabId) {
          continue;
        }
        if (
          row.owner.recoveryScope !== from.recoveryScope ||
          from.recoveryScope !== to.recoveryScope
        ) {
          throw new Error("Outbox payload scope changed");
        }
        if (totals !== OUTBOX_BACKFILL_PENDING) {
          const charge = await readPayloadCharge(usage, from.key);
          if (charge.tabId !== from.tabId || charge.recoveryScope !== from.recoveryScope) {
            throw new Error("Outbox payload charge owner changed");
          }
          usage.delete([from.key]);
          usage.add({ ...charge, tabId: to.tabId }, [to.key]);
        }
        payloads.delete(from.key);
        payloads.add({ ...row, key: to.key, owner: { ...row.owner, tabId: to.tabId } });
      }
    },
    { durability: "strict" },
  );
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
        const owners = payloads.index(OUTBOX_OWNER_INDEX);
        for (const { key, recoveryScope } of owned) {
          if ((await requestResult(owners.getKey([tabId, recoveryScope, key]))) === key) {
            payloads.delete(key);
          }
        }
        return;
      }
      for (const { key, recoveryScope } of owned) {
        const payloadKey = payloads.getKey(key);
        const chargeRow = usage.get([key]);
        const [present, rawCharge]: [IDBValidKey | undefined, unknown] = await Promise.all([
          requestResult(payloadKey),
          requestResult(chargeRow),
        ]);
        if (present === undefined && rawCharge === undefined) {
          continue;
        }
        if (present === undefined) {
          throw new Error("Missing outbox payload");
        }
        const charge = checkPayloadCharge(rawCharge);
        if (charge.tabId !== tabId || charge.recoveryScope !== recoveryScope) {
          continue;
        }
        releaseCharge(usage, totals, key, charge.bytes);
        payloads.delete(key);
      }
    });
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
  const result = new Map<string, ChatQueueItem>();
  return updatePayloadUsage(async (store, usage, totals) => {
    const retire = async (key: string) => {
      if (totals !== OUTBOX_BACKFILL_PENDING) {
        const charge = await readPayloadCharge(usage, key);
        releaseCharge(usage, totals, key, charge.bytes);
      }
      store.delete(key);
    };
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
        await retire(key);
        continue;
      }
      const previous = result.get(item.sendRunId);
      if (previous?.attachmentPayload) {
        if (item.savedRecording !== "local" || previous.savedRecording === "local") {
          await retire(key);
          continue;
        }
        await retire(previous.attachmentPayload.key);
      }
      if (totals !== OUTBOX_BACKFILL_PENDING && value.owner.tabId !== tabId) {
        const charge = await readPayloadCharge(usage, key);
        usage.put({ ...charge, tabId }, [key]);
      }
      store.put({ ...value, owner: { ...value.owner, tabId } });
      result.set(item.sendRunId, item);
    }
    return [...result.values()];
  });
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
