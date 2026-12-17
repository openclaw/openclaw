import type { DatabaseSync } from "node:sqlite";
import { sql, type ExpressionBuilder } from "kysely";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../state/openclaw-agent-db.generated.js";
import {
  hasSessionUsageTables,
  SESSION_USAGE_TABLES,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableExists, tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { chunkItems } from "../utils/chunk-items.js";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "./kysely-sync.js";
import {
  boundedUsageCacheColumn,
  usageCacheJsonText,
  UsageMemoryLimitError,
} from "./session-cost-usage-expressions.js";
import {
  LEGACY_USAGE_COST_PARTITION_SCOPE,
  USAGE_COST_PARTITION_SCOPE,
  usageCostPartitionKey,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import {
  deleteSessionCostUsagePartitionsInDatabase,
  deleteSessionUsageSourcesInDatabase,
  pruneSessionCostUsagePartitionsInDatabase,
  writeSessionUsageRowsInDatabase,
} from "./session-cost-usage-partitions.worker.js";
import { USAGE_COST_QUARTER_SCOPE } from "./session-cost-usage-quarters.js";
import {
  decodeUsageCostRollupEnvelope,
  readUsageCostDeferredMetadata,
  USAGE_COST_ROLLUP_FACTS_PREFIXES,
  USAGE_COST_ROLLUP_SCOPE as ROLLUP_SCOPE,
  type UsageCostFreshnessCheckpoint,
} from "./session-cost-usage-rollup-codec.js";
import type { SessionUsageRows } from "./session-cost-usage-rows.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import { SQLITE_BYTE_PAGE_ROWS, takeSqliteBytePage } from "./sqlite-byte-page.js";
import { withSqliteDatabaseWriteScope } from "./sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "./sqlite-transaction.js";

const LEGACY_CACHE_SCOPE = "session-cost-usage";
const LEGACY_CACHE_KEY = "cache";
const RETIRED_ROLLUP_SCOPES = [
  "session-cost-usage-rollup-v1",
  "session-cost-usage-rollup-v2",
  LEGACY_USAGE_COST_PARTITION_SCOPE,
];
const ROLLUP_PRUNE_BATCH_SIZE = 32;

type AgentCacheDatabase = Pick<OpenClawAgentKyselyDatabase, "cache_entries"> & {
  session_usage_sources: {
    rollup_key: string;
    rollup_facts: string | null;
    rollup_updated_at: number;
  };
};

export type SessionCostUsageRollupRow = {
  key: string;
  updatedAt: number;
  valueJson: string;
  bodyBytes?: number;
};

type SessionCostUsageJson = string | Uint8Array;

export type SessionCostUsageRollupSnapshot = Omit<SessionCostUsageRollupRow, "valueJson"> & {
  valueJson: SessionCostUsageJson;
};

export type SessionCostUsageDeferredMetadata = {
  checkpoint: UsageCostFreshnessCheckpoint;
  scannedAt: number;
  sqliteGenerationHash?: string;
};

type RollupReadOptions = {
  includeBody?: boolean;
  throwIfCancelled?: () => void;
  budget?: {
    remainingBytes: number;
    deferredPaths: Set<string>;
    deferredMetadata: Map<string, SessionCostUsageDeferredMetadata>;
    metadataLimit: number;
    pricingFingerprint: string;
  };
};

export function readSessionCostUsageRollupRowsInDatabase(
  db: EngineConnection,
  filePaths: readonly string[] | undefined,
  options: RollupReadOptions & { includeBody: true },
): Array<SessionCostUsageRollupRow & { blob: Uint8Array | null }>;
export function readSessionCostUsageRollupRowsInDatabase(
  db: EngineConnection,
  filePaths?: readonly string[],
  options?: RollupReadOptions & { includeBody?: false },
): SessionCostUsageRollupRow[];
export function readSessionCostUsageRollupRowsInDatabase(
  db: EngineConnection,
  filePaths?: readonly string[],
  options?: RollupReadOptions,
): Array<SessionCostUsageRollupRow & { blob?: Uint8Array | null }> {
  const kysely = getNodeSqliteKysely<AgentCacheDatabase>(db);
  const batches = filePaths ? chunkItems([...new Set(filePaths)], 500) : [undefined];
  const result: Array<SessionCostUsageRollupRow & { blob?: Uint8Array | null }> = [];
  for (const keys of batches) {
    options?.throwIfCancelled?.();
    const budget = options?.budget;
    const query = kysely
      .selectFrom("cache_entries")
      .select(["key", "updated_at"])
      .select((eb) => [
        boundedUsageCacheColumn("value_json", budget).as("value_json"),
        (options?.includeBody ? boundedUsageCacheColumn("blob", budget) : eb.val(null)).as("blob"),
        eb.fn<number>("coalesce", [eb.fn<number>("length", ["blob"]), eb.val(0)]).as("body_bytes"),
        eb.fn<number>("octet_length", ["value_json"]).as("header_bytes"),
      ])
      .where("scope", "=", ROLLUP_SCOPE);
    for (const row of iterateSqliteQuerySync(db, keys ? query.where("key", "in", keys) : query)) {
      options?.throwIfCancelled?.();
      const headerBytes = 2 * (row.value_json?.length ?? 0);
      const bytes = headerBytes + row.body_bytes;
      const deferred =
        budget &&
        (row.header_bytes > 64 * 1024 ||
          (row.body_bytes > 0 && row.blob === null) ||
          bytes > budget.remainingBytes);
      if (deferred) {
        const envelope = row.value_json
          ? decodeUsageCostRollupEnvelope(row.value_json, budget.pricingFingerprint)
          : undefined;
        const invalidBody = envelope && envelope.body.storedBytes !== row.body_bytes;
        if (!invalidBody) {
          budget.deferredPaths.add(row.key);
        }
        if (row.value_json === null || headerBytes > budget.remainingBytes) {
          if (!invalidBody && envelope && budget.deferredMetadata.size < budget.metadataLimit) {
            const metadata = readUsageCostDeferredMetadata(envelope);
            if (metadata) {
              budget.deferredMetadata.set(row.key, metadata);
            }
          }
          continue;
        }
        budget.remainingBytes -= headerBytes;
      } else if (budget) {
        budget.remainingBytes -= bytes;
      }
      if (row.value_json !== null) {
        result.push({
          key: row.key,
          valueJson: row.value_json,
          updatedAt: row.updated_at,
          bodyBytes: row.body_bytes,
          ...(options?.includeBody ? { blob: deferred ? null : row.blob } : {}),
        });
      }
    }
  }
  return result;
}

export type UsageCostRollupPageScope = {
  key?: string;
  archive?: { prefix: string; currentKey: string };
  after?: string;
  first?: true;
  include?: (row: Pick<SessionCostUsageRollupRow, "key" | "updatedAt">) => boolean;
};

export function readSessionCostUsageRollupPageInDatabase(
  db: EngineConnection,
  { key, after, archive, first, include }: UsageCostRollupPageScope,
) {
  const limit = key !== undefined || first ? 1 : SQLITE_BYTE_PAGE_ROWS;
  return runSqliteReadSnapshotSync(db, () => {
    let query = getNodeSqliteKysely<AgentCacheDatabase>(db)
      .selectFrom("cache_entries")
      .select(["key", "updated_at as updatedAt"])
      .select((eb) =>
        /* kysely-allow-raw: Charge worst-case JS string bytes before reading rollup headers. */
        sql<number>`2 * (octet_length(${eb.ref("key")}) + octet_length(${eb.ref("value_json")}))`.as(
          "bytes",
        ),
      )
      .where("scope", "=", ROLLUP_SCOPE)
      .where("value_json", "is not", null)
      .orderBy("key")
      .limit(limit);
    if (key !== undefined) {
      query = query.where("key", "=", key);
    }
    if (after !== undefined) {
      query = query.where("key", ">", after);
    }
    if (archive) {
      query = query
        .where("key", ">=", archive.prefix)
        .where("key", "<", archive.prefix.slice(0, -1) + ".")
        .where("key", "!=", archive.currentKey);
    }
    const identities = executeSqliteQuerySync(db, query).rows;
    const { rows, deferred } = takeSqliteBytePage(
      include ? identities.filter(include) : identities,
      () => new UsageMemoryLimitError(),
    );
    return {
      rows: readSessionCostUsageRollupRowsInDatabase(
        db,
        rows.map((row) => row.key),
      ),
      nextKey: (deferred ? rows : identities.length === limit ? identities : []).at(-1)?.key,
    };
  });
}

export function writeSessionCostUsageRollupsInDatabase(
  db: EngineConnection,
  params: {
    rollupId: string;
    valueJson: Uint8Array;
    blob: Uint8Array | null;
    updatedAt: number;
    partitions?: UsageCostPartition[];
    removedDates?: string[];
    replacePartitions?: boolean;
    usage?: { pricingFingerprint: string; facts: string; untimestamped: SessionUsageRows };
    recount?: true;
  }[],
): boolean {
  return withSqliteDatabaseWriteScope(db, [ROLLUP_SCOPE], () => {
    const kysely = getNodeSqliteKysely<AgentCacheDatabase>(db);
    writeSessionUsageRowsInDatabase(
      db,
      params.flatMap((row) =>
        row.usage
          ? [
              {
                rollupId: row.rollupId,
                pricingFingerprint: row.usage.pricingFingerprint,
                facts: row.usage.facts,
                updatedAt: row.updatedAt,
                months: (row.partitions ?? []).flatMap((partition) =>
                  partition.rows ? [{ date: partition.date, rows: partition.rows }] : [],
                ),
                removedDates: row.removedDates,
                replace: row.replacePartitions === true,
                untimestamped: row.usage.untimestamped,
                ...(row.recount ? { recount: row.recount } : {}),
              },
            ]
          : [],
      ),
    );
    if (
      !isPostgresSqlConnection(db) &&
      hasSessionUsageTables(db) &&
      params.length > 0 &&
      params.every((row) => row.usage !== undefined)
    ) {
      return true;
    }
    if (params.some((row) => row.partitions || row.removedDates || row.replacePartitions)) {
      deleteSessionCostUsagePartitionsInDatabase(db, params);
    }
    const rows = params.flatMap((row) => [
      {
        scope: ROLLUP_SCOPE,
        key: row.rollupId,
        value_json: usageCacheJsonText(row.valueJson),
        blob: row.blob,
        expires_at: null,
        updated_at: row.updatedAt,
      },
      ...(row.partitions ?? []).flatMap((partition) => {
        const key = usageCostPartitionKey(row.rollupId, partition.date);
        const stored = {
          scope: USAGE_COST_PARTITION_SCOPE,
          key,
          value_json: partition.valueJson,
          blob: partition.blob,
          expires_at: null,
          updated_at: row.updatedAt,
        };
        return partition.quarters
          ? [
              stored,
              {
                ...stored,
                scope: USAGE_COST_QUARTER_SCOPE,
                value_json: partition.quarters.valueJson,
                blob: partition.quarters.blob,
              },
            ]
          : [stored];
      }),
    ]);
    for (const batch of chunkItems(rows, 100)) {
      executeSqliteQuerySync(
        db,
        kysely
          .insertInto("cache_entries")
          .values(batch)
          .onConflict((conflict) =>
            conflict.columns(["scope", "key"]).doUpdateSet((eb) => ({
              value_json: eb.ref("excluded.value_json"),
              blob: eb.ref("excluded.blob"),
              expires_at: eb.ref("excluded.expires_at"),
              updated_at: eb.ref("excluded.updated_at"),
            })),
          ),
      );
    }
    return true;
  });
}

export function readSessionCostUsageRollupBodyInDatabase(
  db: EngineConnection,
  key: string,
): { blob: Uint8Array | null } | undefined {
  return executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<AgentCacheDatabase>(db)
      .selectFrom("cache_entries")
      .select("blob")
      .where("scope", "=", ROLLUP_SCOPE)
      .where("key", "=", key),
  ).rows[0];
}

function refreshUsagePruneEstimates(
  db: DatabaseSync,
  tables: readonly (keyof UsageTablesDatabase)[],
): void {
  if (!tableExists(db, "sqlite_stat1")) {
    return;
  }
  const kysely = getNodeSqliteKysely<
    UsageTablesDatabase & { sqlite_stat1: { tbl: string; stat: string } }
  >(db);
  const estimates = executeSqliteQuerySync(
    db,
    kysely
      .selectFrom("sqlite_stat1")
      .select("tbl")
      .where("tbl", "in", tables)
      .groupBy("tbl")
      .having((eb) => eb.fn.max(eb.cast<number>("stat", "integer")), "=", 1),
  ).rows;
  const sample = 1000;
  const grown = tables.filter(
    (table) =>
      estimates.some((row) => row.tbl === table) &&
      executeSqliteQuerySync(
        db,
        kysely
          .selectFrom(table)
          .select(sql.lit(1).as("present"))
          .limit(1)
          .offset(sample - 1),
      ).rows.length > 0,
  );
  if (grown.length === 0) {
    return;
  }
  const limit = Number(db.prepare("PRAGMA analysis_limit").get()?.analysis_limit); // sqlite-allow-raw: connection-local planner budget
  if (!Number.isSafeInteger(limit) || limit < 0) {
    return;
  }
  const bound = limit === 0 || limit > sample;
  try {
    if (bound) {
      db.exec(`PRAGMA analysis_limit=${sample}`); // sqlite-allow-raw: bound SQLite analysis
    }
    for (const table of grown) {
      db.exec(`ANALYZE main."${table}"`); // sqlite-allow-raw: usage tables selected by the prune owner
    }
  } finally {
    if (bound) {
      db.exec(`PRAGMA analysis_limit=${limit}`); // sqlite-allow-raw: restore the prior planner budget
    }
  }
}

export function pruneSessionCostUsageRollupsInDatabase(
  db: EngineConnection,
  existing: readonly SessionCostUsageRollupSnapshot[],
): void {
  return withSqliteDatabaseWriteScope(db, [ROLLUP_SCOPE], () => {
    if (!isPostgresSqlConnection(db) && hasSessionUsageTables(db)) {
      const jsonlKeys = existing
        .map((row) => row.key)
        .filter((key) => !parseSqliteSessionFileMarker(key));
      if (jsonlKeys.length > 0) {
        refreshUsagePruneEstimates(db, SESSION_USAGE_TABLES);
        deleteSessionUsageSourcesInDatabase(db, jsonlKeys);
      }
      return;
    }
    const kysely = getNodeSqliteKysely<AgentCacheDatabase>(db);
    if (existing.length > 0) {
      if (!isPostgresSqlConnection(db)) {
        refreshUsagePruneEstimates(db, ["cache_entries"]);
      }
      pruneSessionCostUsagePartitionsInDatabase(db, existing);
    }
    for (const batch of chunkItems(existing, ROLLUP_PRUNE_BATCH_SIZE)) {
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("cache_entries")
          .where("scope", "=", ROLLUP_SCOPE)
          .where(
            "key",
            "in",
            batch.map((row) => row.key),
          )
          .where((eb) =>
            eb.or(
              batch.map((row) =>
                eb.and([
                  eb("key", "=", row.key),
                  eb("value_json", "=", usageCacheJsonText(row.valueJson)),
                  eb("updated_at", "=", row.updatedAt),
                ]),
              ),
            ),
          ),
      );
    }
  });
}

function isRetiredSessionCostUsageCacheEntry(
  sqlite: boolean,
  eb: ExpressionBuilder<AgentCacheDatabase, "cache_entries">,
) {
  const base = [
    eb.and([eb("scope", "=", LEGACY_CACHE_SCOPE), eb("key", "=", LEGACY_CACHE_KEY)]),
    eb("scope", "in", RETIRED_ROLLUP_SCOPES),
  ];
  if (!sqlite) {
    return eb.or(base);
  }
  const keyLen = eb.fn<number>("length", [eb.ref("cache_entries.key")]);
  const keyPrefix = eb.fn<string>("substr", [
    eb.ref("cache_entries.key"),
    eb.val(1),
    eb(keyLen, "-", eb.val(11)),
  ]);
  const hasValidReplacement = (
    sub: ExpressionBuilder<
      AgentCacheDatabase & { s: AgentCacheDatabase["session_usage_sources"] },
      "cache_entries" | "s"
    >,
  ) =>
    sub.and([
      sub("s.rollup_updated_at", ">=", sub.ref("cache_entries.updated_at")),
      sub(
        sub.fn<string>("substr", [
          "s.rollup_facts",
          sub.val(1),
          sub.val(USAGE_COST_ROLLUP_FACTS_PREFIXES[0].length),
        ]),
        "in",
        [...USAGE_COST_ROLLUP_FACTS_PREFIXES],
      ),
    ]);
  return eb.or([
    ...base,
    eb.and([
      eb("scope", "=", USAGE_COST_QUARTER_SCOPE),
      eb(
        eb.fn<string>("substr", [
          eb.ref("cache_entries.key"),
          eb(keyLen, "-", eb.val(10)),
          eb.val(1),
        ]),
        "=",
        ":",
      ),
      eb(eb.fn<number>("json_valid", [keyPrefix]), "=", 1),
      eb.exists(
        eb
          .selectFrom("session_usage_sources as s")
          .select("s.rollup_key")
          .where("s.rollup_key", "=", eb.fn<string>("json_extract", [keyPrefix, eb.val("$")]))
          .where(hasValidReplacement),
      ),
    ]),
  ]);
}

function canRetireMigratedSqliteUsageCache(db: EngineConnection): boolean {
  return (
    !isPostgresSqlConnection(db) &&
    hasSessionUsageTables(db) &&
    tableHasColumn(db, "session_usage_sources", "rollup_facts")
  );
}

export function hasRetiredSessionCostUsageCacheEntriesInDatabase(db: EngineConnection): boolean {
  const kysely = getNodeSqliteKysely<AgentCacheDatabase>(db);
  const sqlite = canRetireMigratedSqliteUsageCache(db);
  return (
    executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("cache_entries")
        .select("key")
        .where((eb) => isRetiredSessionCostUsageCacheEntry(sqlite, eb))
        .limit(1),
    ).rows.length > 0
  );
}

export function retireLegacySessionCostUsageCacheInDatabase(db: EngineConnection): void {
  const sqlite = canRetireMigratedSqliteUsageCache(db);
  return withSqliteDatabaseWriteScope(db, [], () => {
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<AgentCacheDatabase>(db)
        .deleteFrom("cache_entries")
        .where((eb) => isRetiredSessionCostUsageCacheEntry(sqlite, eb)),
    );
  });
}
