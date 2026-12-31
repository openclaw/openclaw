import type { DatabaseSync } from "node:sqlite";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import {
  resolveCoveredCliAggregates,
  type AggregateTextRemoval,
  type CliAssistantAggregatePlan,
  type LocalCoverageUser,
} from "./cli-session-history.merge-aggregates.js";

const INDEX_TEXT_BATCH_ROWS = 65;
const COVERAGE_TURN_BATCH = 8;

type CoverageTextRow = {
  id: number;
  local_seq: number | null;
  text: string | null;
  timestamp: number | null;
  record_timestamp: number | null;
  external_key: string | null;
  role: string | null;
  consumed: number;
};

type CoverageDatabase = {
  messages: CoverageTextRow;
  imports: { id: number; text: string | null; payload: string | null };
  coverage_aggregates: { message_id: number; plan: string };
  coverage_segments: { import_id: number; turn: number };
};

type CoveredCliAggregateReconciliation = {
  droppedAggregateIds: Set<number>;
  aggregateTextRemovals: Map<number, AggregateTextRemoval>;
  droppedImportRefs: Set<number>;
  updatedImportPayloads: Map<number, string>;
};

export function decodeIndexedHistoryText(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "string" ? parsed : null;
}

function greatestUserIdAtMost(userIds: readonly number[], aggregateId: number): number | undefined {
  let lo = 0;
  let hi = userIds.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((userIds[mid] ?? Number.POSITIVE_INFINITY) <= aggregateId) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return userIds[lo - 1];
}

function readIndexedRows(
  database: DatabaseSync,
  table: "messages" | "imports",
  ids: readonly number[],
  includePayload = false,
): Map<number, { text: string; payload?: string | null }> {
  const db = getNodeSqliteKysely<CoverageDatabase>(database);
  const result = new Map<number, { text: string; payload?: string | null }>();
  for (let offset = 0; offset < ids.length; offset += INDEX_TEXT_BATCH_ROWS) {
    const slice = ids.slice(offset, offset + INDEX_TEXT_BATCH_ROWS);
    if (slice.length === 0) {
      continue;
    }
    const rows: ReadonlyArray<{ id: number; text: string | null; payload?: string | null }> =
      table === "imports" && includePayload
        ? executeSqliteQuerySync(
            database,
            db.selectFrom("imports").select(["id", "text", "payload"]).where("id", "in", slice),
          ).rows
        : executeSqliteQuerySync(
            database,
            db.selectFrom(table).select(["id", "text"]).where("id", "in", slice),
          ).rows;
    for (const row of rows) {
      const text = decodeIndexedHistoryText(row.text);
      if (text) {
        result.set(row.id, row.payload !== undefined ? { text, payload: row.payload } : { text });
      }
    }
  }
  return result;
}

export function readCliHistoryCoverageUsers(database: DatabaseSync): LocalCoverageUser[] {
  const db = getNodeSqliteKysely<CoverageDatabase>(database);
  const rows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("messages")
      .select(["id", "text", "timestamp", "record_timestamp", "external_key"])
      .where("local_seq", "is not", null)
      .where("role", "=", "user")
      .where("consumed", "=", 0)
      .where("text", "is not", null)
      .orderBy("id"),
  ).rows;
  const users: LocalCoverageUser[] = [];
  for (const row of rows) {
    const text = decodeIndexedHistoryText(row.text);
    if (!text) {
      continue;
    }
    users.push({
      id: row.id,
      text,
      timestamp: row.timestamp,
      recordTimestamp: row.record_timestamp,
      externalIdentity: row.external_key !== null,
    });
  }
  return users;
}

export function readCoveredCliAggregateReconciliation(
  database: DatabaseSync,
): CoveredCliAggregateReconciliation {
  const droppedAggregateIds = new Set<number>();
  const aggregateTextRemovals = new Map<number, AggregateTextRemoval>();
  const droppedImportRefs = new Set<number>();
  const updatedImportPayloads = new Map<number, string>();
  const db = getNodeSqliteKysely<CoverageDatabase>(database);
  const userIds = executeSqliteQuerySync(
    database,
    db
      .selectFrom("messages")
      .select("id")
      .where("local_seq", "is not", null)
      .where("role", "=", "user")
      .orderBy("id"),
  ).rows.map((row) => row.id);
  const aggregateRows = executeSqliteQuerySync(
    database,
    db
      .selectFrom("coverage_aggregates")
      .innerJoin("messages", "messages.id", "coverage_aggregates.message_id")
      .select(["coverage_aggregates.message_id", "coverage_aggregates.plan"])
      .where("messages.consumed", "=", 0)
      .orderBy("coverage_aggregates.message_id"),
  ).rows;
  const segmentRows = executeSqliteQuerySync(
    database,
    db.selectFrom("coverage_segments").select(["import_id", "turn"]).orderBy("import_id"),
  ).rows;
  if (aggregateRows.length === 0 || segmentRows.length === 0) {
    return {
      droppedAggregateIds,
      aggregateTextRemovals,
      droppedImportRefs,
      updatedImportPayloads,
    };
  }
  const segmentsByTurn = new Map<number, number[]>();
  for (const row of segmentRows) {
    const existing = segmentsByTurn.get(row.turn);
    if (existing) {
      existing.push(row.import_id);
    } else {
      segmentsByTurn.set(row.turn, [row.import_id]);
    }
  }
  const aggregatesByTurn = new Map<
    number,
    Array<{ id: number; plan: CliAssistantAggregatePlan }>
  >();
  const mediaTurns = new Set<number>();
  for (const row of aggregateRows) {
    const turn = greatestUserIdAtMost(userIds, row.message_id);
    if (turn === undefined || !segmentsByTurn.has(turn)) {
      continue;
    }
    const plan = JSON.parse(row.plan) as CliAssistantAggregatePlan;
    if (plan.mode === "reconcile" && plan.ownedMediaKeys.length > 0) {
      mediaTurns.add(turn);
    }
    const entry = { id: row.message_id, plan };
    const existing = aggregatesByTurn.get(turn);
    if (existing) {
      existing.push(entry);
    } else {
      aggregatesByTurn.set(turn, [entry]);
    }
  }
  const turns = [...aggregatesByTurn.keys()];
  for (let offset = 0; offset < turns.length; offset += COVERAGE_TURN_BATCH) {
    const batch = turns.slice(offset, offset + COVERAGE_TURN_BATCH);
    const aggregateSlice = batch.flatMap((turn) =>
      (aggregatesByTurn.get(turn) ?? []).map((entry) => entry.id),
    );
    const aggregateRowsById = readIndexedRows(database, "messages", aggregateSlice);
    const readSegments = (includePayload: boolean) => {
      const ids = batch.flatMap((turn) =>
        mediaTurns.has(turn) === includePayload ? (segmentsByTurn.get(turn) ?? []) : [],
      );
      return readIndexedRows(database, "imports", ids, includePayload);
    };
    const textSegments = readSegments(false);
    const mediaSegments = readSegments(true);
    for (const turn of batch) {
      const segmentRowsById = mediaTurns.has(turn) ? mediaSegments : textSegments;
      const aggregates = (aggregatesByTurn.get(turn) ?? []).flatMap(({ id, plan }) => {
        const entry = aggregateRowsById.get(id);
        return entry ? [{ id, text: entry.text, plan }] : [];
      });
      const segments = (segmentsByTurn.get(turn) ?? []).flatMap((id) => {
        const entry = segmentRowsById.get(id);
        return entry ? [{ id, text: entry.text, payload: entry.payload }] : [];
      });
      const resolved = resolveCoveredCliAggregates({ aggregates, segments });
      for (const id of resolved.droppedAggregateIds) {
        droppedAggregateIds.add(id);
      }
      for (const [id, removal] of resolved.aggregateTextRemovals) {
        aggregateTextRemovals.set(id, removal);
      }
      for (const id of resolved.droppedImportRefs) {
        droppedImportRefs.add(id);
      }
      for (const [id, payload] of resolved.updatedImportPayloads) {
        updatedImportPayloads.set(id, payload);
      }
    }
  }
  return {
    droppedAggregateIds,
    aggregateTextRemovals,
    droppedImportRefs,
    updatedImportPayloads,
  };
}
