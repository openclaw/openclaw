import type { SQLInputValue } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { RawBuilder } from "kysely";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { bindSessionUsageSourceFacts } from "../config/sessions/session-accessor.sqlite-session-row.js";
import { readTranscriptPayload } from "../config/sessions/transcript-payload-read.js";
import { isCanonicalSessionTranscriptEntry } from "../config/sessions/transcript-tree.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { hasSessionUsageTables } from "../state/openclaw-agent-session-usage-schema.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { chunkItems } from "../utils/chunk-items.js";
import { engineGreatest, engineLeast } from "./database-engine/scalar.js";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "./kysely-sync.js";
import { quarterUsageBucket } from "./session-cost-usage-partitions.js";
import type { UsageTablesDatabase } from "./session-cost-usage-partitions.worker.js";
import {
  needsUsageCostEstimate,
  usageCostEstimateUsesPricing,
  parseUsageCostTranscriptRecord,
  readLargeUsageCostTranscriptRecord,
} from "./session-cost-usage-pricing.js";
import { usageEntryTotals } from "./session-cost-usage-rollup-scan.js";
import {
  appendSessionUsageRollupContribution,
  createSessionUsageRollupData,
} from "./session-cost-usage-rollup.js";
import {
  MESSAGE_COLUMNS,
  sessionUsageRowsFromMonth,
  sessionUsageRowsFromUntimestamped,
  TOTAL_COLUMNS,
  type SessionUsageModelRow,
  type SessionUsageQuarterRow,
  type SessionUsageRows,
  type SessionUsageToolRow,
} from "./session-cost-usage-rows.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import {
  assertTransactionUsable,
  runSqliteImmediateTransactionSync,
} from "./sqlite-transaction.js";

const log = createSubsystemLogger("usage-cost-cache");

type WriteThroughDatabase = UsageTablesDatabase &
  Pick<DB, "transcript_events" | "transcript_rewrite_watermarks">;

/** Stores whose usage tables carry `applied_seq`; tables and columns are never dropped. */
const readyStores = new WeakSet<object>();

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

function writeThroughReady(db: EngineConnection): boolean {
  if (readyStores.has(db)) {
    return true;
  }
  if (
    isPostgresSqlConnection(db) ||
    !hasSessionUsageTables(db) ||
    !tableHasColumn(db, "session_usage_sources", "applied_seq")
  ) {
    return false;
  }
  readyStores.add(db);
  return true;
}

/** Per-transaction state of one session's appends; a batch reuses the source lookup. */
export type TranscriptUsageCursor = {
  sourceId?: number | null;
  lastUserTimestamp?: number;
};

/** The transcript a usage write belongs to; `storePath` is its agent database file. */
type TranscriptUsageScope = { agentId: string; sessionId: string; storePath: string };

/** Fingerprint of a source whose rows hold a turn without a recorded price; never current. */
const UNPRICED_ROWS_FINGERPRINT = "";

/** Transcript events read per page of a tail repair, bounding its decoded payloads. */
const TAIL_REPAIR_PAGE_EVENTS = 64;

const SUM_COLUMNS = [
  ...TOTAL_COLUMNS,
  ...MESSAGE_COLUMNS,
  "latency_count",
  "latency_sum",
  "timed_ms",
  "timed_tokens",
  "timed_cost",
] as const;

type Owned<Row> = { row: Row; sourceId: number };

/** Binds every column of `row` plus `source_id`, so one compiled statement serves each event. */
function boundRow<Row extends Record<Column, number | string>, Column extends keyof Row & string>(
  parameter: <Value extends SQLInputValue>(
    read: (params: Owned<Row>) => Value,
  ) => RawBuilder<Value>,
  columns: readonly Column[],
): { [K in Column]: RawBuilder<Row[K]> } & { source_id: RawBuilder<number> } {
  const entries = columns.map((column) => [column, parameter((params) => params.row[column])]);
  // SAFETY: one RawBuilder per entry of `columns`, keyed by that column.
  const bound = Object.fromEntries(entries) as { [K in Column]: RawBuilder<Row[K]> };
  return { ...bound, source_id: parameter((params) => params.sourceId) };
}

const QUARTER_COLUMNS = [
  "quarter_time",
  "first_offset_ms",
  "last_offset_ms",
  "latency_min",
  "latency_max",
  ...SUM_COLUMNS,
] as const satisfies ReadonlyArray<keyof SessionUsageQuarterRow>;
const MODEL_COLUMNS = [
  "quarter_time",
  "provider",
  "model",
  "calls",
  ...TOTAL_COLUMNS,
] as const satisfies ReadonlyArray<keyof SessionUsageModelRow>;

/** Compiled once per connection: every append turn runs these. */
const usageWriteQueries = createSqliteQueryCache((db: EngineConnection) => {
  const kysely = getNodeSqliteKysely<WriteThroughDatabase>(db);
  return {
    quarter: prepareSqliteQuerySync<Owned<SessionUsageQuarterRow>>(db, (parameter) =>
      kysely
        .insertInto("session_usage_quarters")
        // latency_p95 is not additive, so appends never fold it: a row first written here
        // stores 0 (the column is NOT NULL) and a row a recount wrote keeps its value.
        .values({ ...boundRow(parameter, QUARTER_COLUMNS), latency_p95: 0 })
        .onConflict((conflict) =>
          conflict.columns(["source_id", "quarter_time"]).doUpdateSet((eb) => {
            const stored = (column: keyof SessionUsageQuarterRow) =>
              eb.ref(`session_usage_quarters.${column}`);
            const added = (column: keyof SessionUsageQuarterRow) => eb.ref(`excluded.${column}`);
            const sums = Object.fromEntries(
              SUM_COLUMNS.map((column) => [column, eb(stored(column), "+", added(column))]),
            );
            // A side without timed replies has no latency extremes.
            const extreme = (column: "latency_min" | "latency_max", fold: typeof engineLeast) =>
              eb
                .case()
                .when(stored("latency_count"), "=", 0)
                .then(added(column))
                .when(added("latency_count"), "=", 0)
                .then(stored(column))
                .else(fold(db, [stored(column), added(column)]))
                .end();
            return {
              ...sums,
              first_offset_ms: engineLeast(db, [
                stored("first_offset_ms"),
                added("first_offset_ms"),
              ]),
              last_offset_ms: engineGreatest(db, [
                stored("last_offset_ms"),
                added("last_offset_ms"),
              ]),
              latency_min: extreme("latency_min", engineLeast),
              latency_max: extreme("latency_max", engineGreatest),
            };
          }),
        ),
    ),
    model: prepareSqliteQuerySync<Owned<SessionUsageModelRow>>(db, (parameter) =>
      kysely
        .insertInto("session_usage_models")
        .values(boundRow(parameter, MODEL_COLUMNS))
        .onConflict((conflict) =>
          conflict
            .columns(["source_id", "quarter_time", "provider", "model"])
            .doUpdateSet((eb) =>
              Object.fromEntries(
                [...TOTAL_COLUMNS, "calls" as const].map((column) => [
                  column,
                  eb(eb.ref(`session_usage_models.${column}`), "+", eb.ref(`excluded.${column}`)),
                ]),
              ),
            ),
        ),
    ),
    tool: prepareSqliteQuerySync<Owned<SessionUsageToolRow>>(db, (parameter) =>
      kysely
        .insertInto("session_usage_tools")
        .values(boundRow(parameter, ["quarter_time", "tool", "calls"]))
        .onConflict((conflict) =>
          conflict.columns(["source_id", "quarter_time", "tool"]).doUpdateSet((eb) => ({
            calls: eb(eb.ref("session_usage_tools.calls"), "+", eb.ref("excluded.calls")),
          })),
        ),
    ),
    sources: prepareSqliteQuerySync<
      { from: string; to: string },
      { source_id: number; applied_seq: number | null; checkpoint_generation: string | null }
    >(db, (parameter) =>
      kysely
        .selectFrom("session_usage_sources")
        .select(["source_id", "applied_seq", "checkpoint_generation"])
        .where(
          "rollup_key",
          ">=",
          parameter((range) => range.from),
        )
        .where(
          "rollup_key",
          "<",
          parameter((range) => range.to),
        )
        .limit(2),
    ),
    applied: prepareSqliteQuerySync<{ sourceId: number; seq: number; previous: number }>(
      db,
      (parameter) =>
        kysely
          .updateTable("session_usage_sources")
          .set({ applied_seq: parameter((params) => params.seq) })
          .where(
            "source_id",
            "=",
            parameter((params) => params.sourceId),
          )
          .where(
            "applied_seq",
            "=",
            parameter((params) => params.previous),
          ),
    ),
    unpriced: prepareSqliteQuerySync<{ sourceId: number }>(db, (parameter) =>
      kysely
        .updateTable("session_usage_sources")
        .set({ pricing_fingerprint: UNPRICED_ROWS_FINGERPRINT })
        .where(
          "source_id",
          "=",
          parameter((params) => params.sourceId),
        ),
    ),
    carry: prepareSqliteQuerySync<{ sourceId: number; previous: string; next: string }>(
      db,
      (parameter) =>
        kysely
          .updateTable("session_usage_sources")
          .set({ checkpoint_generation: parameter((params) => params.next) })
          .where(
            "source_id",
            "=",
            parameter((params) => params.sourceId),
          )
          .where(
            "checkpoint_generation",
            "=",
            parameter((params) => params.previous),
          ),
    ),
    createSource: prepareSqliteQuerySync<
      {
        rollupKey: string;
        sessionId: string;
        generation: string | null;
        appliedSeq: number;
        now: number;
      },
      { source_id: number }
    >(db, (parameter) =>
      kysely
        .insertInto("session_usage_sources")
        .values({
          rollup_key: parameter((params) => params.rollupKey),
          // Not a catalog fingerprint: the refresh replaces these rows on its first write.
          pricing_fingerprint: UNPRICED_ROWS_FINGERPRINT,
          rollup_updated_at: parameter((params) => params.now),
          session_id: parameter((params) => params.sessionId),
          checkpoint_generation: parameter((params) => params.generation),
          applied_seq: parameter((params) => params.appliedSeq),
        })
        .returning("source_id"),
    ),
    // `current`: the source's rows count the transcript's current rewrite generation.
    source: prepareSqliteQuerySync<
      { sourceId: number },
      { session_id: string | null; applied_seq: number | null; current: number }
    >(db, (parameter) =>
      kysely
        .selectFrom("session_usage_sources as source")
        .leftJoin(
          "transcript_rewrite_watermarks as rewrite",
          "rewrite.session_id",
          "source.session_id",
        )
        .select((eb) => [
          "source.session_id",
          "source.applied_seq",
          eb("source.checkpoint_generation", "is", eb.ref("rewrite.generation"))
            .$castTo<number>()
            .as("current"),
        ])
        .where(
          "source.source_id",
          "=",
          parameter((params) => params.sourceId),
        ),
    ),
    firstSeq: prepareSqliteQuerySync<{ sessionId: string }, { seq: number }>(db, (parameter) =>
      kysely
        .selectFrom("transcript_events")
        .select("seq")
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .orderBy("seq", "asc")
        .limit(1),
    ),
    tail: prepareSqliteQuerySync<
      { sessionId: string; after: number },
      {
        seq: number;
        event_json: string | null;
        event_zstd: Uint8Array | null;
        event_utf8_bytes: number | null;
      }
    >(db, (parameter) =>
      kysely
        .selectFrom("transcript_events")
        .select(["seq", "event_json", "event_zstd", "event_utf8_bytes"])
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .where(
          "seq",
          ">",
          parameter((params) => params.after),
        )
        .orderBy("seq", "asc")
        .limit(TAIL_REPAIR_PAGE_EVENTS),
    ),
    previousUser: prepareSqliteQuerySync<
      { sessionId: string; seq: number },
      { event_json: string | null; event_zstd: Uint8Array | null; event_utf8_bytes: number | null }
    >(db, (parameter) =>
      kysely
        .selectFrom("transcript_events")
        .select(["event_json", "event_zstd", "event_utf8_bytes"])
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .where(
          "seq",
          "<",
          parameter((params) => params.seq),
        )
        .where("message_role", "=", "user")
        .orderBy("seq", "desc")
        .limit(1),
    ),
  };
});

/** Adds one event's rows to a source's stored rows. */
function addSessionUsageRows(db: EngineConnection, sourceId: number, rows: SessionUsageRows) {
  const upsert = usageWriteQueries(db);
  for (const row of rows.quarters) {
    upsert.quarter({ row, sourceId });
  }
  for (const row of rows.models) {
    upsert.model({ row, sourceId });
  }
  for (const row of rows.tools) {
    upsert.tool({ row, sourceId });
  }
}

function readPreviousUserTimestamp(
  db: EngineConnection,
  sessionId: string,
  seq: number,
): number | undefined {
  const row = usageWriteQueries(db).previousUser({ sessionId, seq }).rows[0];
  if (!row || (row.event_json === null && row.event_zstd === null)) {
    return undefined;
  }
  const event: unknown = JSON.parse(readTranscriptPayload(row));
  return isRecord(event) ? parseUsageCostTranscriptRecord(event)?.timestamp?.getTime() : undefined;
}

/**
 * The source a committed append extends: the usage row of this session's SQLite transcript
 * when its rows already hold every event before `seq` in the current generation. A session
 * without one gets it here, under the key the refresh writes, holding none of its events: the
 * window's first event then starts the chain, and earlier history waits for the refresh.
 */
function readCurrentSource(
  db: EngineConnection,
  scope: TranscriptUsageScope,
  seq: number,
  readGeneration: () => string | undefined,
): number | null {
  // Source keys are `sqlite:<agent>:<session>:<store>`; a key range seeks the unique index.
  const agentId = normalizeAgentId(scope.agentId);
  const prefix = `sqlite:${agentId}:${scope.sessionId}:`;
  const queries = usageWriteQueries(db);
  const sources = queries.sources({ from: prefix, to: `${prefix.slice(0, -1)};` }).rows;
  if (sources.length === 0) {
    const first = queries.firstSeq({ sessionId: scope.sessionId }).rows[0]?.seq ?? seq;
    const created = queries.createSource({
      rollupKey: formatSqliteSessionFileMarker({
        agentId,
        sessionId: scope.sessionId,
        storePath: scope.storePath,
      }),
      sessionId: scope.sessionId,
      generation: readGeneration() ?? null,
      appliedSeq: first - 1,
      now: Date.now(),
    }).rows[0]!.source_id;
    fillSessionUsageSourceFacts(db, [created]);
    return first === seq ? created : null;
  }
  const source = sources.length === 1 ? sources[0]! : undefined;
  if (!source || source.applied_seq !== seq - 1) {
    return null;
  }
  return (readGeneration() ?? null) === source.checkpoint_generation ? source.source_id : null;
}

/**
 * Count a newly committed transcript event once, in its append transaction.
 *
 * Applies only while the source's rows already hold every earlier event of the current
 * generation (`applied_seq = seq - 1`). Any other writer (an older build, a rewrite) leaves
 * the chain broken, and the next usage refresh rebuilds the source and repairs its tail
 * (`repairTranscriptUsageTailInTransaction`). A turn without a recorded price counts its
 * tokens as missing cost, and the refresh prices it by recounting the source. A failure here
 * rolls back only the usage part; the event commits.
 */
export function applyTranscriptEventUsageInTransaction(
  db: EngineConnection,
  scope: TranscriptUsageScope,
  seq: number,
  event: unknown,
  cursor: TranscriptUsageCursor,
  readGeneration: () => string | undefined,
): void {
  if (!writeThroughReady(db)) {
    return;
  }
  try {
    runSqliteImmediateTransactionSync(db, () => {
      if (cursor.sourceId === undefined) {
        cursor.sourceId = readCurrentSource(db, scope, seq, readGeneration);
      }
      const sourceId = cursor.sourceId;
      if (sourceId === null) {
        return;
      }
      addTranscriptEventUsage(db, scope.sessionId, sourceId, seq, seq - 1, event, cursor);
    });
  } catch (error) {
    // A failure that ended the whole transaction fails the append, as any write failure does.
    assertTransactionUsable(db);
    cursor.sourceId = null;
    // The event commits without its usage; the broken chain sends the source to the refresh.
    log.warn(`usage write for session ${scope.sessionId} at seq ${seq} failed: ${String(error)}`);
  }
}

/**
 * Keeps a source current across an in-place rewrite of its transcript, in the rewrite's
 * transaction, when no event the rows already count changes what usage reads from it (its
 * accounting and navigation fields). Rewritten events after `applied_seq` are not counted
 * yet: the chain counts them as rewritten. Any other rewrite leaves the source on the old
 * generation, and the refresh recounts it.
 */
export function carryTranscriptUsageAcrossRewriteInTransaction(
  db: EngineConnection,
  scope: { agentId: string; sessionId: string },
  generations: { previous: string; next: string },
  rows: readonly { seq: number; expectedEventJson: string; eventJson: string }[],
): void {
  if (!writeThroughReady(db)) {
    return;
  }
  const prefix = `sqlite:${normalizeAgentId(scope.agentId)}:${scope.sessionId}:`;
  const queries = usageWriteQueries(db);
  const sources = queries.sources({ from: prefix, to: `${prefix.slice(0, -1)};` }).rows;
  const source = sources.length === 1 ? sources[0]! : undefined;
  if (
    source?.applied_seq == null ||
    source.checkpoint_generation !== generations.previous ||
    rows.some(
      (row) =>
        row.seq <= source.applied_seq! &&
        JSON.stringify(readLargeUsageCostTranscriptRecord(row.expectedEventJson)) !==
          JSON.stringify(readLargeUsageCostTranscriptRecord(row.eventJson)),
    )
  ) {
    return;
  }
  queries.carry({ sourceId: source.source_id, ...generations });
}

/** Adds one event's usage to the source whose rows hold every event through `previous`. */
function addTranscriptEventUsage(
  db: EngineConnection,
  sessionId: string,
  sourceId: number,
  seq: number,
  previous: number,
  event: unknown,
  cursor: TranscriptUsageCursor,
): void {
  const queries = usageWriteQueries(db);
  const record = isRecord(event) ? event : undefined;
  // Rewrite copies carry `supersedesEntryId`; the turn they copy was counted when committed.
  const entry =
    record && isCanonicalSessionTranscriptEntry(record) && !record.supersedesEntryId
      ? parseUsageCostTranscriptRecord(record)
      : null;
  if (entry) {
    const timestamp = entry.timestamp?.getTime();
    const rollup = createSessionUsageRollupData();
    if (entry.role === "assistant" && timestamp !== undefined && entry.durationMs === undefined) {
      rollup.lastUserTimestamp = cursor.lastUserTimestamp ??= readPreviousUserTimestamp(
        db,
        sessionId,
        seq,
      );
    }
    const usageTotals = usageEntryTotals(entry);
    // A turn whose estimate needs no catalog (a recorded cost and no tokens) counts as is.
    if (usageTotals && needsUsageCostEstimate(entry) && usageCostEstimateUsesPricing(entry)) {
      // Catalog prices resolve off-transaction: the tokens count now with their cost missing,
      // and the source reads as unpriced until the refresh recounts it with the catalog.
      usageTotals.missingCostEntries = 1;
      usageTotals.missingCostByModel = {
        [`${normalizeOptionalString(entry.provider) ?? "unknown"}/${normalizeOptionalString(entry.model) ?? "unknown"}`]: 1,
      };
      queries.unpriced({ sourceId });
    }
    appendSessionUsageRollupContribution(rollup, {
      timestamp,
      role: entry.role,
      durationMs: entry.durationMs,
      provider: entry.provider,
      model: entry.model,
      stopReason: entry.stopReason,
      toolNames: entry.toolNames,
      toolResultCounts: entry.toolResultCounts,
      usageTotals,
    });
    if (entry.role === "user" && timestamp !== undefined) {
      cursor.lastUserTimestamp = timestamp;
    }
    const month = sessionUsageRowsFromMonth({
      buckets: Object.fromEntries(
        Object.values(rollup.buckets).map((bucket) => {
          const quartered = quarterUsageBucket(bucket);
          return [String(quartered.timestampMs), quartered];
        }),
      ),
    });
    const untimestamped = sessionUsageRowsFromUntimestamped(rollup.untimestamped);
    addSessionUsageRows(db, sourceId, {
      quarters: [...untimestamped.quarters, ...month.quarters],
      models: [...untimestamped.models, ...month.models],
      tools: [...untimestamped.tools, ...month.tools],
    });
  }
  // Compare-and-set: the rows just added extend exactly the events counted through `previous`.
  if (queries.applied({ sourceId, seq, previous }).numAffectedRows !== 1n) {
    throw new Error(`usage source ${sourceId} no longer ends at seq ${previous}`);
  }
}

/**
 * Count the events a source's rows miss after `applied_seq`, in the caller's write
 * transaction, so appends committed while the refresh scanned rejoin the chain. Applies only
 * within the source's checkpoint generation; a rewrite since needs the full recount. It reads
 * `applied_seq` in the transaction and advances it by compare-and-set, so a retried repair
 * never counts an event twice. A failure rolls back only the repair.
 */
export function repairTranscriptUsageTailInTransaction(db: EngineConnection, sourceId: number) {
  if (!writeThroughReady(db)) {
    return;
  }
  const queries = usageWriteQueries(db);
  const source = queries.source({ sourceId }).rows[0];
  if (!source?.session_id || source.applied_seq === null || !source.current) {
    return;
  }
  const sessionId = source.session_id;
  const cursor: TranscriptUsageCursor = {};
  let after = source.applied_seq;
  try {
    runSqliteImmediateTransactionSync(db, () => {
      for (;;) {
        const rows = queries.tail({ sessionId, after }).rows;
        for (const row of rows) {
          const event: unknown =
            row.event_json === null && row.event_zstd === null
              ? undefined
              : JSON.parse(readTranscriptPayload(row));
          addTranscriptEventUsage(db, sessionId, sourceId, row.seq, after, event, cursor);
          after = row.seq;
        }
        if (rows.length < TAIL_REPAIR_PAGE_EVENTS) {
          return;
        }
      }
    });
  } catch (error) {
    assertTransactionUsable(db);
    // The source keeps its rows through the refresh's checkpoint; the next refresh retries.
    log.warn(
      `usage tail repair for session ${sessionId} after seq ${after} failed: ${String(error)}`,
    );
  }
}
