import { isMainThread } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ExpressionBuilder, Generated } from "kysely";
import { sql } from "kysely";
import { parseSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { bindSessionUsageSourceFacts } from "../config/sessions/session-accessor.sqlite-session-row.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  ensureSessionUsageTables,
  SESSION_USAGE_TABLES,
  type SessionUsageSourceFacts,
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
  USAGE_COST_ROLLUP_FACTS_PREFIXES,
  USAGE_COST_ROLLUP_SCOPE,
  USAGE_COST_UNPRICED_FINGERPRINT,
  usageCostRollupFactColumns,
} from "./session-cost-usage-rollup-codec.js";
import {
  MESSAGE_COLUMNS,
  TOTAL_COLUMNS,
  UNTIMESTAMPED_USAGE_QUARTER,
  type SessionUsageRows,
  type UsageTotalsColumns,
} from "./session-cost-usage-rows.js";
import { repairTranscriptUsageTailInTransaction } from "./session-cost-usage-write-through.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type CacheDatabase = Pick<DB, "cache_entries">;
type Owned<T> = T & { source_id: number };
/** First-use SQLite tables outside the generated agent schema (`ensureSessionUsageTables`). */
export type UsageTablesDatabase = CacheDatabase & {
  session_usage_sources: {
    source_id: Generated<number>;
    rollup_key: string;
    pricing_fingerprint: string;
    rollup_updated_at: number;
    rollup_facts: string | null;
  } & SourceFactColumns;
  session_usage_quarters: Owned<SessionUsageRows["quarters"][number]>;
  session_usage_models: Owned<SessionUsageRows["models"][number]>;
  session_usage_tools: Owned<SessionUsageRows["tools"][number]>;
};
/** Fact columns (`ensureSessionUsageTables`). This build's writer sets the rollup facts with
 * every row write and the session facts once, from the session's entry. */
type SourceFactColumns = {
  facts_updated_at: number | null;
  session_id: string | null;
  checkpoint_mtime_ms: number | null;
  checkpoint_generation: string | null;
  applied_seq: number | null;
  timed: number | null;
  scanned_at: number | null;
} & { [Column in keyof SessionUsageSourceFacts]: SessionUsageSourceFacts[Column] | null };

/** Rollup fact columns of one source row; a SQLite transcript key names its session. */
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

/**
 * Session facts for sources that have none yet, from the live entry of their window's session
 * (`bindSessionUsageSourceFacts`), a page of sources at a time. Sources whose session or entry
 * is gone keep none; the entry writer keeps the facts current after this.
 */
export function fillSessionUsageSourceFacts(db: EngineConnection, sourceIds?: readonly number[]) {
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
  const tables = params.length === 0 ? false : ensureSessionUsageTables(db);
  if (!tables) {
    return;
  }
  assertUsagePartitionWorker();
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  if (tables.factsAdded) {
    // Sources written before the fact columns fill them once, in the transaction adding them.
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
    // Transcript appends keep these rows current past this refresh's checkpoint
    // (`applyTranscriptEventUsageInTransaction`); the scanner replaces them only once that
    // chain breaks: a rewrite, an older build's append, a change of prices or of counting rules.
    const ownedAppliedSeq =
      stored?.applied_seq != null &&
      factColumns.applied_seq !== null &&
      stored.applied_seq >= factColumns.applied_seq &&
      stored.checkpoint_generation === factColumns.checkpoint_generation &&
      stored.pricing_fingerprint === write.pricingFingerprint &&
      USAGE_COST_ROLLUP_FACTS_PREFIXES.some((prefix) => stored.rollup_facts?.startsWith(prefix))
        ? stored.applied_seq
        : undefined;
    if (ownedAppliedSeq !== undefined) {
      factColumns.applied_seq = ownedAppliedSeq;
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
    if (factColumns.applied_seq !== null) {
      // Appends committed while this refresh scanned rejoin the chain in the same transaction.
      repairTranscriptUsageTailInTransaction(db, sourceId);
    }
  }
  fillSessionUsageSourceFacts(db, sourceIds);
}

/** Whether this store holds report usage rows yet (SQLite, after the first usage write). */
export function hasSessionUsageTables(db: EngineConnection): boolean {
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
 * Sources whose usage rows lag their SQLite transcript, split by the work they need. `tails`
 * still count the current rewrite generation: rewriting their own stored facts and prices
 * takes the owned-chain path of `writeSessionUsageRowsInDatabase`, which parses only the events
 * after `applied_seq`; a later price change still re-parses them. `rebuild` needs a re-parse:
 * a rewrite since they were counted, or a source without recorded facts.
 */
export function listBehindSessionUsageSourcesInDatabase(db: EngineConnection): {
  rebuild: Set<string>;
  tails: SessionUsageRowsWrite[];
} {
  const rebuild = new Set<string>();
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
  // Per live window: its source by key and a watermark lookup; the indexed max(seq) seek runs
  // only for windows changed since their source's last scan.
  const query = kysely
    .selectFrom("session_usage_sources as s")
    .innerJoin("session_windows as w", "w.session_id", "s.session_id")
    .leftJoin("transcript_rewrite_watermarks as rw", "rw.session_id", "s.session_id")
    .select((eb) => [
      "s.rollup_key",
      "s.rollup_facts",
      "s.rollup_updated_at",
      "s.pricing_fingerprint",
      "s.applied_seq",
      eb("s.checkpoint_generation", "is", eb.ref("rw.generation")).as("current"),
    ])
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
  for (const row of executeSqliteQuerySync(db, query).rows) {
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
      rebuild.add(row.rollup_key);
    }
  }
  return { rebuild, tails };
}

/** A source's validity and freshness, decided in SQL from its fact columns. */
export type SessionUsageSourceState = {
  rollupKey: string;
  rollupUpdatedAt: number;
  scannedAt: number;
  /** The session window's last transcript mutation. */
  mutationMs: number;
  /** `pending`: no window or a rewrite since the rollup; `stale`: written to since, or untimed. */
  state: "fresh" | "stale" | "pending";
};

/**
 * Validity and freshness of every SQLite transcript source whose fact columns describe its
 * current rollup update, in one statement that binds no session list: the rollup row pairs
 * by `updated_at`, pricing must match, and the session window and rewrite watermark decide
 * freshness as `evaluateInstance` does. Sources without current fact columns are left out;
 * readers take the rollup envelope path for them. Undefined before the fact columns exist,
 * and when `requested` sources are a small share of the store: key probes read those
 * cheaper than a scan of every source and month.
 */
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
  // Same share as the rollup snapshot's scan choice.
  if (params.requested * 4 < (stored ?? 0)) {
    return undefined;
  }
  const { pricingFingerprint } = params;
  const query = kysely
    .selectFrom("session_usage_sources as source")
    .innerJoin("cache_entries as rollup", (join) =>
      join
        .on("rollup.scope", "=", USAGE_COST_ROLLUP_SCOPE)
        .onRef("rollup.key", "=", "source.rollup_key")
        .onRef("rollup.updated_at", "=", "source.rollup_updated_at"),
    )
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
    // Facts of an older rollup version describe usage counted by older rules.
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

/** Report rows summed for one fold: quarter rows with their models and tools. */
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

/**
 * Report rows of the selected sources from `startMs` through `endMs`, summed per quarter
 * across sources. Latency extremes keep their bounds over rows with timed turns.
 */
export function readSessionUsageGroupedRowsInDatabase(
  db: EngineConnection,
  params: {
    sources: SessionUsageSourceSelection;
    startMs: number;
    endMs: number;
  },
): Omit<SessionUsageGroupedRows, "tools"> {
  const kysely = getNodeSqliteKysely<UsageTablesDatabase>(db);
  const filter = selectionFilter(params.sources);
  type Rows = "session_usage_quarters" | "session_usage_models";
  const selected = (eb: ExpressionBuilder<UsageTablesDatabase, Rows>) =>
    eb.and([
      eb("quarter_time", ">=", params.startMs),
      eb("quarter_time", "<=", params.endMs),
      ...(filter ? [eb(eb.cast<string>("source_id", "text"), filter.op, filter.ids)] : []),
    ]);
  // Models have no time index: the sources with quarters in range drive seeks of their
  // primary keys, so the table is never scanned whole.
  const sources = kysely
    .selectFrom("session_usage_quarters")
    .select("source_id")
    .distinct()
    .where(selected)
    .as("r");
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
        .selectFrom(sources)
        .innerJoin("session_usage_models as m", "m.source_id", "r.source_id")
        .select((eb) => [
          "m.quarter_time",
          "m.provider",
          "m.model",
          eb.fn.sum<number>("m.calls").as("calls"),
          ...TOTAL_COLUMNS.map((column) => eb.fn.sum<number>(`m.${column}`).as(column)),
        ])
        .where("m.quarter_time", ">=", params.startMs)
        .where("m.quarter_time", "<=", params.endMs)
        .groupBy(["m.quarter_time", "m.provider", "m.model"]),
    ).rows,
  };
}

/**
 * Every source's report-row id, rollup update and stored rollup facts (`null` until the
 * source's next write under this build). One read per report; readers match the rollup row.
 */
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

/**
 * Report rows to sum: the listed sources, or every source except the listed ones. A report
 * over most sources names the few it leaves out, so the sums scan the range index alone.
 */
export type SessionUsageSourceSelection =
  | { include: readonly number[] }
  | { exclude: readonly number[] };

/**
 * The source filter of a selection; `undefined` when it keeps every source. Ids bind as one
 * JSON text set, so the comparison reads the id as text.
 */
function selectionFilter(sources: SessionUsageSourceSelection) {
  if ("include" in sources) {
    return { op: "in" as const, ids: sqliteStringSet(sources.include.map(String)) };
  }
  return sources.exclude.length > 0
    ? { op: "not in" as const, ids: sqliteStringSet(sources.exclude.map(String)) }
    : undefined;
}

type UsageQuarterTotals = UsageTotalsColumns & { quarter_time: number };

/** Report totals of the selected sources, summed per timed quarter that overlaps the range. */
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

/** Every source's own row for the given quarters, with its activity offsets. */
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

/** Missing-cost entries of the selected sources per timed quarter and model, inside the range. */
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

/** Every source's missing-cost entries per model for the given quarters. */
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
      // The refresh can scan the source without loading the old checkpoint.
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
      // A SQLite transcript's report rows outlive it: a deleted session keeps its spend and
      // facts in the totals. Rows of transcript files go with their rescan cache.
      if (!parseSqliteSessionFileMarker(row.key)) {
        deleteSessionUsageSourcesInDatabase(db, [row.key]);
      }
    }
  }
}
