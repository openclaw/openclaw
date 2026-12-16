import type { ExpressionBuilder, NotNull, RawBuilder, Selectable } from "kysely";
import type { OpenClawStateDatabase } from "../state/openclaw-state-db-contract.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";
import {
  emptyOutboundDeliveryQueueAdmission,
  failedDeliveryQueueHealthAdmission,
  isDeliveryQueueTombstonePruneDue,
  nextDeliveryQueueTombstoneExpiryAdmission,
} from "./delivery-queue-cache.js";
import { deriveDeliveryQueueRetentionColumns } from "./delivery-queue-retention-columns.js";
import type { DeliveryQueueSqliteRow } from "./delivery-queue-sqlite-codec.js";
import {
  DELIVERY_QUEUE_FAILED_RECEIPT_STATE,
  type DeliveryQueueEntryState,
} from "./delivery-queue-sqlite.types.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
// Database-bound delivery queue serialization and mutations used by shared transactions.
import type { EngineConnection } from "./sql-connection.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
} from "./sqlite-database-admission.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "./sqlite-number.js";
import { runSqliteSingleStatementSync } from "./sqlite-transaction.js";

type QueueStatus = "pending" | "failed" | "completed";
export type DeliveryQueueReadMode = "pending" | "unfinished" | "all";
type DeliveryQueueTable = OpenClawStateKyselyDatabase["delivery_queue_entries"];
// Ordinary receipts carry no producer policy: a completed tombstone, or a failed receipt its caller
// opted into. Both fence their exact id against a second write for 30 days. One window for both, so
// an id that settled as failed is fenced exactly as long as one that settled as delivered: a
// duplicate inside it is a duplicate either way, and neither outcome reopens the id sooner.
const ORDINARY_RECEIPT_RETENTION_MS = 30 * 24 * 60 * 60_000;
function isOrdinaryReceipt(eb: ExpressionBuilder<DeliveryQueueDatabase, "delivery_queue_entries">) {
  return eb.or([
    eb.and([
      eb("status", "=", "completed"),
      eb.or([
        eb("recovery_state", "is", null),
        eb("recovery_state", "not in", ["completed_permanent", "completed_bounded"]),
      ]),
    ]),
    eb.and([
      eb("status", "=", "failed"),
      eb("recovery_state", "=", DELIVERY_QUEUE_FAILED_RECEIPT_STATE),
    ]),
  ]);
}
function boundedDeliveryReceipts(db: EngineConnection) {
  return getNodeSqliteKysely<DeliveryQueueDatabase>(db)
    .selectFrom("delivery_queue_entries")
    .select([
      "queue_name",
      "id",
      "enqueued_at",
      "retention_id_prefix as id_prefix",
      "retention_max_age_ms as max_age_ms",
      "retention_max_entries as max_entries",
    ])
    .where("status", "in", ["completed", "failed"])
    .where("recovery_state", "=", "completed_bounded")
    .where("retention_id_prefix", "is not", null);
}

export type DeliveryQueueDatabase = Pick<OpenClawStateKyselyDatabase, "delivery_queue_entries">;
const deliveryQueueRowColumns = [
  "id",
  "entry_json",
  "entry_kind",
  "enqueued_at",
  "retry_count",
  "last_attempt_at",
  "last_error",
  "platform_send_started_at",
  "recovery_state",
] as const;

type DeliveryQueueRowMetadata = {
  entryKind?: string;
  sessionKey?: string;
  channel?: string;
  target?: string;
  accountId?: string;
};

export type UpsertDeliveryQueueEntryParams = {
  queueName: string;
  entry: DeliveryQueueEntryState;
  metadata?: DeliveryQueueRowMetadata;
  status?: QueueStatus;
  stateDir?: string;
  insertOnly?: boolean;
  updatePendingOnly?: boolean;
  completeExisting?: boolean;
};

/** Bounded receipts ranked newest first within each producer namespace (`ranked`). */
function withRankedBoundedReceipts(
  db: EngineConnection,
  prefix?: { queueName: string; idPrefix: string },
) {
  let policies = boundedDeliveryReceipts(db);
  if (prefix) {
    policies = policies
      .where("queue_name", "=", prefix.queueName)
      .where("retention_id_prefix", "=", prefix.idPrefix);
  }
  return getNodeSqliteKysely<DeliveryQueueDatabase>(db)
    .with("policies", () => policies)
    .with("ranked", (qb) =>
      qb
        .selectFrom("policies")
        .selectAll()
        .select((eb) =>
          eb.fn
            .agg<number>("row_number", [])
            .over((window) =>
              window
                .partitionBy(["queue_name", "id_prefix"])
                .orderBy("enqueued_at", "desc")
                .orderBy("id", "desc"),
            )
            .as("retention_rank"),
        ),
    );
}

/** Prunes bounded receipts globally or for one exact producer namespace. */
export function pruneDeliveryQueueTombstones(
  db: EngineConnection,
  now: number,
  prefix?: { queueName: string; idPrefix: string },
): boolean {
  const result = executeSqliteQuerySync(
    db,
    withRankedBoundedReceipts(db, prefix)
      .deleteFrom("delivery_queue_entries")
      .where((eb) =>
        eb(
          eb.refTuple("queue_name", "id"),
          "in",
          eb
            .selectFrom("ranked")
            .select(["queue_name", "id"])
            .where((ranked) =>
              ranked.or([
                ranked("enqueued_at", "<", ranked(ranked.val(now), "-", ranked.ref("max_age_ms"))),
                ranked("retention_rank", ">", ranked.ref("max_entries")),
              ]),
            )
            .$asTuple("queue_name", "id"),
        ),
      ),
  );
  if ((result.numAffectedRows ?? 0n) > 0n) {
    // Ordinary receipts, failed ones included, never reach the dead-letter count.
    publishSqliteDatabaseAdmission(db, failedDeliveryQueueHealthAdmission, undefined);
  }
  const ordinaryPruned = prefix ? false : pruneOrdinaryDeliveryReceipts(db, now);
  return (result.numAffectedRows ?? 0n) > 0n || ordinaryPruned;
}

/**
 * The rows a global {@link pruneDeliveryQueueTombstones} at `now` deletes, as read-only
 * selects (expired bounded receipts, then expired ordinary ones) for its caller to run.
 */
export function selectExpiredDeliveryQueueTombstones(db: EngineConnection, now: number) {
  return [
    withRankedBoundedReceipts(db)
      .selectFrom("ranked")
      .select("id")
      // The same expiry as the prune above.
      .where((ranked) =>
        ranked.or([
          ranked("enqueued_at", "<", ranked(ranked.val(now), "-", ranked.ref("max_age_ms"))),
          ranked("retention_rank", ">", ranked.ref("max_entries")),
        ]),
      )
      .limit(1),
    getNodeSqliteKysely<DeliveryQueueDatabase>(db)
      .selectFrom("delivery_queue_entries")
      .select("id")
      .where(isExpiredOrdinaryReceipt(now))
      .limit(1),
  ];
}

/** Cheap maintenance cleanup: learn the next age deadline, then skip quiet passes. */
export function pruneDeliveryQueueTombstoneAges(db: EngineConnection, now: number): void {
  let expiry = getSqliteDatabaseAdmission(db, nextDeliveryQueueTombstoneExpiryAdmission);
  if (expiry === undefined) {
    const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(db);
    const ordinary = queueDb
      .selectFrom("delivery_queue_entries")
      .select("enqueued_at")
      .select((eb) => eb.val(ORDINARY_RECEIPT_RETENTION_MS).as("max_age_ms"))
      .where(isOrdinaryReceipt);
    const [row] = executeSqliteQuerySync(
      db,
      queueDb
        .selectFrom(
          boundedDeliveryReceipts(db)
            .clearSelect()
            .select(["enqueued_at", "retention_max_age_ms as max_age_ms"])
            .where("retention_max_age_ms", "is not", null)
            .$narrowType<{ max_age_ms: NotNull }>()
            .unionAll(ordinary)
            .as("receipts"),
        )
        .selectAll()
        .orderBy((eb) => eb("enqueued_at", "+", eb.ref("max_age_ms")))
        .limit(1),
    ).rows;
    // Keep the operands separate: their sum can exceed JavaScript's safe-integer
    // range. Expiry uses the same subtraction as the DELETE predicate.
    expiry = row
      ? { enqueuedAt: sqliteNumber(row.enqueued_at), maxAgeMs: sqliteNumber(row.max_age_ms) }
      : null;
    publishSqliteDatabaseAdmission(db, nextDeliveryQueueTombstoneExpiryAdmission, expiry);
  }
  if (!isDeliveryQueueTombstonePruneDue(expiry, now)) {
    return;
  }
  runSqliteSingleStatementSync(db, () => {
    const result = executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<DeliveryQueueDatabase>(db)
        .deleteFrom("delivery_queue_entries")
        .where((eb) =>
          eb.or([
            eb.and([
              eb("status", "in", ["completed", "failed"]),
              eb("recovery_state", "=", "completed_bounded"),
              eb("retention_id_prefix", "is not", null),
              eb("enqueued_at", "<", eb(eb.val(now), "-", eb.ref("retention_max_age_ms"))),
            ]),
            eb.and([
              eb("enqueued_at", "<", now - ORDINARY_RECEIPT_RETENTION_MS),
              isOrdinaryReceipt(eb),
            ]),
          ]),
        ),
    );
    publishSqliteDatabaseAdmission(db, nextDeliveryQueueTombstoneExpiryAdmission, undefined);
    if ((result.numAffectedRows ?? 0n) > 0n) {
      publishSqliteDatabaseAdmission(db, failedDeliveryQueueHealthAdmission, undefined);
    }
  });
}

/** CAS-compacts one exact row, or deletes it when no fence is authored. */
export function terminalizeBoundDeliveryQueueEntry(
  db: EngineConnection,
  queueName: string,
  id: string,
  expectedJson: string,
  failedEntry: DeliveryQueueEntryState | undefined,
  now: number,
  expectedStatus: "pending" | "failed" = "pending",
  lastError?: string,
): boolean {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(db);
  const expected = { queue_name: queueName, id, status: expectedStatus, entry_json: expectedJson };
  const entryJson = failedEntry ? JSON.stringify(failedEntry) : "null";
  const query = failedEntry
    ? queueDb
        .updateTable("delivery_queue_entries")
        .where((eb) => eb.and(expected))
        .set({
          status: "failed",
          entry_kind: null,
          session_key: null,
          channel: null,
          target: null,
          account_id: null,
          last_attempt_at: null,
          last_error: lastError ?? null,
          platform_send_started_at: null,
          recovery_state: failedEntry.recoveryState ?? null,
          entry_json: entryJson,
          ...deriveDeliveryQueueRetentionColumns(id, entryJson),
          enqueued_at: now,
          updated_at: now,
          failed_at: now,
        })
    : queueDb.deleteFrom("delivery_queue_entries").where((eb) => eb.and(expected));
  const changed = executeSqliteQuerySync(db, query).numAffectedRows === 1n;
  if (changed) {
    publishSqliteDatabaseAdmission(db, failedDeliveryQueueHealthAdmission, undefined);
    if (failedEntry) {
      publishSqliteDatabaseAdmission(db, nextDeliveryQueueTombstoneExpiryAdmission, undefined);
    }
  }
  return changed;
}

/** Ordinary receipts, failed ones included, past their fixed retention window. */
function isExpiredOrdinaryReceipt(now: number) {
  return (eb: ExpressionBuilder<DeliveryQueueDatabase, "delivery_queue_entries">) =>
    eb.and([eb("enqueued_at", "<", now - ORDINARY_RECEIPT_RETENTION_MS), isOrdinaryReceipt(eb)]);
}

function pruneOrdinaryDeliveryReceipts(db: EngineConnection, now: number): boolean {
  const result = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<DeliveryQueueDatabase>(db)
      .deleteFrom("delivery_queue_entries")
      .where(isExpiredOrdinaryReceipt(now)),
  );
  return (result.numAffectedRows ?? 0n) > 0n;
}

type BoundDeliveryQueueEntry = {
  row: Selectable<DeliveryQueueTable>;
  mode: DeliveryQueueUpsertMode;
};

export function inflateDeliveryQueueRow(
  row: DeliveryQueueSqliteRow,
): DeliveryQueueEntryState | null {
  let parsed: DeliveryQueueEntryState;
  try {
    parsed = JSON.parse(row.entry_json) as DeliveryQueueEntryState;
  } catch {
    return null;
  }
  return {
    ...parsed,
    id: row.id,
    enqueuedAt: sqliteNumber(row.enqueued_at),
    retryCount: sqliteNumber(row.retry_count),
    ...(row.last_attempt_at == null ? {} : { lastAttemptAt: sqliteNumber(row.last_attempt_at) }),
    ...(row.last_error == null ? {} : { lastError: row.last_error }),
    ...(row.platform_send_started_at == null
      ? {}
      : { platformSendStartedAt: sqliteNumber(row.platform_send_started_at) }),
    ...(row.recovery_state == null ? {} : { recoveryState: row.recovery_state }),
  };
}

export function inflateDeliveryQueueRows(rows: readonly DeliveryQueueSqliteRow[]) {
  return rows.flatMap((row) => inflateDeliveryQueueRow(row) ?? []);
}

function deliveryQueueMetadata(
  queueName: string,
  entry: DeliveryQueueEntryState | Record<string, unknown>,
): DeliveryQueueRowMetadata {
  const item = entry as DeliveryQueueEntryState & {
    kind?: string;
    sessionKey?: string;
    channel?: string;
    to?: string;
    accountId?: string;
    session?: { key?: string };
    route?: { channel?: string; to?: string; accountId?: string };
    deliveryContext?: { channel?: string; to?: string; accountId?: string };
  };
  return {
    entryKind: item.kind ?? queueName,
    sessionKey: item.sessionKey ?? item.session?.key,
    channel: item.channel ?? item.route?.channel ?? item.deliveryContext?.channel,
    target: item.to ?? item.route?.to ?? item.deliveryContext?.to,
    accountId: item.accountId ?? item.route?.accountId ?? item.deliveryContext?.accountId,
  };
}

/** Canonically serializes a queue row before a transaction acquires the write lock. */
export function bindDeliveryQueueEntry(
  params: UpsertDeliveryQueueEntryParams,
  now = Date.now(),
): BoundDeliveryQueueEntry {
  const status = params.status ?? "pending";
  const meta = params.metadata ?? deliveryQueueMetadata(params.queueName, params.entry);
  const entryJson = JSON.stringify(params.entry);
  return {
    mode:
      params.insertOnly === true
        ? "insert"
        : params.updatePendingOnly === true
          ? "pending"
          : params.completeExisting === true
            ? "complete"
            : "replace",
    row: {
      queue_name: params.queueName,
      id: params.entry.id,
      status,
      entry_kind: meta.entryKind ?? null,
      session_key: meta.sessionKey ?? null,
      channel: meta.channel ?? null,
      target: meta.target ?? null,
      account_id: meta.accountId ?? null,
      retry_count: params.entry.retryCount,
      last_attempt_at: params.entry.lastAttemptAt ?? null,
      last_error: params.entry.lastError ?? null,
      recovery_state: params.entry.recoveryState ?? null,
      platform_send_started_at: params.entry.platformSendStartedAt ?? null,
      entry_json: entryJson,
      ...deriveDeliveryQueueRetentionColumns(params.entry.id, entryJson),
      enqueued_at: params.entry.enqueuedAt,
      updated_at: now,
      failed_at: status === "failed" ? now : null,
      owner_lineage_id: null,
    },
  };
}

type DeliveryQueueUpsertMode = "insert" | "pending" | "complete" | "replace";

function createDeliveryQueueUpsert(database: EngineConnection, mode: DeliveryQueueUpsertMode) {
  const queueDb = getNodeSqliteKysely<DeliveryQueueDatabase>(database);
  return prepareSqliteQuerySync<BoundDeliveryQueueEntry["row"]>(database, (parameter) => {
    const values = {
      status: parameter((row) => row.status),
      entry_kind: parameter((row) => row.entry_kind),
      session_key: parameter((row) => row.session_key),
      channel: parameter((row) => row.channel),
      target: parameter((row) => row.target),
      account_id: parameter((row) => row.account_id),
      retry_count: parameter((row) => row.retry_count),
      last_attempt_at: parameter((row) => row.last_attempt_at),
      last_error: parameter((row) => row.last_error),
      recovery_state: parameter((row) => row.recovery_state),
      platform_send_started_at: parameter((row) => row.platform_send_started_at),
      entry_json: parameter((row) => row.entry_json),
      retention_id_prefix: parameter((row) => row.retention_id_prefix),
      retention_max_age_ms: parameter((row) => row.retention_max_age_ms),
      retention_max_entries: parameter((row) => row.retention_max_entries),
      enqueued_at: parameter((row) => row.enqueued_at),
      updated_at: parameter((row) => row.updated_at),
      failed_at: parameter((row) => row.failed_at),
    };
    const insert = queueDb.insertInto("delivery_queue_entries").values({
      queue_name: parameter((row) => row.queue_name),
      id: parameter((row) => row.id),
      ...values,
    });
    const query =
      mode === "insert"
        ? insert.onConflict((conflict) => conflict.columns(["queue_name", "id"]).doNothing())
        : insert.onConflict((conflict) => {
            const update = conflict.columns(["queue_name", "id"]).doUpdateSet(values);
            if (mode === "pending") {
              return update.where("delivery_queue_entries.status", "=", "pending");
            }
            return mode === "complete"
              ? update.where("delivery_queue_entries.status", "in", ["pending", "failed"])
              : update;
          });
    return query;
  });
}

const deliveryQueueUpserts = createSqliteQueryCache<
  Partial<Record<DeliveryQueueUpsertMode, ReturnType<typeof createDeliveryQueueUpsert>>>
>(() => ({}));

/** Mutates only the exact supplied shared-state handle; never opens or hardens a file. */
export function upsertBoundDeliveryQueueEntryInDatabase(
  bound: BoundDeliveryQueueEntry,
  database: OpenClawStateDatabase,
): boolean {
  const queries = deliveryQueueUpserts(database.db);
  const query = (queries[bound.mode] ??= createDeliveryQueueUpsert(database.db, bound.mode));
  const changed = query(bound.row).numAffectedRows === 1n;
  if (changed) {
    // Every queue insertion/replacement passes here; deletion cannot make an empty queue nonempty.
    publishSqliteDatabaseAdmission(database.db, emptyOutboundDeliveryQueueAdmission, undefined);
    publishSqliteDatabaseAdmission(database.db, failedDeliveryQueueHealthAdmission, undefined);
    if (bound.row.status !== "pending") {
      publishSqliteDatabaseAdmission(
        database.db,
        nextDeliveryQueueTombstoneExpiryAdmission,
        undefined,
      );
    }
  }
  return changed;
}

/** Recovery and media custody share the same inventory of unfinished work. */
export function deliveryQueueEntriesQuery(
  database: Pick<OpenClawStateDatabase, "db">,
  queueNames: readonly (string | RawBuilder<string>)[],
  mode: DeliveryQueueReadMode,
) {
  const query = getNodeSqliteKysely<DeliveryQueueDatabase>(database.db)
    .selectFrom("delivery_queue_entries")
    .select(deliveryQueueRowColumns)
    .where("queue_name", "in", queueNames);
  return mode === "all"
    ? query
    : query.where((eb) =>
        mode === "pending"
          ? eb("status", "=", "pending")
          : eb.or([
              eb("status", "=", "pending"),
              eb.and([
                eb("status", "=", "failed"),
                eb("recovery_state", "=", "settlement_pending"),
              ]),
            ]),
      );
}

function createDeliveryQueueRead(database: OpenClawStateDatabase, mode: DeliveryQueueReadMode) {
  return prepareSqliteQueryTakeFirstSync<{ queueName: string; id: string }, DeliveryQueueSqliteRow>(
    database.db,
    (parameter) =>
      deliveryQueueEntriesQuery(database, [parameter((params) => params.queueName)], mode).where(
        "id",
        "=",
        parameter((params) => params.id),
      ),
  );
}

const deliveryQueueReads = createSqliteQueryCache<
  Partial<Record<DeliveryQueueReadMode, ReturnType<typeof createDeliveryQueueRead>>>
>(() => ({}));

/** Reads one row from the exact supplied handle for cross-owner invariant validation. */
export function loadDeliveryQueueEntryInDatabase(
  database: OpenClawStateDatabase,
  queueName: string,
  id: string,
  mode: DeliveryQueueReadMode = "all",
): DeliveryQueueEntryState | null {
  const queries = deliveryQueueReads(database.db);
  const query = (queries[mode] ??= createDeliveryQueueRead(database, mode));
  const row = query({ queueName, id });
  return row ? inflateDeliveryQueueRow(row) : null;
}
