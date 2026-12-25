import type { SQLInputValue } from "node:sqlite";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import type { RawBuilder } from "kysely";
import { formatSqliteSessionFileMarker } from "../config/sessions/legacy-sqlite-marker.js";
import { bindSessionUsageSourceFacts } from "../config/sessions/session-accessor.sqlite-session-row.js";
import { readInheritedThrough } from "../config/sessions/transcript-header.js";
import { readTranscriptPayload } from "../config/sessions/transcript-payload-read.js";
import { isCanonicalSessionTranscriptEntry } from "../config/sessions/transcript-tree.js";
import {
  createTranscriptQueryCache,
  getTranscriptKysely,
} from "../config/sessions/transcript-v2-reads.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import {
  hasSessionUsageTables,
  type SessionUsageSourceFacts,
  type UsageTablesDatabase,
} from "../state/openclaw-agent-session-usage-schema.js";
import { tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { engineGreatest, engineLeast } from "./database-engine/scalar.js";
import { prepareSqliteQuerySync } from "./kysely-sync.js";
import { quarterUsageBucket } from "./session-cost-usage-partitions.js";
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
  type SessionUsageRollupContribution,
  type SessionUsageRollupData,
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
  Pick<
    DB,
    "transcript_events" | "transcript_rewrite_watermarks" | "session_windows" | "session_nodes"
  >;

const readyStores = new WeakSet<object>();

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

export type TranscriptUsageCursor = {
  sourceId?: number | null;
  lastUserTimestamp?: number;
  copiedThrough?: Set<string>;
};

type TranscriptUsageScope = { agentId: string; sessionId: string; storePath: string };

export const UNPRICED_ROWS_FINGERPRINT = "";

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

const usageWriteQueries = createTranscriptQueryCache((db: EngineConnection) => {
  const kysely = getTranscriptKysely<WriteThroughDatabase>(db);
  return {
    quarter: prepareSqliteQuerySync<Owned<SessionUsageQuarterRow>>(db, (parameter) =>
      kysely
        .insertInto("session_usage_quarters")
        .values({ ...boundRow(parameter, QUARTER_COLUMNS), latency_p95: 0 })
        .onConflict((conflict) =>
          conflict.columns(["source_id", "quarter_time"]).doUpdateSet((eb) => {
            const stored = (column: keyof SessionUsageQuarterRow) =>
              eb.ref(`session_usage_quarters.${column}`);
            const added = (column: keyof SessionUsageQuarterRow) => eb.ref(`excluded.${column}`);
            const sums = Object.fromEntries(
              SUM_COLUMNS.map((column) => [column, eb(stored(column), "+", added(column))]),
            );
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
          pricing_fingerprint: UNPRICED_ROWS_FINGERPRINT,
          rollup_updated_at: parameter((params) => params.now),
          session_id: parameter((params) => params.sessionId),
          checkpoint_generation: parameter((params) => params.generation),
          applied_seq: parameter((params) => params.appliedSeq),
        })
        .returning("source_id"),
    ),
    sessionEntry: prepareSqliteQuerySync<
      { sessionId: string },
      { session_key: string; entry_json: string }
    >(db, (parameter) =>
      kysely
        .selectFrom("session_windows as window")
        .innerJoin("session_nodes as node", "node.session_key", "window.session_key")
        .select(["node.session_key", "node.entry_json"])
        .where(
          "window.session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .where("node.entry_valid", "=", 1)
        .limit(1),
    ),
    sourceFacts: prepareSqliteQuerySync<{ sourceId: number; facts: SessionUsageSourceFacts }>(
      db,
      (parameter) =>
        kysely
          .updateTable("session_usage_sources")
          .set({
            agent_id: parameter((params) => params.facts.agent_id),
            created_actor_type: parameter((params) => params.facts.created_actor_type),
            created_actor_id: parameter((params) => params.facts.created_actor_id),
            private: parameter((params) => params.facts.private),
            family_key: parameter((params) => params.facts.family_key),
          })
          .where(
            "source_id",
            "=",
            parameter((params) => params.sourceId),
          ),
    ),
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

function sessionUsageRowsFromRollup(rollup: SessionUsageRollupData): SessionUsageRows {
  const month = sessionUsageRowsFromMonth({
    buckets: Object.fromEntries(
      Object.values(rollup.buckets).map((bucket) => {
        const quartered = quarterUsageBucket(bucket);
        return [String(quartered.timestampMs), quartered];
      }),
    ),
  });
  const untimestamped = sessionUsageRowsFromUntimestamped(rollup.untimestamped);
  return {
    quarters: [...untimestamped.quarters, ...month.quarters],
    models: [...untimestamped.models, ...month.models],
    tools: [...untimestamped.tools, ...month.tools],
  };
}

function keepCostColumns<Column extends string>(
  rows: Array<Record<NoInfer<Column>, number>>,
  columns: readonly Column[],
): void {
  for (const row of rows) {
    for (const column of columns) {
      if (column === "missing_cost_entries") {
        row[column] -= 1;
      } else if (!column.endsWith("_cost")) {
        row[column] = 0;
      }
    }
  }
}

export function priceCountedUsageInTransaction(
  db: EngineConnection,
  sourceId: number,
  costs: readonly SessionUsageRollupContribution[],
): void {
  for (const cost of costs) {
    const rollup = createSessionUsageRollupData();
    appendSessionUsageRollupContribution(rollup, cost);
    const { quarters, models } = sessionUsageRowsFromRollup(rollup);
    keepCostColumns(quarters, SUM_COLUMNS);
    keepCostColumns(models, [...TOTAL_COLUMNS, "calls"]);
    addSessionUsageRows(db, sourceId, { quarters, models, tools: [] });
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

function readCurrentSource(
  db: EngineConnection,
  scope: TranscriptUsageScope,
  seq: number,
  readGeneration: () => string | undefined,
): number | null {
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
    const node = queries.sessionEntry({ sessionId: scope.sessionId }).rows[0];
    const entry = node ? safeParseJsonRecord(node.entry_json) : undefined;
    if (node && entry) {
      queries.sourceFacts({
        sourceId: created,
        facts: bindSessionUsageSourceFacts(
          node.session_key,
          // SAFETY: the binder normalizes every field it reads from the stored entry.
          entry as Parameters<typeof bindSessionUsageSourceFacts>[1],
        ),
      });
    }
    return first === seq ? created : null;
  }
  const source = sources.length === 1 ? sources[0]! : undefined;
  if (!source || source.applied_seq !== seq - 1) {
    return null;
  }
  return (readGeneration() ?? null) === source.checkpoint_generation ? source.source_id : null;
}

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
    assertTransactionUsable(db);
    cursor.sourceId = null;
    log.warn(`usage write for session ${scope.sessionId} at seq ${seq} failed: ${String(error)}`);
  }
}

export function advanceInheritedTranscriptUsageInTransaction(
  db: EngineConnection,
  scope: TranscriptUsageScope,
  lastSeq: number,
  readGeneration: () => string | undefined,
): void {
  if (!writeThroughReady(db)) {
    return;
  }
  const sourceId = readCurrentSource(db, scope, 1, readGeneration);
  if (
    sourceId === null ||
    usageWriteQueries(db).applied({ sourceId, seq: lastSeq, previous: 0 }).numAffectedRows !== 1n
  ) {
    throw new Error("Inherited transcript usage requires an empty current destination source");
  }
}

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
  if (record?.type === "session") {
    const through = readInheritedThrough(record);
    cursor.copiedThrough = through.length > 0 ? new Set(through) : undefined;
  }
  const copied = Boolean(cursor.copiedThrough?.size);
  if (copied) {
    const id = readNonBlankString(record?.id);
    if (id) {
      cursor.copiedThrough?.delete(id);
    }
  }
  const entry =
    record && !copied && isCanonicalSessionTranscriptEntry(record) && !record.supersedesEntryId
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
    if (usageTotals && needsUsageCostEstimate(entry) && usageCostEstimateUsesPricing(entry)) {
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
    addSessionUsageRows(db, sourceId, sessionUsageRowsFromRollup(rollup));
  }
  if (queries.applied({ sourceId, seq, previous }).numAffectedRows !== 1n) {
    throw new Error(`usage source ${sourceId} no longer ends at seq ${previous}`);
  }
}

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
    log.warn(
      `usage tail repair for session ${sessionId} after seq ${after} failed: ${String(error)}`,
    );
  }
}
