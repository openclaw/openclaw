import type { ExpressionBuilder } from "kysely";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { jsonNativeFieldsValid, jsonPathValue } from "../database-engine/json-values.js";
import { emptyOutboundDeliveryQueueAdmission } from "../delivery-queue-cache.js";
import {
  deliveryQueueEntriesQuery,
  inflateDeliveryQueueRow,
  loadDeliveryQueueEntryInDatabase,
  type DeliveryQueueDatabase,
  type DeliveryQueueReadMode,
} from "../delivery-queue-sqlite-bound.js";
import { transitionOwnedDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite-claim.kernel.js";
import { upsertDeliveryQueueEntryInDatabase } from "../delivery-queue-sqlite.kernel.js";
import { executeSqliteQuerySync } from "../kysely-sync.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  readSqliteDatabaseWriteRevision,
} from "../sqlite-database-admission.js";
import {
  OUTBOUND_EXECUTABLE_QUEUE_NAMES,
  outboundDeliveryQueueName,
} from "./delivery-queue-namespaces.js";
import { resolveOutboundDeliveryQueueNameInDatabase } from "./delivery-queue-ownership.kernel.js";
import { projectOutboundDelivery } from "./delivery-queue-projection.js";
import type { OutboundDeliveryStorageEntry } from "./delivery-queue-storage.types.js";
import type { QueuedDelivery } from "./delivery-queue-types.js";

export function restoreDeliveryAttemptBeforeDispatchInDatabase(
  database: OpenClawStateDatabase,
  entry: QueuedDelivery,
  reservedAttemptCount: number,
  claimedAttemptId?: string,
): void {
  const queueName = outboundDeliveryQueueName(entry);
  const restored = transitionOwnedDeliveryQueueEntryInDatabase(
    database,
    {
      queueName,
      id: entry.id,
      platformSendAttemptId: claimedAttemptId ?? null,
    },
    (currentRow) => {
      // SAFETY: The claimed pending row belongs to the prepared outbound namespace.
      const current = currentRow as QueuedDelivery;
      if (current.attemptCount !== reservedAttemptCount) {
        throw new Error(`Delivery attempt reservation changed before rollback: ${entry.id}`);
      }
      const restoredEntry: QueuedDelivery = {
        ...current,
        attemptCount: entry.attemptCount,
        connectionRetryAt: entry.connectionRetryAt,
        availableAt: entry.availableAt,
        producerClaimId: entry.producerClaimId,
        platformSendAttemptId: entry.platformSendAttemptId,
        platformSendStartedAt: entry.platformSendStartedAt,
        effectiveReplyToId: entry.effectiveReplyToId,
        recoveryState: entry.recoveryState,
      };
      upsertDeliveryQueueEntryInDatabase(
        {
          queueName,
          entry: restoredEntry,
        },
        database,
      );
    },
  );
  if (!restored) {
    throw new Error(`Delivery platform claim was lost: ${entry.id}`);
  }
}

export function loadOutboundDeliveryInDatabase(
  database: OpenClawStateDatabase,
  id: string,
  mode: DeliveryQueueReadMode,
): QueuedDelivery | null {
  const queueName = resolveOutboundDeliveryQueueNameInDatabase(database, id);
  const entry = loadDeliveryQueueEntryInDatabase(database, queueName, id, mode);
  return entry ? projectOutboundDelivery(queueName, entry) : null;
}

type OutboundDeliverySessionGeneration = { agentId: string; sessionKey: string };
type OutboundDeliveryId = { queueName: string; id: string };
type OutboundDeliveryIdsReadInput = {
  mode: "pending";
  sessionGeneration: OutboundDeliverySessionGeneration;
  idsOnly: true;
};
type OutboundDeliveryBatchReadInput = {
  mode: "pending";
  sessionGeneration: OutboundDeliverySessionGeneration;
  ids: readonly string[];
};
type OutboundDeliveryReadInput = { id?: string; mode: "pending" | "unfinished" };

export type OutboundRetryRead = {
  single?: {
    db: OpenClawStateDatabase["db"];
    row: Parameters<typeof inflateDeliveryQueueRow>[0] & { queue_name: string };
    delivery: OutboundDeliveryStorageEntry;
  };
};

function sameSelectedRow<T extends Record<string, unknown>>(previous: T, current: T): boolean {
  for (const column in current) {
    if (current[column] !== previous[column]) {
      return false;
    }
  }
  return true;
}

function matchesSessionGeneration(
  database: Pick<OpenClawStateDatabase, "db">,
  sessionGeneration: OutboundDeliverySessionGeneration,
) {
  return (eb: ExpressionBuilder<DeliveryQueueDatabase, "delivery_queue_entries">) => {
    const entryJson = eb.ref("entry_json");
    const field = (path: string) =>
      eb
        .case()
        .when(jsonNativeFieldsValid(database.db, entryJson))
        .then(jsonPathValue(database.db, entryJson, eb.val(path)))
        .else(null)
        .end();
    return eb.and([
      eb(field("$.sessionGeneration.agentId"), "=", sessionGeneration.agentId),
      eb(field("$.sessionGeneration.sessionKey"), "=", sessionGeneration.sessionKey),
    ]);
  };
}

export function readOutboundDeliveriesInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  input: OutboundDeliveryIdsReadInput,
): OutboundDeliveryId[];
export function readOutboundDeliveriesInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  input: OutboundDeliveryBatchReadInput,
): OutboundDeliveryStorageEntry[];
export function readOutboundDeliveriesInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  input: OutboundDeliveryReadInput,
  retryRead?: OutboundRetryRead,
): OutboundDeliveryStorageEntry[];

export function readOutboundDeliveriesInDatabase(
  database: Pick<OpenClawStateDatabase, "db">,
  input: OutboundDeliveryIdsReadInput | OutboundDeliveryBatchReadInput | OutboundDeliveryReadInput,
  retryRead?: OutboundRetryRead,
): OutboundDeliveryId[] | OutboundDeliveryStorageEntry[] {
  const base = deliveryQueueEntriesQuery(database, OUTBOUND_EXECUTABLE_QUEUE_NAMES, input.mode);
  const id = "id" in input ? input.id : undefined;
  if ("idsOnly" in input) {
    const rows = executeSqliteQuerySync(
      database.db,
      base
        .clearSelect()
        .select(["queue_name", "id"])
        .where((eb) =>
          eb.or([
            matchesSessionGeneration(database, input.sessionGeneration)(eb),
            eb.not(jsonNativeFieldsValid(database.db, eb.ref("entry_json"))),
          ]),
        )
        .orderBy("enqueued_at", "asc")
        .orderBy("id", "asc"),
    ).rows;
    const seen = new Set<string>();
    return rows.map((row) => {
      if (seen.has(row.id)) {
        throw new Error("Ambiguous outbound delivery custody: " + row.id);
      }
      seen.add(row.id);
      return { queueName: row.queue_name, id: row.id };
    });
  }
  const idle = id === undefined && input.mode === "unfinished";
  if (idle && getSqliteDatabaseAdmission(database.db, emptyOutboundDeliveryQueueAdmission)) {
    return [];
  }
  const revision = idle && readSqliteDatabaseWriteRevision(database.db);
  let query = base.select("queue_name").orderBy("enqueued_at", "asc").orderBy("id", "asc");
  if ("ids" in input) {
    if (input.ids.length === 0) {
      return [];
    }
    query = query.where("id", "in", input.ids);
  } else if (id !== undefined) {
    query = query.where("id", "=", id);
  }
  const rows = executeSqliteQuerySync(database.db, query).rows;
  const single =
    retryRead && input.mode === "unfinished" && rows.length === 1 && !database.db.isTransaction
      ? rows[0]
      : undefined;
  const previous = retryRead?.single;
  if (
    single &&
    id !== undefined &&
    previous?.db === database.db &&
    sameSelectedRow(previous.row, single)
  ) {
    return [previous.delivery];
  }
  const seen = new Set<string>();
  const entries = rows.flatMap((row) => {
    const entry = inflateDeliveryQueueRow(row);
    if (!entry) {
      return [];
    }
    const sessionGeneration =
      // SAFETY: Persisted outbound entry JSON carries sessionGeneration beyond the generic queue row type.
      (entry as typeof entry & { sessionGeneration?: { agentId?: string; sessionKey?: string } })
        .sessionGeneration;
    if (
      "ids" in input &&
      (sessionGeneration?.agentId !== input.sessionGeneration.agentId ||
        sessionGeneration.sessionKey !== input.sessionGeneration.sessionKey)
    ) {
      return [];
    }
    if (seen.has(entry.id)) {
      throw new Error(`Ambiguous outbound delivery custody: ${entry.id}`);
    }
    seen.add(entry.id);
    return [{ queueName: row.queue_name, entry: projectOutboundDelivery(row.queue_name, entry) }];
  });
  if (
    idle &&
    !database.db.isTransaction &&
    revision !== undefined &&
    revision === readSqliteDatabaseWriteRevision(database.db)
  ) {
    publishSqliteDatabaseAdmission(
      database.db,
      emptyOutboundDeliveryQueueAdmission,
      entries.length === 0 ? true : undefined,
    );
  }
  const delivery = entries[0];
  if (
    retryRead &&
    idle &&
    single &&
    single.entry_json.length +
      single.id.length +
      (single.last_error?.length ?? 0) +
      (single.recovery_state?.length ?? 0) <=
      8 * 1024 &&
    delivery &&
    delivery.entry.retryCount > 0
  ) {
    retryRead.single = { db: database.db, row: single, delivery };
  }
  return entries;
}
