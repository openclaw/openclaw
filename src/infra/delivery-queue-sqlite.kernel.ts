import { safeParseJsonRecord } from "@openclaw/normalization-core";
import {
  createCronExecutionId,
  DIRECT_CRON_DELIVERY_COMPLETION_RETENTION,
} from "../cron/run-id.js";
import type { CronRunDeliveryReceipt } from "../cron/store/run-receipt.types.js";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import { chunkItems } from "../utils/chunk-items.js";
import {
  type FailedDeliveryQueueHealth,
  failedDeliveryQueueHealthAdmission,
} from "./delivery-queue-cache.js";
import {
  bindDeliveryQueueEntry,
  deliveryQueueEntriesQuery,
  inflateDeliveryQueueRows,
  inflateDeliveryQueueRow,
  loadDeliveryQueueEntryInDatabase,
  pruneDeliveryQueueTombstoneAges,
  pruneDeliveryQueueTombstones,
  terminalizeBoundDeliveryQueueEntry,
  type DeliveryQueueDatabase,
  type UpsertDeliveryQueueEntryParams,
  upsertBoundDeliveryQueueEntryInDatabase,
} from "./delivery-queue-sqlite-bound.js";
import {
  DELIVERY_QUEUE_FAILED_RECEIPT_STATE,
  hasLiveDeliveryQueueClaim,
  inferDeliveryQueueFailureRetention,
  parseDeliveryQueueCompletionRetention,
  projectDeliveryQueueTerminalEntry,
  resolveDeliveryQueueAttemptCount,
  type DeliveryQueueEntryState,
  type DeliveryQueueFailureRetention,
} from "./delivery-queue-sqlite.types.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import { OUTBOUND_EXECUTABLE_QUEUE_NAMES } from "./outbound/delivery-queue-namespaces.js";
import type { EngineConnection } from "./sql-connection.js";
import { publishSqliteDatabaseAdmission } from "./sqlite-database-admission.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";

export type DeliveryQueueStoredStatus = DeliveryQueueDatabase["delivery_queue_entries"]["status"];

export type TerminalizePendingDeliveryQueueEntryResult =
  | { status: "terminalized"; retained: boolean }
  | { status: "not_pending" };

export function deliveryQueueEntryNotFoundError(
  queueName: string,
  id: string,
): Error & { code: string } {
  return Object.assign(new Error(`No pending ${queueName} delivery queue entry ${id}`), {
    code: "ENOENT",
  });
}

export function upsertDeliveryQueueEntryInDatabase(
  params: Omit<UpsertDeliveryQueueEntryParams, "stateDir">,
  database: OpenClawStateDatabase,
): boolean {
  return upsertBoundDeliveryQueueEntryInDatabase(bindDeliveryQueueEntry(params), database);
}

type DeliveryQueueOwner = { status: DeliveryQueueStoredStatus; settlementPending?: true };

export function getDeliveryQueueEntryOwnersInDatabase(
  database: OpenClawStateDatabase,
  queueNames: readonly string[],
  id: string,
): Map<string, DeliveryQueueOwner> {
  return getDeliveryQueueEntriesOwnersInDatabase(database, queueNames, [id]).get(id) ?? new Map();
}

export function getDeliveryQueueEntriesOwnersInDatabase(
  database: OpenClawStateDatabase,
  queueNames: readonly string[],
  ids: readonly string[],
): Map<string, Map<string, DeliveryQueueOwner>> {
  if (queueNames.length === 0 || ids.length === 0) {
    return new Map();
  }
  return runSqliteImmediateTransactionSync(
    database.db,
    () => selectDeliveryQueueEntryOwners(database, queueNames, ids),
    { databaseLabel: "openclaw-state", operationLabel: "read delivery queue status" },
  );
}

export function inspectDeliveryQueueReceiptInDatabase(
  database: OpenClawStateDatabase,
  input: { queueName: string; id: string; includePending: boolean },
) {
  return runSqliteImmediateTransactionSync(
    database.db,
    () => {
      const status = selectDeliveryQueueEntryOwners(database, [input.queueName], [input.id])
        .get(input.id)
        ?.get(input.queueName)?.status;
      const cronRunReceipt =
        status === "completed"
          ? loadDeliveryQueueEntryInDatabase(database, input.queueName, input.id, "all")
              ?.cronRunReceipt
          : undefined;
      return {
        status,
        ...(cronRunReceipt !== undefined ? { cronRunReceipt } : {}),
        pendingEntry:
          input.includePending && status === "pending"
            ? loadDeliveryQueueEntryInDatabase(database, input.queueName, input.id, "pending")
            : null,
      };
    },
    { databaseLabel: "openclaw-state", operationLabel: "read delivery queue receipt" },
  );
}

export function readCompletedCronDeliveryInDatabase(
  db: EngineConnection,
  owner: Pick<CronRunDeliveryReceipt, "receiptId" | "storeKey" | "jobId" | "startedAtMs">,
): CronRunDeliveryReceipt | undefined {
  const prefix = `${DIRECT_CRON_DELIVERY_COMPLETION_RETENTION.idPrefix}${createCronExecutionId(owner.jobId, owner.startedAtMs)}`;
  const rows = executeSqliteQuerySync(
    db,
    deliveryQueueEntriesQuery({ db }, OUTBOUND_EXECUTABLE_QUEUE_NAMES, "all")
      .where("id", ">=", `${prefix}:`)
      .where("id", "<", `${prefix};`)
      .where("status", "=", "completed")
      .where((eb) =>
        eb.or([
          eb("retention_max_age_ms", "is", null),
          eb("enqueued_at", ">=", eb(eb.val(Date.now()), "-", eb.ref("retention_max_age_ms"))),
        ]),
      ),
  ).rows;
  for (const row of rows) {
    const receipt = inflateDeliveryQueueRow(row)?.cronRunReceipt;
    if (
      receipt?.receiptId === owner.receiptId &&
      receipt.storeKey === owner.storeKey &&
      receipt.jobId === owner.jobId &&
      receipt.startedAtMs === owner.startedAtMs
    ) {
      return receipt;
    }
  }
  return undefined;
}

function selectDeliveryQueueEntryOwners(
  database: OpenClawStateDatabase,
  queueNames: readonly string[],
  ids: readonly string[],
): Map<string, Map<string, DeliveryQueueOwner>> {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(database.db);
  const uniqueIds = [...new Set(ids)];
  const readExact = () => {
    const query = queueDb
      .selectFrom("delivery_queue_entries")
      .select(["id", "queue_name", "status", "recovery_state"])
      .select((eb) =>
        eb
          .case("recovery_state")
          .when("completed_bounded")
          .then(eb.ref("entry_json"))
          .else(null)
          .end()
          .as("entry_json"),
      )
      .where("queue_name", "in", queueNames);
    const readChunk = (chunk: string[]) => {
      const id = chunk.length === 1 ? chunk[0] : undefined;
      return executeSqliteQuerySync(
        database.db,
        id === undefined ? query.where("id", "in", chunk) : query.where("id", "=", id),
      ).rows;
    };
    return chunkItems(uniqueIds, 500).flatMap(readChunk);
  };
  let rows = readExact();
  let pruned = false;
  const prunedPrefixes = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.entry_json === null) {
      continue;
    }
    const entry = safeParseJsonRecord(row.entry_json);
    const retention = parseDeliveryQueueCompletionRetention(entry?.completionRetention, row.id);
    if (typeof retention === "object") {
      const prefixes = prunedPrefixes.get(row.queue_name) ?? new Set<string>();
      if (prefixes.has(retention.idPrefix)) {
        continue;
      }
      prefixes.add(retention.idPrefix);
      prunedPrefixes.set(row.queue_name, prefixes);
      const changed = pruneDeliveryQueueTombstones(database.db, Date.now(), {
        queueName: row.queue_name,
        idPrefix: retention.idPrefix,
      });
      pruned = changed || pruned;
    }
  }
  if (pruned) {
    rows = readExact();
  }
  const owners = new Map<string, Map<string, DeliveryQueueOwner>>();
  for (const row of rows) {
    if (row.status) {
      const namespaces = owners.get(row.id) ?? new Map<string, DeliveryQueueOwner>();
      namespaces.set(row.queue_name, {
        status: row.status,
        ...(row.status === "failed" && row.recovery_state === "settlement_pending"
          ? { settlementPending: true as const }
          : {}),
      });
      owners.set(row.id, namespaces);
    }
  }
  return owners;
}

export function loadDeliveryQueueEntriesInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
): DeliveryQueueEntryState[] {
  const rows = executeSqliteQuerySync(
    database.db,
    deliveryQueueEntriesQuery(database, [queueName], "pending")
      .orderBy("enqueued_at", "asc")
      .orderBy("id", "asc"),
  ).rows;
  return inflateDeliveryQueueRows(rows);
}

export function deleteDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
  id: string,
): void {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(database.db);
  executeSqliteQuerySync(
    database.db,
    queueDb
      .deleteFrom("delivery_queue_entries")
      .where("queue_name", "=", queueName)
      .where("id", "=", id)
      .where("status", "=", "pending"),
  );
}

export function completeDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
  id: string,
): void {
  const now = Date.now();
  const current = loadDeliveryQueueEntryInDatabase(database, queueName, id, "pending");
  completeLoadedDeliveryQueueEntryInDatabase(database, queueName, id, current, now);
}

function pruneBoundedDeliveryQueueTombstones(
  database: OpenClawStateDatabase,
  queueName: string,
  retention: DeliveryQueueFailureRetention | undefined,
): void {
  if (typeof retention === "object") {
    runSqliteImmediateTransactionSync(
      database.db,
      () =>
        pruneDeliveryQueueTombstones(database.db, Date.now(), {
          queueName,
          idPrefix: retention.idPrefix,
        }),
      { databaseLabel: "openclaw-state", operationLabel: "read delivery queue status" },
    );
  }
}

export function completeLoadedDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
  id: string,
  current: DeliveryQueueEntryState | null,
  now = Date.now(),
  cronRunReceipt?: CronRunDeliveryReceipt,
): void {
  const requestedRetention = current?.completionRetention;
  const retention = parseDeliveryQueueCompletionRetention(requestedRetention, id);
  if (requestedRetention && !retention) {
    throw new Error(`Invalid bounded delivery completion retention: ${queueName}/${id}`);
  }
  const tombstone = {
    ...projectDeliveryQueueTerminalEntry({ id, retryCount: 0 }, now, "completed", retention),
    ...(cronRunReceipt ? { cronRunReceipt } : {}),
  };
  const completed = upsertDeliveryQueueEntryInDatabase(
    {
      queueName,
      entry: tombstone,
      metadata: {},
      status: "completed",
      completeExisting: true,
    },
    database,
  );
  if (!completed) {
    if (
      getDeliveryQueueEntryOwnersInDatabase(database, [queueName], id).get(queueName)?.status ===
      "completed"
    ) {
      return;
    }
    throw deliveryQueueEntryNotFoundError(queueName, id);
  }
  pruneBoundedDeliveryQueueTombstones(database, queueName, retention);
}

export function updateDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
  id: string,
  update: (entry: DeliveryQueueEntryState) => DeliveryQueueEntryState,
): void {
  const current = loadDeliveryQueueEntryInDatabase(database, queueName, id, "pending");
  if (!current) {
    throw deliveryQueueEntryNotFoundError(queueName, id);
  }
  upsertDeliveryQueueEntryInDatabase({ queueName, entry: update(current) }, database);
}

export type ReserveDeliveryQueueAttemptResult =
  | { status: "reserved"; attemptCount: number }
  | { status: "exhausted"; attemptCount: number };

export function reserveDeliveryQueueEntryAttemptInDatabase(
  database: OpenClawStateDatabase,
  params: {
    queueName: string;
    id: string;
    maxAttempts: number;
    expectedPlatformSendAttemptId?: string;
  },
): ReserveDeliveryQueueAttemptResult {
  if (!Number.isInteger(params.maxAttempts) || params.maxAttempts <= 0) {
    throw new Error(`Invalid delivery attempt budget: ${params.maxAttempts}`);
  }
  const current = loadDeliveryQueueEntryInDatabase(
    database,
    params.queueName,
    params.id,
    "pending",
  );
  if (!current) {
    throw deliveryQueueEntryNotFoundError(params.queueName, params.id);
  }
  if (
    params.expectedPlatformSendAttemptId &&
    !hasLiveDeliveryQueueClaim(current, params.expectedPlatformSendAttemptId, Date.now())
  ) {
    throw new Error(`Delivery platform claim was lost: ${params.id}`);
  }
  const attemptCount = resolveDeliveryQueueAttemptCount(current);
  if (attemptCount >= params.maxAttempts) {
    return { status: "exhausted", attemptCount };
  }
  const reservedAttemptCount = attemptCount + 1;
  const updated = upsertDeliveryQueueEntryInDatabase(
    {
      queueName: params.queueName,
      entry: { ...current, attemptCount: reservedAttemptCount },
      updatePendingOnly: true,
    },
    database,
  );
  if (!updated) {
    throw deliveryQueueEntryNotFoundError(params.queueName, params.id);
  }
  return { status: "reserved", attemptCount: reservedAttemptCount };
}

export function countFailedDeliveryQueueEntriesInDatabase(
  database: OpenClawStateDatabase,
): FailedDeliveryQueueHealth {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(database.db);
  const rows = executeSqliteQuerySync(
    database.db,
    queueDb
      .selectFrom("delivery_queue_entries")
      .select((eb) => {
        const receipt = eb("recovery_state", "in", ["completed_permanent", "completed_bounded"]);
        return [
          "queue_name as queueName",
          eb.fn.countAll<number>().as("count"),
          eb.fn.min<number>("failed_at").as("oldestFailedAt"),
          eb.fn.countAll<number>().filterWhere(receipt).as("retainedCount"),
          eb.fn
            .min<number>(eb.case().when(receipt).then(null).else(eb.ref("failed_at")).end())
            .as("oldestUnresolvedAt"),
        ];
      })
      .where("status", "=", "failed")
      // A failed receipt records an expected refusal, not a delivery that failed: it ages out
      // with ordinary receipts and stays readable by id, but never raises the dead-letter warning.
      .where((eb) =>
        eb.or([
          eb("recovery_state", "is", null),
          eb("recovery_state", "!=", DELIVERY_QUEUE_FAILED_RECEIPT_STATE),
        ]),
      )
      .groupBy("queue_name")
      .orderBy("queue_name", "asc"),
  ).rows;
  const health = rows.map(
    ({ queueName, count, oldestFailedAt, retainedCount, oldestUnresolvedAt }) => {
      const queue: FailedDeliveryQueueHealth[number] = { queueName, count };
      if (oldestFailedAt != null) {
        queue.oldestFailedAt = oldestFailedAt;
      }
      if (retainedCount > 0) {
        queue.retainedCount = retainedCount;
        if (oldestUnresolvedAt != null) {
          queue.oldestUnresolvedAt = oldestUnresolvedAt;
        }
      }
      return queue;
    },
  );
  publishSqliteDatabaseAdmission(database.db, failedDeliveryQueueHealthAdmission, health);
  return health;
}

export function countPendingDeliveryQueueEntriesInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  queueNames: readonly string[],
): number {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(database.db);
  const [row] = executeSqliteQuerySync(
    database.db,
    queueDb
      .selectFrom("delivery_queue_entries")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .where("queue_name", "in", queueNames)
      .where("status", "=", "pending"),
  ).rows;
  return row?.count ?? 0;
}

export function pruneExpiredDeliveryQueueTombstonesInDatabase(
  database: OpenClawStateDatabase,
): void {
  pruneDeliveryQueueTombstoneAges(database.db, Date.now());
}

export type TerminalizePendingDeliveryQueueEntryParams = {
  queueName: string;
  id: string;
  entry: DeliveryQueueEntryState;
  expectedStatus?: "pending" | "failed";
  /** Opt-in: keep an ordinary failed receipt where the entry's own facts would delete the row. */
  keepFailedReceipt?: true;
};

export function prepareDeliveryQueueTerminalEntry(
  params: TerminalizePendingDeliveryQueueEntryParams,
) {
  if (params.entry.id !== params.id) {
    throw new Error(`Delivery queue entry id mismatch: ${params.entry.id} != ${params.id}`);
  }
  const now = Date.now();
  const expectedJson = JSON.stringify(params.entry);
  // The receipt lives only in the projection: the entry stays the persisted original the CAS matches.
  const retention =
    inferDeliveryQueueFailureRetention(params.entry, params.id, params.queueName) ??
    (params.keepFailedReceipt ? "receipt" : undefined);
  const failedEntry = retention
    ? projectDeliveryQueueTerminalEntry(params.entry, now, "failed", retention)
    : undefined;
  return {
    queueName: params.queueName,
    id: params.id,
    expectedStatus: params.expectedStatus,
    now,
    expectedJson,
    retention,
    failedEntry,
  };
}

export function terminalizePendingDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  prepared: ReturnType<typeof prepareDeliveryQueueTerminalEntry> & { lastError?: string },
): TerminalizePendingDeliveryQueueEntryResult {
  const { queueName, id, expectedJson, failedEntry, now, expectedStatus, retention, lastError } =
    prepared;
  if (
    !terminalizeBoundDeliveryQueueEntry(
      database.db,
      queueName,
      id,
      expectedJson,
      failedEntry,
      now,
      expectedStatus,
      lastError,
    )
  ) {
    return { status: "not_pending" };
  }
  pruneBoundedDeliveryQueueTombstones(database, queueName, retention);
  return { status: "terminalized", retained: retention !== undefined };
}

/** Dead-letter an undecodable row, matching its exact persisted text instead of a re-encoding. */
export function terminalizeInvalidDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  params: TerminalizePendingDeliveryQueueEntryParams & {
    expectedEntryJson: string;
    lastError: string;
  },
): TerminalizePendingDeliveryQueueEntryResult {
  return terminalizePendingDeliveryQueueEntryInDatabase(database, {
    ...prepareDeliveryQueueTerminalEntry(params),
    expectedJson: params.expectedEntryJson,
    lastError: params.lastError,
  });
}
