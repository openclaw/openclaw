import { isMainThread } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expressionBuilder, sql, type ExpressionBuilder } from "kysely";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { bindSessionUsageSourceFacts } from "../config/sessions/session-accessor.sqlite-session-row.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  ensureSessionUsageTables,
  hasSessionUsageIndex,
  hasSessionUsageTables,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { chunkItems } from "../utils/chunk-items.js";
import { engineIndexHint } from "./database-engine/index-hint.js";
import { jsonFirstStringValue } from "./database-engine/json-values.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  sqliteStringSet,
  sqliteStringSetEntries,
} from "./kysely-sync.js";
import {
  boundedUsageCacheColumn,
  boundedUsagePayload,
  USAGE_CACHE_READ_BYTES,
  usageCacheJsonText,
} from "./session-cost-usage-expressions.js";
import {
  USAGE_COST_PARTITION_SCOPE,
  readUsageCostPartitionKey,
  usageCostPartitionKey,
  type UsageCostPartition,
} from "./session-cost-usage-partitions.js";
import { QUARTER_MS, USAGE_COST_QUARTER_SCOPE } from "./session-cost-usage-quarters.js";
import {
  decodeUsageCostRollupFacts,
  parseUsageCostRollupFacts,
  readUsageCostDeferredMetadata,
  USAGE_COST_ROLLUP_FACTS_PREFIXES,
  USAGE_COST_ROLLUP_SCOPE,
  USAGE_COST_UNPRICED_FINGERPRINT,
  usageCostRollupFactColumns,
  type UsageCostFreshnessCheckpoint,
  type UsageCostRollupFacts,
} from "./session-cost-usage-rollup-codec.js";
import type { SessionUsageRollupContribution } from "./session-cost-usage-rollup.js";
import {
  MESSAGE_COLUMNS,
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type SessionUsageRows,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import {
  priceCountedUsageInTransaction,
  repairTranscriptUsageTailInTransaction,
  UNPRICED_ROWS_FINGERPRINT,
} from "./session-cost-usage-write-through.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;

function sourceFactColumns(rollupKey: string, facts: string | null, updatedAt: number) {
  const columns = usageCostRollupFactColumns(facts, updatedAt);
  return {
    facts_updated_at: columns ? updatedAt : null,
    session_id: parseSqliteSessionFileMarker(rollupKey)?.sessionId ?? null,
    checkpoint_mtime_ms: columns?.checkpointMtimeMs ?? null,
    checkpoint_generation: columns?.checkpointGeneration ?? null,
    applied_seq: columns?.appliedSeq ?? null,
    timed: columns?.timed ?? null,
    scanned_at: columns?.scannedAt ?? null,
  };
}

function fillSessionUsageSourceFacts(db: EngineConnection, sourceIds?: readonly number[]) {
  const kysely = getNodeSqliteKysely<
    UsageTablesDatabase & Pick<DB, "session_windows" | "session_nodes">
  >(db);
  for (const ids of sourceIds ? chunkItems(sourceIds, 500) : [undefined]) {
    for (let after = 0; ;) {
      const rows = executeSqliteQuerySync(
        db,
        kysely
          .selectFrom("session_usage_sources as source")
          .innerJoin("session_windows as window", "window.session_id", "source.session_id")
          .innerJoin("session_nodes as node", "node.session_key", "window.session_key")
          .select(["source.source_id", "node.session_key", "node.entry_json"])
          .where("node.entry_valid", "=", 1)
          .where("source.family_key", "is", null)
          .where("source.source_id", ">", after)
          .$if(ids !== undefined, (query) => query.where("source.source_id", "in", ids!))
          .orderBy("source.source_id")
          .limit(500),
      ).rows;
      for (const row of rows) {
        let entry: unknown;
        try {
          entry = JSON.parse(row.entry_json);
        } catch {
          continue;
        }
        if (isRecord(entry)) {
          const facts = bindSessionUsageSourceFacts(
            row.session_key,
            // SAFETY: the binder normalizes every field it reads from the stored entry.
            entry as Parameters<typeof bindSessionUsageSourceFacts>[1],
          );
          executeSqliteQuerySync(
            db,
            kysely
              .updateTable("session_usage_sources")
              .set(facts)
              .where("source_id", "=", row.source_id),
          );
        }
      }
      if (rows.length < 500) {
        break;
      }
      after = rows.at(-1)!.source_id;
    }
  }
}

const PARTITION_SCOPES = [USAGE_COST_PARTITION_SCOPE, USAGE_COST_QUARTER_SCOPE];
const USAGE_ROW_TABLES = [
  "session_usage_tools",
  "session_usage_models",
  "session_usage_quarters",
] as const;

function usageMonthRange(date: string): [number, number] {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7)) - 1;
  return [Date.UTC(year, month, 1), Date.UTC(year, month + 1, 1)];
}

export type SessionUsageRowsWrite = {
  rollupId: string;
  pricingFingerprint: string;
  updatedAt: number;
  facts: string;
  months: ReadonlyArray<{ date: string; rows: SessionUsageRows }>;
  removedDates?: readonly string[];
  replace: boolean;
  untimestamped: SessionUsageRows;
  recount?: true;
  tailCosts?: SessionUsageRollupContribution[];
};

export function writeSessionUsageRowsInDatabase(
  db: EngineConnection,
  params: readonly SessionUsageRowsWrite[],
): void {
  const tables = params.length === 0 ? false : ensureSessionUsageTables(db);
  if (!tables) {
    return;
  }
  assertUsagePartitionWorker();
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  if (tables.factsAdded) {
    const stored = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_sources")
        .select(["source_id", "rollup_key", "rollup_facts", "rollup_updated_at"]),
    ).rows;
    for (const row of stored) {
      executeSqliteQuerySync(
        db,
        kysely
          .updateTable("session_usage_sources")
          .set(sourceFactColumns(row.rollup_key, row.rollup_facts, row.rollup_updated_at))
          .where("source_id", "=", row.source_id),
      );
    }
    fillSessionUsageSourceFacts(db);
  }
  const sourceIds: number[] = [];
  for (const write of params) {
    const factColumns = sourceFactColumns(write.rollupId, write.facts, write.updatedAt);
    const stored = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_sources")
        .select(["applied_seq", "checkpoint_generation", "pricing_fingerprint", "rollup_facts"])
        .where("rollup_key", "=", write.rollupId),
    ).rows[0];
    const unpricedTail =
      stored?.pricing_fingerprint === UNPRICED_ROWS_FINGERPRINT &&
      stored.applied_seq === factColumns.applied_seq
        ? write.tailCosts
        : undefined;
    const ownedAppliedSeq =
      !write.recount &&
      stored?.applied_seq != null &&
      factColumns.applied_seq !== null &&
      stored.applied_seq >= factColumns.applied_seq &&
      stored.checkpoint_generation === factColumns.checkpoint_generation &&
      (unpricedTail || stored.pricing_fingerprint === write.pricingFingerprint) &&
      USAGE_COST_ROLLUP_FACTS_PREFIXES.some((prefix) => stored.rollup_facts?.startsWith(prefix))
        ? stored.applied_seq
        : undefined;
    if (ownedAppliedSeq !== undefined) {
      factColumns.applied_seq = ownedAppliedSeq;
    } else if (write.tailCosts) {
      continue;
    }
    const sourceId = executeSqliteQuerySync(
      db,
      kysely
        .insertInto("session_usage_sources")
        .values({
          rollup_key: write.rollupId,
          pricing_fingerprint: write.pricingFingerprint,
          rollup_updated_at: write.updatedAt,
          rollup_facts: write.facts,
          ...factColumns,
        })
        .onConflict((conflict) =>
          conflict.column("rollup_key").doUpdateSet((eb) => ({
            pricing_fingerprint: eb.ref("excluded.pricing_fingerprint"),
            rollup_updated_at: eb.ref("excluded.rollup_updated_at"),
            rollup_facts: eb.ref("excluded.rollup_facts"),
            facts_updated_at: eb.ref("excluded.facts_updated_at"),
            session_id: eb.ref("excluded.session_id"),
            checkpoint_mtime_ms: eb.ref("excluded.checkpoint_mtime_ms"),
            checkpoint_generation: eb.ref("excluded.checkpoint_generation"),
            applied_seq: eb.ref("excluded.applied_seq"),
            timed: eb.ref("excluded.timed"),
            scanned_at: eb.ref("excluded.scanned_at"),
          })),
        )
        .returning("source_id"),
    ).rows[0]!.source_id;
    sourceIds.push(sourceId);
    if (ownedAppliedSeq !== undefined) {
      priceCountedUsageInTransaction(db, sourceId, unpricedTail ?? []);
      repairTranscriptUsageTailInTransaction(db, sourceId);
      continue;
    }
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
    if (factColumns.applied_seq !== null) {
      repairTranscriptUsageTailInTransaction(db, sourceId);
    }
  }
  fillSessionUsageSourceFacts(db, sourceIds);
}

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

export function readBehindSessionUsageSourcesPageInDatabase(
  db: EngineConnection,
  after: number,
  limit: number,
): { rebuild: string[]; tails: SessionUsageRowsWrite[]; next?: number } {
  const rebuild: string[] = [];
  const tails: SessionUsageRowsWrite[] = [];
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "applied_seq")
  ) {
    return { rebuild, tails };
  }
  const kysely = getNodeSqliteKysely<
    UsageTablesDatabase &
      Pick<DB, "session_windows" | "transcript_rewrite_watermarks" | "transcript_events">
  >(db);
  const query = kysely
    .selectFrom("session_usage_sources as s")
    .innerJoin("session_windows as w", "w.session_id", "s.session_id")
    .leftJoin("transcript_rewrite_watermarks as rw", "rw.session_id", "s.session_id")
    .select((eb) => [
      "s.source_id",
      "s.rollup_key",
      "s.rollup_facts",
      "s.rollup_updated_at",
      "s.pricing_fingerprint",
      "s.applied_seq",
      eb("s.checkpoint_generation", "is", eb.ref("rw.generation")).as("current"),
    ])
    .where("s.source_id", ">", after)
    .where("s.rollup_key", "like", "sqlite:%")
    .where((eb) =>
      eb.or([
        eb("s.checkpoint_generation", "is not", eb.ref("rw.generation")),
        eb("s.applied_seq", "is", null),
        eb.and([
          eb("w.transcript_updated_at", ">", eb.fn.coalesce("s.scanned_at", eb.val(0))),
          eb(
            "s.applied_seq",
            "<",
            eb
              .selectFrom("transcript_events as e")
              .select((inner) => inner.fn.max("e.seq").as("seq"))
              .whereRef("e.session_id", "=", "s.session_id"),
          ),
        ]),
      ]),
    );
  const empty = { quarters: [], models: [], tools: [] };
  const rows = executeSqliteQuerySync(db, query.orderBy("s.source_id").limit(limit)).rows;
  for (const row of rows) {
    if (row.current && row.applied_seq !== null && row.rollup_facts !== null) {
      tails.push({
        rollupId: row.rollup_key,
        pricingFingerprint: row.pricing_fingerprint,
        updatedAt: row.rollup_updated_at,
        facts: row.rollup_facts,
        months: [],
        replace: false,
        untimestamped: empty,
      });
    } else {
      rebuild.push(row.rollup_key);
    }
  }
  return { rebuild, tails, next: rows.length === limit ? rows.at(-1)?.source_id : undefined };
}

export type SessionUsageSourceState = {
  rollupKey: string;
  rollupUpdatedAt: number;
  scannedAt: number;
  mutationMs: number;
  state: "fresh" | "stale" | "pending";
};

export function readSessionUsageSourceStatesInDatabase(
  db: EngineConnection,
  params: { pricingFingerprint: string; requested: number },
): SessionUsageSourceState[] | undefined {
  if (
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "facts_updated_at")
  ) {
    return undefined;
  }
  const kysely = getNodeSqliteKysely<
    UsageTablesDatabase & Pick<DB, "session_windows" | "transcript_rewrite_watermarks">
  >(db);
  const stored = executeSqliteQuerySync(
    db,
    kysely.selectFrom("session_usage_sources").select((eb) => eb.fn.countAll<number>().as("count")),
  ).rows[0]?.count;
  if (params.requested * 4 < (stored ?? 0)) {
    return undefined;
  }
  const { pricingFingerprint } = params;
  const query = kysely
    .selectFrom("session_usage_sources as source")
    .leftJoin("session_windows as window", "window.session_id", "source.session_id")
    .leftJoin("transcript_rewrite_watermarks as rewrite", "rewrite.session_id", "source.session_id")
    .select((eb) => [
      "source.rollup_key",
      "source.rollup_updated_at",
      eb.fn.coalesce("source.scanned_at", eb.val(0)).as("scanned_at"),
      eb.fn.coalesce("window.transcript_updated_at", eb.val(0)).as("mutation_ms"),
      eb
        .case()
        .when(
          eb.or([
            eb("window.session_id", "is", null),
            eb("source.checkpoint_generation", "is not", eb.ref("rewrite.generation")),
          ]),
        )
        .then(eb.val(2))
        .when(
          eb.and([
            eb("source.timed", "=", 1),
            eb(
              "source.checkpoint_mtime_ms",
              ">=",
              eb.fn.coalesce("window.transcript_updated_at", eb.val(0)),
            ),
          ]),
        )
        .then(eb.val(0))
        .else(eb.val(1))
        .end()
        .as("state"),
    ])
    .whereRef("source.facts_updated_at", "=", "source.rollup_updated_at")
    .where(
      (eb) =>
        eb.fn<string>("substr", [
          "source.rollup_facts",
          eb.val(1),
          eb.val(USAGE_COST_ROLLUP_FACTS_PREFIXES[0].length),
        ]),
      "in",
      USAGE_COST_ROLLUP_FACTS_PREFIXES,
    )
    .where("source.session_id", "is not", null)
    .where("source.checkpoint_mtime_ms", "is not", null)
    .where("source.pricing_fingerprint", "in", [
      pricingFingerprint,
      USAGE_COST_UNPRICED_FINGERPRINT,
    ]);
  const states = ["fresh", "stale", "pending"] as const;
  return executeSqliteQuerySync(db, query).rows.map((row) => ({
    rollupKey: row.rollup_key,
    rollupUpdatedAt: row.rollup_updated_at,
    scannedAt: row.scanned_at,
    mutationMs: row.mutation_ms,
    state: states[row.state]!,
  }));
}

export type SessionUsageGroupedRows = {
  quarters: Array<SessionUsageRows["quarters"][number]>;
  models: Array<SessionUsageRows["models"][number]>;
  tools: Array<SessionUsageRows["tools"][number]>;
};

const QUARTER_SUMS = [
  ...TOTAL_COLUMNS,
  ...MESSAGE_COLUMNS,
  "latency_count",
  "latency_sum",
  "timed_ms",
  "timed_tokens",
  "timed_cost",
] as const;

export function readSessionUsageGroupedRowsInDatabase(
  db: EngineConnection,
  params: {
    sources: SessionUsageSourceSelection;
    startMs: number;
    endMs: number;
  },
): Omit<SessionUsageGroupedRows, "tools"> {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const filter = "include" in params.sources ? "in" : "not in";
  const sourceIds = "include" in params.sources ? params.sources.include : params.sources.exclude;
  const ids =
    filter === "in" || sourceIds.length > 0
      ? kysely
          .selectFrom(
            sqliteStringSetEntries(encodeSqliteStringSet(sourceIds.map(String))).as("ids"),
          )
          .select((eb) => eb.cast<number>("value", "integer").as("source_id"))
      : undefined;
  type Rows = "session_usage_quarters" | "session_usage_models";
  const selected = (eb: ExpressionBuilder<UsageTablesDatabase, Rows>) =>
    eb.and([
      eb("quarter_time", ">=", params.startMs),
      eb("quarter_time", "<=", params.endMs),
      ...(ids ? [eb("source_id", filter, ids)] : []),
    ]);
  const range = kysely.selectFrom("session_usage_quarters");
  const outside = (operator: "<" | ">", bound: number) =>
    executeSqliteQuerySync(
      db,
      range.select("quarter_time").where("quarter_time", operator, bound).limit(1),
    ).rows.length > 0;
  const seekSources =
    filter !== "in" &&
    !hasSessionUsageIndex(db, "session_usage_models_by_time") &&
    (outside("<", params.startMs) || outside(">", params.endMs));
  return {
    quarters: executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_quarters")
        .select((eb) => [
          "quarter_time",
          ...QUARTER_SUMS.map((column) => eb.fn.sum<number>(column).as(column)),
          eb.fn.min<number>("first_offset_ms").as("first_offset_ms"),
          eb.fn.max<number>("last_offset_ms").as("last_offset_ms"),
          eb.fn
            .coalesce(
              eb.fn.min<number>(
                eb.case().when("latency_count", ">", 0).then(eb.ref("latency_min")).end(),
              ),
              eb.val(0),
            )
            .as("latency_min"),
          eb.fn.max<number>("latency_max").as("latency_max"),
          eb.fn.max<number>("latency_p95").as("latency_p95"),
        ])
        .where(selected)
        .groupBy("quarter_time"),
    ).rows,
    models: executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_models")
        .select((eb) => [
          "quarter_time",
          "provider",
          "model",
          eb.fn.sum<number>("calls").as("calls"),
          ...TOTAL_COLUMNS.map((column) => eb.fn.sum<number>(column).as(column)),
        ])
        .where(selected)
        .$if(seekSources, (query) =>
          query.where("source_id", "in", range.select("source_id").distinct().where(selected)),
        )
        .groupBy(["quarter_time", "provider", "model"]),
    ).rows,
  };
}

export function readSessionUsageSourcesInDatabase(
  db: EngineConnection,
): Map<string, { sourceId: number; updatedAt: number; facts: string | null }> {
  const sources = new Map<string, { sourceId: number; updatedAt: number; facts: string | null }>();
  if (!hasSessionUsageTables(db)) {
    return sources;
  }
  const withFacts = tableHasColumn(db, "session_usage_sources", "rollup_facts");
  const query = getNodeSqliteKysely<UsageTablesDatabase>(db)
    .selectFrom("session_usage_sources")
    .select(["source_id", "rollup_key", "rollup_updated_at"])
    .select((eb) => (withFacts ? eb.ref("rollup_facts") : eb.val(null)).as("rollup_facts"));
  for (const row of iterateSqliteQuerySync(db, query)) {
    sources.set(row.rollup_key, {
      sourceId: row.source_id,
      updatedAt: row.rollup_updated_at,
      facts: row.rollup_facts,
    });
  }
  return sources;
}

export type SessionUsageSourceSelection =
  | { include: readonly number[] }
  | { exclude: readonly number[] };

function selectionFilter(sources: SessionUsageSourceSelection) {
  if ("include" in sources) {
    return { op: "in" as const, ids: sqliteStringSet(sources.include.map(String)) };
  }
  return sources.exclude.length > 0
    ? { op: "not in" as const, ids: sqliteStringSet(sources.exclude.map(String)) }
    : undefined;
}

type UsageQuarterTotals = UsageTotalsColumns & { quarter_time: number };

export function readSessionUsageQuarterTotalsInDatabase(
  db: EngineConnection,
  params: { sources: SessionUsageSourceSelection; startMs: number; endMs: number },
): UsageQuarterTotals[] {
  const filter = selectionFilter(params.sources);
  const query = getNodeSqliteKysely<UsageTablesDatabase>(db)
    .selectFrom("session_usage_quarters")
    .select("quarter_time")
    .select((eb) => TOTAL_COLUMNS.map((column) => eb.fn.sum<number>(column).as(column)))
    .where("quarter_time", ">=", 0)
    .$if(Number.isFinite(params.startMs), (current) =>
      current.where("quarter_time", ">", params.startMs - QUARTER_MS),
    )
    .$if(Number.isFinite(params.endMs), (current) =>
      current.where("quarter_time", "<=", params.endMs),
    )
    .$if(filter !== undefined, (current) =>
      current.where((eb) => eb(eb.cast<string>("source_id", "text"), filter!.op, filter!.ids)),
    )
    .groupBy("quarter_time");
  return executeSqliteQuerySync(db, query).rows;
}

export function readSessionUsageSourceQuartersInDatabase(
  db: EngineConnection,
  quarterTimes: readonly number[],
): Array<
  UsageQuarterTotals & { source_id: number; first_offset_ms: number; last_offset_ms: number }
> {
  const query = getNodeSqliteKysely<UsageTablesDatabase>(db)
    .selectFrom("session_usage_quarters")
    .select(["source_id", "quarter_time", "first_offset_ms", "last_offset_ms", ...TOTAL_COLUMNS])
    .where("quarter_time", "in", quarterTimes);
  return executeSqliteQuerySync(db, query).rows;
}

export function readSessionUsageMissingCostInDatabase(
  db: EngineConnection,
  params: { sources: SessionUsageSourceSelection; startMs: number; endMs: number },
): Array<{ quarter_time: number; provider: string; model: string; missing: number }> {
  const filter = selectionFilter(params.sources);
  const query = getNodeSqliteKysely<UsageTablesDatabase>(db)
    .selectFrom("session_usage_models")
    .select(["quarter_time", "provider", "model"])
    .select((eb) => eb.fn.sum<number>("missing_cost_entries").as("missing"))
    .where("missing_cost_entries", ">", 0)
    .where("quarter_time", ">=", 0)
    .$if(Number.isFinite(params.startMs), (current) =>
      current.where("quarter_time", ">", params.startMs - QUARTER_MS),
    )
    .$if(Number.isFinite(params.endMs), (current) =>
      current.where("quarter_time", "<=", params.endMs),
    )
    .$if(filter !== undefined, (current) =>
      current.where((eb) => eb(eb.cast<string>("source_id", "text"), filter!.op, filter!.ids)),
    )
    .groupBy(["quarter_time", "provider", "model"]);
  return executeSqliteQuerySync(db, query).rows;
}

export function readSessionUsageSourceMissingCostInDatabase(
  db: EngineConnection,
  quarterTimes: readonly number[],
): Array<{
  source_id: number;
  quarter_time: number;
  provider: string;
  model: string;
  missing: number;
}> {
  const query = getNodeSqliteKysely<UsageTablesDatabase>(db)
    .selectFrom("session_usage_models")
    .select(["source_id", "quarter_time", "provider", "model"])
    .select("missing_cost_entries as missing")
    .where("missing_cost_entries", ">", 0)
    .where("quarter_time", "in", quarterTimes);
  return executeSqliteQuerySync(db, query).rows;
}

export type SessionUsageSourceRowsEntry = {
  rollupKey: string;
  updatedAt: number;
  facts?: UsageCostRollupFacts;
  appliedAt?: number;
  rows: SessionUsageRows;
};

export function usageSourceHasStalePricing(
  db: EngineConnection,
  source: "s" | "session_usage_sources",
  pricingFingerprint: string | undefined,
) {
  const eb = expressionBuilder<
    Record<typeof source, UsageTablesDatabase["session_usage_sources"]>,
    typeof source
  >();
  if (pricingFingerprint === undefined) {
    return eb.lit(false);
  }
  const fingerprint = eb.ref(`${source}.pricing_fingerprint`);
  const facts = eb.ref(`${source}.rollup_facts`);
  const prior = jsonFirstStringValue(db, facts.$notNull(), ["pricingFingerprint"]);
  const accepted = [pricingFingerprint, USAGE_COST_UNPRICED_FINGERPRINT];
  return eb
    .case()
    .when(fingerprint, "!=", UNPRICED_ROWS_FINGERPRINT)
    .then(eb(fingerprint, "not in", accepted))
    .when(facts, "is", null)
    .then(false)
    .when(prior, "in", accepted)
    .then(false)
    .else(true)
    .end();
}

export function readSessionUsageSourceRowsInDatabase(
  db: EngineConnection,
  params: {
    rollupKeys: readonly string[];
    pricingFingerprint: string;
    pendingPricing?: Set<string>;
    startMs?: number;
    endMs?: number;
    includeUntimestamped?: boolean;
    budget?: {
      remainingBytes: number;
      deferredPaths: Set<string>;
      deferredMetadata: Map<
        string,
        {
          checkpoint: UsageCostFreshnessCheckpoint;
          scannedAt: number;
          sqliteGenerationHash?: string;
        }
      >;
    };
    throwIfCancelled?: () => void;
  },
): Map<string, SessionUsageSourceRowsEntry> {
  const result = new Map<string, SessionUsageSourceRowsEntry>();
  if (
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "rollup_facts") ||
    params.rollupKeys.length === 0
  ) {
    return result;
  }
  const { budget, throwIfCancelled } = params;
  const deferSource = (sourceId: number | undefined, key: string, facts?: UsageCostRollupFacts) => {
    if (!budget) {
      return;
    }
    budget.deferredPaths.add(key);
    const deferred = facts && readUsageCostDeferredMetadata(facts);
    if (deferred) {
      budget.deferredMetadata.set(key, deferred);
    }
    if (sourceId !== undefined) {
      bySourceId.delete(sourceId);
    }
    result.delete(key);
  };
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const hasStart = params.startMs !== undefined && Number.isFinite(params.startMs);
  const hasEnd = params.endMs !== undefined && Number.isFinite(params.endMs);
  const quarterFloor = hasStart ? Math.floor(params.startMs! / QUARTER_MS) * QUARTER_MS : undefined;
  const inRange = (() => {
    const eb = expressionBuilder<UsageTablesDatabase, (typeof USAGE_ROW_TABLES)[number]>();
    const timed = [
      ...(quarterFloor !== undefined ? [eb("quarter_time", ">=", quarterFloor)] : []),
      ...(hasEnd ? [eb("quarter_time", "<=", params.endMs!)] : []),
    ];
    if (timed.length === 0) {
      return undefined;
    }
    const timedExpr = timed.length === 1 ? timed[0]! : eb.and(timed);
    if (params.includeUntimestamped === true) {
      return eb.or([eb("quarter_time", "=", UNTIMESTAMPED_USAGE_QUARTER), timedExpr]);
    }
    return eb.and([eb("quarter_time", ">=", 0), timedExpr]);
  })();
  const useApplied =
    !isPostgresSqlConnection(db) &&
    params.pendingPricing !== undefined &&
    tableHasColumn(db, "session_usage_sources", "checkpoint_generation") &&
    tableHasColumn(db, "session_usage_sources", "applied_seq");
  const sourceExpr = expressionBuilder<
    UsageTablesDatabase &
      Pick<DB, "session_windows" | "transcript_rewrite_watermarks" | "transcript_events">,
    "session_usage_sources"
  >();
  const quarters = sourceExpr
    .selectFrom("session_usage_quarters")
    .select("session_usage_quarters.source_id")
    .whereRef("session_usage_quarters.source_id", "=", "session_usage_sources.source_id")
    .$if(hasStart || hasEnd, (q) => q.where(inRange!));
  const pendingPricing = useApplied
    ? sourceExpr
        .case()
        .when(usageSourceHasStalePricing(db, "session_usage_sources", params.pricingFingerprint))
        .then(sourceExpr.exists(quarters))
        .when("pricing_fingerprint", "=", UNPRICED_ROWS_FINGERPRINT)
        .then(sourceExpr.exists(quarters.where("missing_cost_entries", ">", 0)))
        .else(false)
        .end()
    : sourceExpr.lit(false);
  const appliedAt = useApplied
    ? sourceExpr
        .selectFrom("session_windows as w")
        .leftJoin("transcript_rewrite_watermarks as rw", "rw.session_id", "w.session_id")
        .select("w.transcript_updated_at")
        .whereRef("w.session_id", "=", "session_usage_sources.session_id")
        .where("session_usage_sources.rollup_key", "like", "sqlite:%")
        .whereRef(
          "session_usage_sources.checkpoint_generation",
          "is not distinct from",
          "rw.generation",
        )
        .where("session_usage_sources.applied_seq", "=", (q) =>
          q
            .selectFrom("transcript_events as e")
            .select((event) => event.fn.max("e.seq").as("seq"))
            .whereRef("e.session_id", "=", "w.session_id"),
        )
    : sourceExpr.lit(null);
  const bySourceId = new Map<number, SessionUsageSourceRowsEntry>();
  for (const keys of chunkItems([...new Set(params.rollupKeys)], 200)) {
    throwIfCancelled?.();
    const sources = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_sources")
        .select([
          "source_id",
          "rollup_key",
          "rollup_updated_at",
          "rollup_facts",
          appliedAt.as("appliedAt"),
          pendingPricing.as("pendingPricing"),
        ])
        .where("rollup_key", "in", keys)
        .where((eb) =>
          eb.or([
            eb("pricing_fingerprint", "in", [
              params.pricingFingerprint,
              USAGE_COST_UNPRICED_FINGERPRINT,
            ]),
            ...(useApplied ? [eb("rollup_key", "like", "sqlite:%")] : []),
          ]),
        ),
    ).rows;
    for (const source of sources) {
      if (source.pendingPricing) {
        params.pendingPricing?.add(source.rollup_key);
        continue;
      }
      const applied = source.appliedAt ?? undefined;
      const facts =
        applied === undefined
          ? decodeUsageCostRollupFacts(
              source.rollup_facts,
              source.rollup_updated_at,
              params.pricingFingerprint,
            )
          : parseUsageCostRollupFacts(source.rollup_facts, source.rollup_updated_at);
      if (
        applied === undefined ? !facts : source.rollup_facts !== null && !facts?.includesTimedUsage
      ) {
        continue;
      }
      const factsBytes = 2 * (source.rollup_facts?.length ?? 0) + 128;
      if (budget && (budget.remainingBytes <= 0 || factsBytes > budget.remainingBytes)) {
        deferSource(undefined, source.rollup_key, facts);
        continue;
      }
      if (budget) {
        budget.remainingBytes -= factsBytes;
      }
      const entry: SessionUsageSourceRowsEntry = {
        rollupKey: source.rollup_key,
        updatedAt: source.rollup_updated_at,
        facts,
        appliedAt: applied,
        rows: { quarters: [], models: [], tools: [] },
      };
      bySourceId.set(source.source_id, entry);
      result.set(source.rollup_key, entry);
    }
  }
  if (bySourceId.size === 0) {
    return result;
  }
  const chargeRow = (sourceId: number, bytes: number): SessionUsageSourceRowsEntry | undefined => {
    const entry = bySourceId.get(sourceId);
    if (!entry) {
      return undefined;
    }
    if (budget && bytes > budget.remainingBytes) {
      deferSource(sourceId, entry.rollupKey, entry.facts);
      return undefined;
    }
    if (budget) {
      budget.remainingBytes -= bytes;
    }
    return entry;
  };
  for (const ids of chunkItems([...bySourceId.keys()], 200)) {
    throwIfCancelled?.();
    const quartersQuery = kysely
      .selectFrom("session_usage_quarters")
      .selectAll()
      .where("source_id", "in", ids)
      .$if(hasStart || hasEnd, (q) => q.where(inRange!));
    for (const { source_id, ...row } of iterateSqliteQuerySync(db, quartersQuery)) {
      throwIfCancelled?.();
      chargeRow(source_id, 256)?.rows.quarters.push(row);
    }
    const liveAfterQuarters = ids.filter((id) => bySourceId.has(id));
    if (liveAfterQuarters.length === 0) {
      continue;
    }
    const modelsQuery = kysely
      .selectFrom("session_usage_models")
      .selectAll()
      .where("source_id", "in", liveAfterQuarters)
      .$if(hasStart || hasEnd, (q) => q.where(inRange!));
    for (const { source_id, ...row } of iterateSqliteQuerySync(db, modelsQuery)) {
      throwIfCancelled?.();
      const bytes = 192 + 2 * ((row.provider?.length ?? 0) + (row.model?.length ?? 0));
      chargeRow(source_id, bytes)?.rows.models.push(row);
    }
    const liveAfterModels = liveAfterQuarters.filter((id) => bySourceId.has(id));
    if (liveAfterModels.length === 0) {
      continue;
    }
    const toolsQuery = kysely
      .selectFrom("session_usage_tools")
      .selectAll()
      .where("source_id", "in", liveAfterModels)
      .$if(hasStart || hasEnd, (q) => q.where(inRange!));
    for (const { source_id, ...row } of iterateSqliteQuerySync(db, toolsQuery)) {
      throwIfCancelled?.();
      const bytes = 96 + 2 * (row.tool?.length ?? 0);
      chargeRow(source_id, bytes)?.rows.tools.push(row);
    }
  }
  return result;
}

export type SessionUsageSourceCheckpoint = {
  rollupKey: string;
  updatedAt: number;
  pricingFingerprint: string;
  checkpointMtimeMs: number | null;
  checkpointGeneration: string | null;
  appliedSeq: number | null;
  timed: number | null;
  factsValid: boolean;
  rollupFacts: string | null;
};

export function readNonSqliteSessionUsageUpdatesInDatabase(
  db: EngineConnection,
  checkProgress?: () => void,
  onFacts?: (rollupKey: string, updatedAt: number, rollupFacts: string | null) => void,
): Map<string, number> | undefined {
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "rollup_facts") ||
    !tableHasColumn(db, "session_usage_sources", "checkpoint_mtime_ms")
  ) {
    return undefined;
  }
  return readSessionUsageArchiveUpdatesInDatabase(db, undefined, checkProgress, onFacts);
}

export function readSessionUsageSourceCheckpointsInDatabase(
  db: EngineConnection,
  rollupKeys?: readonly string[],
  options?: { includeFacts?: boolean },
): Map<string, SessionUsageSourceCheckpoint> | undefined {
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "rollup_facts") ||
    !tableHasColumn(db, "session_usage_sources", "checkpoint_mtime_ms")
  ) {
    return undefined;
  }
  const map = new Map<string, SessionUsageSourceCheckpoint>();
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const withAppliedSeq = tableHasColumn(db, "session_usage_sources", "applied_seq");
  const includeFacts = options?.includeFacts !== false;
  const selectCheckpoints = (keys?: readonly string[]) =>
    kysely
      .selectFrom("session_usage_sources")
      .select([
        "rollup_key",
        "rollup_updated_at",
        "pricing_fingerprint",
        "checkpoint_mtime_ms",
        "checkpoint_generation",
        "timed",
      ])
      .select((eb) => [
        (withAppliedSeq ? eb.ref("applied_seq") : eb.val(null)).as("applied_seq"),
        (includeFacts ? eb.ref("rollup_facts") : eb.val(null)).as("rollup_facts"),
        eb
          .case()
          .when(
            eb.fn<string>("substr", [
              "rollup_facts",
              eb.val(1),
              eb.val(USAGE_COST_ROLLUP_FACTS_PREFIXES[0].length),
            ]),
            "in",
            [...USAGE_COST_ROLLUP_FACTS_PREFIXES],
          )
          .then(eb.val(1))
          .else(eb.val(0))
          .end()
          .as("facts_valid"),
      ])
      .$if(keys !== undefined, (q) => q.where("rollup_key", "in", keys!));
  const collect = (keys?: readonly string[]) => {
    for (const row of iterateSqliteQuerySync(db, selectCheckpoints(keys))) {
      map.set(row.rollup_key, {
        rollupKey: row.rollup_key,
        updatedAt: row.rollup_updated_at,
        pricingFingerprint: row.pricing_fingerprint,
        checkpointMtimeMs: row.checkpoint_mtime_ms,
        checkpointGeneration: row.checkpoint_generation,
        appliedSeq: row.applied_seq,
        timed: row.timed,
        factsValid: row.facts_valid === 1,
        rollupFacts: row.rollup_facts,
      });
    }
  };
  if (rollupKeys === undefined) {
    collect();
  } else {
    for (const batch of chunkItems([...new Set(rollupKeys)], 200)) {
      collect(batch);
    }
  }
  return map;
}

export function readSessionUsageSourceFactsInDatabase(
  db: EngineConnection,
  rollupKey: string,
): string | null {
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "rollup_facts")
  ) {
    return null;
  }
  return (
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<UsageTablesDatabase>(db)
        .selectFrom("session_usage_sources")
        .select("rollup_facts")
        .where("rollup_key", "=", rollupKey),
    ).rows[0]?.rollup_facts ?? null
  );
}

// A replacement file can predate the requested range even when its previous
// contents contributed usage there. Only reopen files with overlapping quarters.
export function readUsageFileKeysInRange(
  db: EngineConnection,
  keys: string[],
  startMs: number,
  checkProgress?: () => void,
): Set<string> {
  const overlapping = new Set<string>();
  if (!keys.length || isPostgresSqlConnection(db) || !hasSessionUsageTables(db)) {
    return overlapping;
  }
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const batch of chunkItems(keys, 200)) {
    checkProgress?.();
    const query = kysely
      .selectFrom("session_usage_sources as s")
      .select("s.rollup_key")
      .where("s.rollup_key", "in", batch)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("session_usage_quarters as q")
            .select("q.source_id")
            .whereRef("q.source_id", "=", "s.source_id")
            .where("q.quarter_time", ">", startMs - QUARTER_MS),
        ),
      );
    for (const row of iterateSqliteQuerySync(db, query)) {
      overlapping.add(row.rollup_key);
    }
  }
  return overlapping;
}

export function readSessionUsageArchiveUpdatesInDatabase(
  db: EngineConnection,
  archive?: {
    currentKey: (key: string) => string | undefined;
    readonly exactKeys: readonly string[] | undefined;
  },
  checkProgress?: () => void,
  onFacts?: (rollupKey: string, updatedAt: number, rollupFacts: string | null) => void,
): Map<string, number> {
  const updates = new Map<string, number>();
  if (isPostgresSqlConnection(db) || !hasSessionUsageTables(db)) {
    return updates;
  }
  const baseQuery =
    getNodeSqliteKysely<UsageTablesDatabase>(db).selectFrom("session_usage_sources");
  const query = onFacts
    ? baseQuery.select(["rollup_key", "rollup_updated_at", "rollup_facts"])
    : baseQuery.select(["rollup_key", "rollup_updated_at"]);
  const keys = archive?.exactKeys;
  checkProgress?.();
  const ranges = keys
    ? [query.where("rollup_key", "in", sqliteStringSet(keys)).orderBy("rollup_key")]
    : [query.where("rollup_key", "<", "sqlite:"), query.where("rollup_key", ">=", "sqlite;")];
  let scanned = 0;
  for (const range of ranges) {
    for (const row of iterateSqliteQuerySync(db, range)) {
      if (++scanned % 256 === 0) {
        checkProgress?.();
      }
      if (!archive || archive.currentKey(row.rollup_key)) {
        updates.set(row.rollup_key, row.rollup_updated_at);
        if (onFacts) {
          onFacts(
            row.rollup_key,
            row.rollup_updated_at,
            "rollup_facts" in row && typeof row.rollup_facts === "string" ? row.rollup_facts : null,
          );
        }
      }
    }
  }
  return updates;
}

export function deleteSessionUsageSourcesInDatabase(
  db: EngineConnection,
  rollupIds: readonly string[],
) {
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

type MovedUsageSourcesClaim = {
  agentId: string;
  databasePath: string;
  otherStorePaths: readonly string[];
};

export function readMovedSessionUsageSourcesInDatabase(
  db: EngineConnection,
  { agentId, databasePath, otherStorePaths }: MovedUsageSourcesClaim,
) {
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "family_key")
  ) {
    return [];
  }
  const prefix = `sqlite:${normalizeAgentId(agentId)}:`;
  const suffix = `:${databasePath}`;
  const kysely = getNodeSqliteKysely<UsageTablesDatabase & Pick<DB, "session_windows">>(db);
  return executeSqliteQuerySync(
    db,
    kysely
      .selectFrom("session_usage_sources as s")
      .select([
        "s.source_id",
        "s.rollup_key",
        "s.session_id",
        "s.applied_seq",
        "s.checkpoint_generation",
        "s.rollup_updated_at",
      ])
      .where("s.rollup_key", ">=", prefix)
      .where("s.rollup_key", "<", `${prefix.slice(0, -1)};`)
      .where(
        (eb) =>
          eb.fn<string>("substr", [
            "s.rollup_key",
            eb.neg(eb.fn<number>("length", [eb.val(suffix)])),
          ]),
        "!=",
        suffix,
      )
      .where("s.session_id", "is not", null)
      .where((eb) =>
        eb.or([
          eb("s.family_key", "is not", null),
          eb.exists(
            eb
              .selectFrom("session_windows as w")
              .select("w.session_id")
              .whereRef("w.session_id", "=", "s.session_id"),
          ),
        ]),
      ),
  ).rows.flatMap((row) => {
    const storePath = parseSqliteSessionFileMarker(row.rollup_key)?.storePath;
    return storePath === undefined || otherStorePaths.includes(storePath)
      ? []
      : [{ ...row, currentKey: `${prefix}${row.session_id}${suffix}` }];
  });
}

export function claimMovedSessionUsageSourcesInDatabase(
  db: EngineConnection,
  claim: MovedUsageSourcesClaim,
): void {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  for (const moved of readMovedSessionUsageSourcesInDatabase(db, claim)) {
    const current = executeSqliteQuerySync(
      db,
      kysely
        .selectFrom("session_usage_sources")
        .select(["applied_seq", "checkpoint_generation", "rollup_updated_at"])
        .where("rollup_key", "=", moved.currentKey),
    ).rows[0];
    const keepCurrent =
      current &&
      (current.checkpoint_generation === moved.checkpoint_generation
        ? (current.applied_seq ?? -1) >= (moved.applied_seq ?? -1)
        : current.rollup_updated_at >= moved.rollup_updated_at);
    if (keepCurrent) {
      deleteSessionUsageSourcesInDatabase(db, [moved.rollup_key]);
      continue;
    }
    if (current) {
      deleteSessionUsageSourcesInDatabase(db, [moved.currentKey]);
    }
    executeSqliteQuerySync(
      db,
      kysely
        .updateTable("session_usage_sources")
        .set({ rollup_key: moved.currentKey })
        .where("source_id", "=", moved.source_id),
    );
  }
}

function assertUsagePartitionWorker(): void {
  if (isMainThread) {
    throw new Error("Usage partitions require the owning database worker");
  }
}

function indexedUsageCacheEntries(db: EngineConnection) {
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
  const query = getNodeSqliteKysely<CacheDatabase>(db)
    .selectFrom("cache_entries")
    .select(["scope", "key"])
    .select((eb) => {
      const header = eb.fn<number>("octet_length", ["value_json"]);
      const body = eb.fn<number>("length", ["blob"]);
      return [
        boundedUsagePayload(eb.ref("value_json"), header).as("value_json"),
        boundedUsagePayload(eb.ref("blob"), body).as("blob"),
        header.as("header_bytes"),
        body.as("body_bytes"),
      ];
    })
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
    .orderBy("key", "asc");
  const partitions: UsageCostPartition[] = [];
  let blob: Uint8Array | null | undefined;
  let bytes = 0;
  for (const row of iterateSqliteQuerySync(db, query)) {
    bytes += 2 * (row.header_bytes ?? 0) + (row.body_bytes ?? 0);
    if (bytes > USAGE_CACHE_READ_BYTES) {
      return undefined;
    }
    if (row.scope === USAGE_COST_ROLLUP_SCOPE) {
      blob = row.blob;
    } else if (row.value_json !== null && row.blob !== null) {
      partitions.push({
        date: readUsageCostPartitionKey(row.key).date,
        valueJson: row.value_json,
        blob: row.blob,
      });
    }
  }
  return blob === undefined ? undefined : { blob, partitions };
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
      if (!parseSqliteSessionFileMarker(row.key)) {
        deleteSessionUsageSourcesInDatabase(db, [row.key]);
      }
    }
  }
}
