import { isMainThread } from "node:worker_threads";
import type { Generated } from "kysely";
import { sql } from "kysely";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  ensureSessionUsageTables,
  SESSION_USAGE_TABLES,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableExists, tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { chunkItems } from "../utils/chunk-items.js";
import { engineIndexHint } from "./database-engine/index-hint.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
} from "./kysely-sync.js";
import { boundedUsageCacheColumn, usageCacheJsonText } from "./session-cost-usage-expressions.js";
import {
  USAGE_COST_PARTITION_SCOPE,
  readUsageCostPartitionKey,
  usageCostPartitionKey,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import { QUARTER_MS, USAGE_COST_QUARTER_SCOPE } from "./session-cost-usage-quarters.js";
import { USAGE_COST_ROLLUP_SCOPE } from "./session-cost-usage-rollup-codec.js";
import {
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type SessionUsageRows,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;
type Owned<T> = T & { source_id: number };
/** First-use SQLite tables outside the generated agent schema (`ensureSessionUsageTables`). */
type UsageTablesDatabase = CacheDatabase & {
  session_usage_sources: {
    source_id: Generated<number>;
    rollup_key: string;
    pricing_fingerprint: string;
    rollup_updated_at: number;
    rollup_facts: string | null;
  };
  session_usage_quarters: Owned<SessionUsageRows["quarters"][number]>;
  session_usage_models: Owned<SessionUsageRows["models"][number]>;
  session_usage_tools: Owned<SessionUsageRows["tools"][number]>;
};
// Quarter rows share partition keys and lifetime; every partition deletion removes both.
const PARTITION_SCOPES = [USAGE_COST_PARTITION_SCOPE, USAGE_COST_QUARTER_SCOPE];
const USAGE_ROW_TABLES = [
  "session_usage_tools",
  "session_usage_models",
  "session_usage_quarters",
] as const;

/** Quarter-time range of a `YYYY-MM-01` partition month. */
function usageMonthRange(date: string): [number, number] {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1;
  return [Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1)];
}

export type SessionUsageRowsWrite = {
  rollupId: string;
  pricingFingerprint: string;
  /** The rollup row's `updated_at`; readers count rows only while both match. */
  updatedAt: number;
  /** `encodeUsageCostRollupFacts` of this rollup update. */
  facts: string;
  /** Months to rewrite, or every month when `replace` is set. */
  months: ReadonlyArray<{ date: string; rows: SessionUsageRows }>;
  removedDates?: readonly string[];
  replace: boolean;
  untimestamped: SessionUsageRows;
};

/**
 * Replace a source's report rows for the months its refresh rewrote, in the
 * rollup's own write transaction, and record the rollup update they belong to.
 */
export function writeSessionUsageRowsInDatabase(
  db: EngineConnection,
  params: readonly SessionUsageRowsWrite[],
): void {
  if (params.length === 0 || !ensureSessionUsageTables(db)) {
    return;
  }
  assertUsagePartitionWorker();
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const write of params) {
    const sourceId = executeSqliteQuerySync(
      db,
      kysely
        .insertInto("session_usage_sources")
        .values({
          rollup_key: write.rollupId,
          pricing_fingerprint: write.pricingFingerprint,
          rollup_updated_at: write.updatedAt,
          rollup_facts: write.facts,
        })
        .onConflict((conflict) =>
          conflict.column("rollup_key").doUpdateSet((eb) => ({
            pricing_fingerprint: eb.ref("excluded.pricing_fingerprint"),
            rollup_updated_at: eb.ref("excluded.rollup_updated_at"),
            rollup_facts: eb.ref("excluded.rollup_facts"),
          })),
        )
        .returning("source_id"),
    ).rows[0]!.source_id;
    const ranges: Array<[number, number]> = write.replace
      ? [[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]]
      : [
          [UNTIMESTAMPED_USAGE_QUARTER, UNTIMESTAMPED_USAGE_QUARTER + 1],
          ...[...write.months.map(({ date }) => date), ...(write.removedDates ?? [])].map(
            usageMonthRange,
          ),
        ];
    for (const table of USAGE_ROW_TABLES) {
      for (const [start, end] of ranges) {
        executeSqliteQuerySync(
          db,
          kysely
            .deleteFrom(table)
            .where("source_id", "=", sourceId)
            .where("quarter_time", ">=", start)
            .where("quarter_time", "<", end),
        );
      }
    }
    const rows = [write.untimestamped, ...write.months.map((month) => month.rows)];
    const owned = <T>(values: T[]) => values.map((value) => ({ ...value, source_id: sourceId }));
    // Parents first: model and tool rows reference their quarter row.
    for (const batch of chunkItems(
      rows.flatMap((month) => month.quarters),
      100,
    )) {
      executeSqliteQuerySync(db, kysely.insertInto("session_usage_quarters").values(owned(batch)));
    }
    for (const batch of chunkItems(
      rows.flatMap((month) => month.models),
      100,
    )) {
      executeSqliteQuerySync(db, kysely.insertInto("session_usage_models").values(owned(batch)));
    }
    for (const batch of chunkItems(
      rows.flatMap((month) => month.tools),
      100,
    )) {
      executeSqliteQuerySync(db, kysely.insertInto("session_usage_tools").values(owned(batch)));
    }
  }
}

/** Whether this store holds report usage rows yet (SQLite, after the first usage write). */
function hasSessionUsageTables(db: EngineConnection): boolean {
  return (
    !isPostgresSqlConnection(db) && SESSION_USAGE_TABLES.every((table) => tableExists(db, table))
  );
}

/**
 * Rollup update each source's report rows and rollup facts belong to; the refresh compares it
 * with the rollup row and backfills the rest from stored partitions. Sources without facts for
 * their update (rows written before `rollup_facts`, or re-upserted by a build without it) are
 * absent. Undefined on PostgreSQL, which keeps no report rows.
 */
export function readSessionUsageSourceUpdatesInDatabase(
  db: EngineConnection,
  rollupIds?: readonly string[],
): Map<string, number> | undefined {
  if (isPostgresSqlConnection(db)) {
    return undefined;
  }
  const updates = new Map<string, number>();
  if (!hasSessionUsageTables(db) || !tableHasColumn(db, "session_usage_sources", "rollup_facts")) {
    return updates;
  }
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const ids of rollupIds ? chunkItems([...new Set(rollupIds)], 100) : [undefined]) {
    const query = kysely
      .selectFrom("session_usage_sources")
      .select(["rollup_key", "rollup_updated_at"])
      .where((eb) =>
        eb(
          eb.fn<number>("json_extract", ["rollup_facts", eb.val("$.updatedAt")]),
          "=",
          eb.ref("rollup_updated_at"),
        ),
      )
      .$if(ids !== undefined, (current) => current.where("rollup_key", "in", ids!));
    for (const row of iterateSqliteQuerySync(db, query)) {
      updates.set(row.rollup_key, row.rollup_updated_at);
    }
  }
  return updates;
}

/**
 * Sources whose report rows belong to the current rollup row, with the rollup facts stored
 * beside them (`null` until the source's next write under this build). One snapshot read.
 */
export function readCurrentSessionUsageSourcesInDatabase(
  db: EngineConnection,
  rollupIds?: readonly string[],
): Map<string, { updatedAt: number; facts: string | null }> {
  const sources = new Map<string, { updatedAt: number; facts: string | null }>();
  if (!hasSessionUsageTables(db)) {
    return sources;
  }
  const withFacts = tableHasColumn(db, "session_usage_sources", "rollup_facts");
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const ids of rollupIds ? chunkItems([...new Set(rollupIds)], 2_000) : [undefined]) {
    const query = kysely
      .selectFrom("session_usage_sources as s")
      .innerJoin("cache_entries as r", (join) =>
        join
          .on("r.scope", "=", USAGE_COST_ROLLUP_SCOPE)
          .onRef("r.key", "=", "s.rollup_key")
          .onRef("r.updated_at", "=", "s.rollup_updated_at"),
      )
      .select(["s.rollup_key", "s.rollup_updated_at"])
      .select((eb) => (withFacts ? eb.ref("s.rollup_facts") : eb.val(null)).as("rollup_facts"))
      .$if(ids !== undefined, (current) => current.where("s.rollup_key", "in", ids!));
    for (const row of iterateSqliteQuerySync(db, query)) {
      sources.set(row.rollup_key, { updatedAt: row.rollup_updated_at, facts: row.rollup_facts });
    }
  }
  return sources;
}

type UsageQuarterTotals = UsageTotalsColumns & { quarter_time: number };

const quarterTotalColumns = TOTAL_COLUMNS.map((column) => `q.${column}` as const);

/** Report totals of the given rollups, summed per timed quarter that overlaps the range. */
export function readSessionUsageQuarterTotalsInDatabase(
  db: EngineConnection,
  params: { rollupIds: readonly string[]; startMs: number; endMs: number },
): UsageQuarterTotals[] {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const query = kysely
    .selectFrom("session_usage_quarters as q")
    .innerJoin("session_usage_sources as s", "s.source_id", "q.source_id")
    .select("q.quarter_time")
    .select((eb) => TOTAL_COLUMNS.map((column) => eb.fn.sum<number>(`q.${column}`).as(column)))
    .where("s.rollup_key", "in", sqliteStringSet(params.rollupIds))
    .where("q.quarter_time", ">=", 0)
    .$if(Number.isFinite(params.startMs), (current) =>
      current.where("q.quarter_time", ">", params.startMs - QUARTER_MS),
    )
    .$if(Number.isFinite(params.endMs), (current) =>
      current.where("q.quarter_time", "<=", params.endMs),
    )
    .groupBy("q.quarter_time");
  return executeSqliteQuerySync(db, query).rows;
}

/** Each rollup's own row for the given quarters, with its activity offsets. */
export function readSessionUsageSourceQuartersInDatabase(
  db: EngineConnection,
  params: { rollupIds: readonly string[]; quarterTimes: readonly number[] },
): Array<
  UsageQuarterTotals & { rollup_key: string; first_offset_ms: number; last_offset_ms: number }
> {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const query = kysely
    .selectFrom("session_usage_quarters as q")
    .innerJoin("session_usage_sources as s", "s.source_id", "q.source_id")
    .select(["s.rollup_key", "q.quarter_time", "q.first_offset_ms", "q.last_offset_ms"])
    .select(quarterTotalColumns)
    .where("s.rollup_key", "in", sqliteStringSet(params.rollupIds))
    .where("q.quarter_time", "in", params.quarterTimes);
  return executeSqliteQuerySync(db, query).rows;
}

/** Missing-cost entries of the given rollups per timed quarter and model, inside the range. */
export function readSessionUsageMissingCostInDatabase(
  db: EngineConnection,
  params: { rollupIds: readonly string[]; startMs: number; endMs: number },
): Array<{ quarter_time: number; provider: string; model: string; missing: number }> {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const query = kysely
    .selectFrom("session_usage_models as m")
    .innerJoin("session_usage_sources as s", "s.source_id", "m.source_id")
    .select(["m.quarter_time", "m.provider", "m.model"])
    .select((eb) => eb.fn.sum<number>("m.missing_cost_entries").as("missing"))
    .where("s.rollup_key", "in", sqliteStringSet(params.rollupIds))
    .where("m.missing_cost_entries", ">", 0)
    .where("m.quarter_time", ">=", 0)
    .$if(Number.isFinite(params.startMs), (current) =>
      current.where("m.quarter_time", ">", params.startMs - QUARTER_MS),
    )
    .$if(Number.isFinite(params.endMs), (current) =>
      current.where("m.quarter_time", "<=", params.endMs),
    )
    .groupBy(["m.quarter_time", "m.provider", "m.model"]);
  return executeSqliteQuerySync(db, query).rows;
}

/** Each rollup's missing-cost entries per model for the given quarters. */
export function readSessionUsageSourceMissingCostInDatabase(
  db: EngineConnection,
  params: { rollupIds: readonly string[]; quarterTimes: readonly number[] },
): Array<{
  rollup_key: string;
  quarter_time: number;
  provider: string;
  model: string;
  missing: number;
}> {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const query = kysely
    .selectFrom("session_usage_models as m")
    .innerJoin("session_usage_sources as s", "s.source_id", "m.source_id")
    .select(["s.rollup_key", "m.quarter_time", "m.provider", "m.model"])
    .select("m.missing_cost_entries as missing")
    .where("s.rollup_key", "in", sqliteStringSet(params.rollupIds))
    .where("m.missing_cost_entries", ">", 0)
    .where("m.quarter_time", "in", params.quarterTimes);
  return executeSqliteQuerySync(db, query).rows;
}

/** Remove the report rows of rollups whose rows the caller deletes. */
function deleteSessionUsageSourcesInDatabase(db: EngineConnection, rollupIds: readonly string[]) {
  if (!hasSessionUsageTables(db)) {
    return;
  }
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const batch of chunkItems(rollupIds, 100)) {
    const sources = kysely
      .selectFrom("session_usage_sources")
      .select("source_id")
      .where("rollup_key", "in", batch);
    for (const table of USAGE_ROW_TABLES) {
      executeSqliteQuerySync(db, kysely.deleteFrom(table).where("source_id", "in", sources));
    }
    executeSqliteQuerySync(
      db,
      kysely.deleteFrom("session_usage_sources").where("rollup_key", "in", batch),
    );
  }
}

function assertUsagePartitionWorker(): void {
  if (isMainThread) {
    throw new Error("Usage partitions require the owning database worker");
  }
}

function indexedUsageCacheEntries(db: EngineConnection) {
  // Keep range probes indexed even when statistics still describe a one-row cache.
  return (
    /* kysely-allow-raw: SQLite's table index hint follows the alias; PostgreSQL omits it. */
    sql<DB["cache_entries"]>`"cache_entries"`.as<"cache_entries">(
      sql`"cache_entries" ${engineIndexHint(db, "sqlite_autoindex_cache_entries_1")}`,
    )
  );
}

export function deleteSessionCostUsagePartitionsInDatabase(
  db: EngineConnection,
  params: readonly {
    rollupId: string;
    removedDates?: string[];
    replacePartitions?: boolean;
  }[],
): void {
  assertUsagePartitionWorker();
  const kysely = getNodeSqliteKysely<CacheDatabase>(db);
  const entries = indexedUsageCacheEntries(db);
  // Combining ranges lets stale small-table statistics turn a refresh into a full scan.
  for (const row of params.filter((param) => param.replacePartitions)) {
    executeSqliteQuerySync(
      db,
      kysely
        .deleteFrom(entries)
        .where("scope", "in", PARTITION_SCOPES)
        .where("key", ">=", usageCostPartitionKey(row.rollupId, ""))
        .where("key", "<=", usageCostPartitionKey(row.rollupId, "\uffff")),
    );
  }
  const removedKeys = params.flatMap((row) =>
    row.replacePartitions
      ? []
      : (row.removedDates ?? []).map((date) => usageCostPartitionKey(row.rollupId, date)),
  );
  for (const key of removedKeys) {
    executeSqliteQuerySync(
      db,
      kysely.deleteFrom(entries).where("scope", "in", PARTITION_SCOPES).where("key", "=", key),
    );
  }
}

export function readSessionCostUsagePartitionsInDatabase(
  db: EngineConnection,
  filePaths: readonly string[],
  startMs = Number.NEGATIVE_INFINITY,
  endMs = Number.POSITIVE_INFINITY,
  throwIfCancelled?: () => void,
  budget?: { remainingBytes: number; deferredPaths: Set<string> },
): Map<string, UsageCostPartition[]> {
  assertUsagePartitionWorker();
  const start = Number.isFinite(startMs) ? `${new Date(startMs).toISOString().slice(0, 7)}-01` : "";
  const end = Number.isFinite(endMs) ? `${new Date(endMs).toISOString().slice(0, 7)}-01` : "\uffff";
  const byPath = new Map<string, UsageCostPartition[]>();
  const invalidPaths = new Set<string>();
  const kysely = getNodeSqliteKysely<CacheDatabase>(db);
  for (const paths of chunkItems([...new Set(filePaths)], 100)) {
    throwIfCancelled?.();
    const query = paths
      .map((filePath) =>
        kysely
          .selectFrom(indexedUsageCacheEntries(db))
          .select("key")
          .select((eb) => [
            boundedUsageCacheColumn("value_json", budget).as("value_json"),
            boundedUsageCacheColumn("blob", budget).as("blob"),
            eb.fn<number>("octet_length", ["value_json"]).as("header_bytes"),
            eb.fn<number>("length", ["blob"]).as("body_bytes"),
          ])
          .where("scope", "=", USAGE_COST_PARTITION_SCOPE)
          .where("key", ">=", usageCostPartitionKey(filePath, start))
          .where("key", "<=", usageCostPartitionKey(filePath, end)),
      )
      // Separate ranges retain indexed access; merging their rows preserves budget order.
      .reduce((ranges, next) => ranges.unionAll(next))
      .orderBy("key", "asc");
    for (const row of iterateSqliteQuerySync(db, query)) {
      throwIfCancelled?.();
      const { sessionFile: filePath, date } = readUsageCostPartitionKey(row.key);
      if (invalidPaths.has(filePath)) {
        continue;
      }
      if (row.header_bytes === null || row.header_bytes > 64 * 1024) {
        invalidPaths.add(filePath);
        budget?.deferredPaths.delete(filePath);
        byPath.delete(filePath);
        continue;
      }
      const bytes = 2 * (row.value_json?.length ?? 0) + (row.blob?.byteLength ?? 0);
      if (budget && ((row.body_bytes > 0 && row.blob === null) || bytes > budget.remainingBytes)) {
        budget.deferredPaths.add(filePath);
        byPath.delete(filePath);
        continue;
      }
      if (row.value_json === null || row.blob === null || budget?.deferredPaths.has(filePath)) {
        continue;
      }
      if (budget) {
        budget.remainingBytes -= bytes;
      }
      const partitions = byPath.get(filePath) ?? [];
      partitions.push({
        date,
        valueJson: row.value_json,
        blob: row.blob,
      });
      byPath.set(filePath, partitions);
    }
  }
  return byPath;
}

export function readSessionCostUsageRollupWithPartitionsInDatabase(
  db: EngineConnection,
  key: string,
): { blob: Uint8Array | null; partitions: UsageCostPartition[] } | undefined {
  assertUsagePartitionWorker();
  const rows = executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<CacheDatabase>(db)
      .selectFrom("cache_entries")
      .select(["scope", "key", "value_json", "blob"])
      .where((eb) =>
        eb.or([
          eb.and([eb("scope", "=", USAGE_COST_ROLLUP_SCOPE), eb("key", "=", key)]),
          eb.and([
            eb("scope", "=", USAGE_COST_PARTITION_SCOPE),
            eb("key", ">=", usageCostPartitionKey(key, "")),
            eb("key", "<=", usageCostPartitionKey(key, "\uffff")),
          ]),
        ]),
      )
      .orderBy("key", "asc"),
  ).rows;
  const body = rows.find((row) => row.scope === USAGE_COST_ROLLUP_SCOPE);
  if (!body) {
    return undefined;
  }
  return {
    blob: body.blob,
    partitions: rows.flatMap((row) =>
      row.scope === USAGE_COST_PARTITION_SCOPE && row.value_json !== null && row.blob !== null
        ? [
            {
              date: readUsageCostPartitionKey(row.key).date,
              valueJson: row.value_json,
              blob: row.blob,
            },
          ]
        : [],
    ),
  };
}

export function pruneSessionCostUsagePartitionsInDatabase(
  db: EngineConnection,
  existing: readonly { key: string; valueJson: string | Uint8Array; updatedAt: number }[],
): void {
  assertUsagePartitionWorker();
  const kysely = getNodeSqliteKysely<CacheDatabase>(db);
  for (const row of existing) {
    const current = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("cache_entries")
        .select("key")
        .where("scope", "=", USAGE_COST_ROLLUP_SCOPE)
        .where("key", "=", row.key)
        .where("value_json", "=", usageCacheJsonText(row.valueJson))
        .where("updated_at", "=", row.updatedAt),
    ).rows[0];
    if (current) {
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("cache_entries")
          .where("scope", "in", PARTITION_SCOPES)
          .where("key", ">=", usageCostPartitionKey(row.key, ""))
          .where("key", "<=", usageCostPartitionKey(row.key, "\uffff")),
      );
      deleteSessionUsageSourcesInDatabase(db, [row.key]);
    }
  }
}
