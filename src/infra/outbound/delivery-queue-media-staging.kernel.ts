// SQLite media custody runs on the queue operation's admitted connection.
import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { asNullableRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { oldestDeliveryQueueMediaStageAdmission } from "../delivery-queue-cache.js";
import { deliveryQueueEntriesQuery } from "../delivery-queue-sqlite-bound.js";
import { upsertDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import type { DeliveryQueueEntryState } from "../delivery-queue-sqlite.types.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../kysely-sync.js";
import { generateSecureUuid } from "../secure-random.js";
import { SESSION_DELIVERY_QUEUE_NAME } from "../session-delivery-queue.records.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
} from "../sqlite-database-admission.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../sqlite-number.js";
import { runSqliteImmediateTransactionSync } from "../sqlite-transaction.js";
import { payloadMediaSources } from "./delivery-queue-media-paths.js";
import {
  DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
  OUTBOUND_EXECUTABLE_QUEUE_NAMES,
  LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
  OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
} from "./delivery-queue-namespaces.js";

const MEDIA_RETENTION_PAGE_SIZE = 8;
type MediaStageEntry = DeliveryQueueEntryState & { artifacts: string[] };

function entryMediaSources(entry: Record<string, unknown>): string[] {
  if (entry.kind === "mediaCandidate" || entry.kind === "agentTurn") {
    return payloadMediaSources({ mediaUrls: entry.expectedMediaUrls ?? [] });
  }
  if (Array.isArray(entry.payloads)) {
    return entry.payloads.flatMap(payloadMediaSources);
  }
  const preparedBatch = asNullableRecord(entry.preparedBatch);
  const preparedEntries = preparedBatch?.entries ?? [];
  if (!Array.isArray(preparedEntries)) {
    throw new TypeError("Delivery prepared batch entries must be an array");
  }
  return preparedEntries.flatMap((value) => {
    if (value === null || value === undefined) {
      throw new TypeError("Delivery prepared batch entry is missing");
    }
    const prepared = asNullableRecord(value);
    return prepared?.status === "accepted" && prepared.payload
      ? payloadMediaSources(prepared.payload)
      : [];
  });
}

export function createDeliveryQueueMediaRetentionInDatabase(
  database: OpenClawStateDatabase,
  artifacts: readonly string[],
  entryKind: "outbound-media-stage" | "outbound-media-recovery-lease",
  prepared = { id: generateSecureUuid(), enqueuedAt: Date.now() },
): string {
  const { id, enqueuedAt } = prepared;
  const entry: MediaStageEntry = { id, enqueuedAt, retryCount: 0, artifacts: [...artifacts] };
  const inserted = upsertDeliveryQueueEntryInDatabase(
    {
      queueName: DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME,
      entry,
      metadata: { entryKind },
      insertOnly: true,
    },
    database,
  );
  if (!inserted) {
    throw new Error(`Delivery queue media stage already exists: ${id}`);
  }
  const oldest = getSqliteDatabaseAdmission(database.db, oldestDeliveryQueueMediaStageAdmission);
  if (oldest !== undefined) {
    publishSqliteDatabaseAdmission(
      database.db,
      oldestDeliveryQueueMediaStageAdmission,
      oldest === null ? enqueuedAt : Math.min(oldest, enqueuedAt),
    );
  }
  return id;
}

/**
 * Atomically expire abandoned stages and return every artifact still owned by
 * either a replayable outbound row or a producer that may still commit one.
 */
export function loadDeliveryQueueMediaRetentionSnapshotInDatabase(
  database: OpenClawStateDatabase,
  params: {
    expireBeforeMs: number;
  },
): { mediaSources: string[]; stagedArtifacts: string[] } {
  const queueNames = [
    SESSION_DELIVERY_QUEUE_NAME,
    ...OUTBOUND_EXECUTABLE_QUEUE_NAMES,
    LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
    OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
    OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  ];
  const snapshot = runSqliteImmediateTransactionSync(
    database.db,
    () => {
      executeSqliteQuerySync(
        database.db,
        getNodeSqliteKysely<Pick<DB, "delivery_queue_entries">>(database.db)
          .deleteFrom("delivery_queue_entries")
          .where("queue_name", "=", DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME)
          .where("status", "=", "pending")
          .where("enqueued_at", "<=", params.expireBeforeMs),
      );
      const [oldest] = executeSqliteQuerySync(
        database.db,
        deliveryQueueEntriesQuery(database, [DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME], "unfinished")
          .clearSelect()
          .select("enqueued_at")
          .orderBy("enqueued_at", "asc")
          .orderBy("id", "asc")
          .limit(1),
      ).rows;
      publishSqliteDatabaseAdmission(
        database.db,
        oldestDeliveryQueueMediaStageAdmission,
        oldest ? sqliteNumber(oldest.enqueued_at) : null,
      );

      const allQueueNames = [...queueNames, DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME];
      const mediaSources: string[] = [];
      const stagedArtifacts: string[] = [];
      let cursor: { enqueued_at: number; id: string; queue_name: string } | undefined;
      while (true) {
        const base = deliveryQueueEntriesQuery(database, allQueueNames, "unfinished")
          .clearSelect()
          .select(["queue_name", "id", "entry_json", "enqueued_at"])
          .orderBy("enqueued_at", "asc")
          .orderBy("id", "asc")
          .orderBy("queue_name", "asc")
          .limit(MEDIA_RETENTION_PAGE_SIZE);
        const pageCursor = cursor;
        const query = pageCursor
          ? base.where((eb) =>
              eb.or([
                eb("enqueued_at", ">", pageCursor.enqueued_at),
                eb.and([
                  eb("enqueued_at", "=", pageCursor.enqueued_at),
                  eb("id", ">", pageCursor.id),
                ]),
                eb.and([
                  eb("enqueued_at", "=", pageCursor.enqueued_at),
                  eb("id", "=", pageCursor.id),
                  eb("queue_name", ">", pageCursor.queue_name),
                ]),
              ]),
            )
          : base;
        const rows = executeSqliteQuerySync(database.db, query).rows;
        for (const row of rows) {
          const entry = safeParseJsonRecord(row.entry_json);
          if (!entry) {
            continue;
          }
          if (row.queue_name === DELIVERY_QUEUE_MEDIA_STAGING_QUEUE_NAME) {
            const artifacts = entry.artifacts;
            if (Array.isArray(artifacts)) {
              stagedArtifacts.push(
                ...artifacts.filter((artifact): artifact is string => typeof artifact === "string"),
              );
            }
          } else {
            mediaSources.push(...entryMediaSources(entry));
          }
        }
        if (rows.length < MEDIA_RETENTION_PAGE_SIZE) {
          break;
        }
        const last = rows.at(-1);
        if (!last) {
          break;
        }
        cursor = {
          enqueued_at: sqliteNumber(last.enqueued_at),
          id: last.id,
          queue_name: last.queue_name,
        };
      }
      return { mediaSources, stagedArtifacts };
    },
    {
      databaseLabel: "openclaw-state",
      operationLabel: "expire delivery queue staging entries",
    },
  );
  // A failed migration backup still owns its original media, even without a runnable row.
  // The migration receipt releases this custody only after all copies are verified and recorded.
  const { rows: migrationRows } = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<Pick<DB, "migration_sources">>(database.db)
      .selectFrom("migration_sources")
      .select("report_json")
      .where("migration_kind", "=", "delivery-queues")
      .where("removed_source", "=", 0),
  );
  const migrationMedia = migrationRows.flatMap((row) => {
    const report = asNullableRecord(JSON.parse(row.report_json));
    if (report?.mediaPreserved === true) {
      return [];
    }
    const paths = report?.mediaPaths;
    if (!isStringArray(paths)) {
      throw new Error("Cannot safely collect queue media with an invalid migration receipt");
    }
    return paths;
  });
  return {
    mediaSources: snapshot.mediaSources,
    stagedArtifacts: snapshot.stagedArtifacts.concat(migrationMedia),
  };
}
