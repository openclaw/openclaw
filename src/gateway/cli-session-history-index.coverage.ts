import type { DatabaseSync } from "node:sqlite";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import type { HistoryMatch, HistoryRow } from "./cli-session-history-index-policy.js";
import {
  droppedCoveredAggregateIds,
  uncoveredStoppedText,
  type createCliAssistantCoverage,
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
  metadata: string | null;
};

type CoverageDatabase = {
  messages: CoverageTextRow;
  imports: { id: number; text: string | null };
  coverage_aggregates: { message_id: number; stopped_text: string | null; run_id: string | null };
  coverage_segments: { import_id: number; turn: number };
};

export function decodeIndexedHistoryText(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "string" ? parsed : null;
}

function userIndexAtMost(userIds: readonly number[], aggregateId: number): number {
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
  return lo - 1;
}

function readIndexedTexts(
  database: DatabaseSync,
  table: "messages" | "imports",
  ids: readonly number[],
): Map<number, string> {
  const db = getNodeSqliteKysely<CoverageDatabase>(database);
  const texts = new Map<number, string>();
  for (let offset = 0; offset < ids.length; offset += INDEX_TEXT_BATCH_ROWS) {
    const slice = ids.slice(offset, offset + INDEX_TEXT_BATCH_ROWS);
    if (slice.length === 0) {
      continue;
    }
    const rows = executeSqliteQuerySync(
      database,
      db.selectFrom(table).select(["id", "text"]).where("id", "in", slice),
    ).rows;
    for (const row of rows) {
      const text = decodeIndexedHistoryText(row.text);
      if (text) {
        texts.set(row.id, text);
      }
    }
  }
  return texts;
}

function isClaudeCliAssistantImport(role: string | null, metadata: string | null): boolean {
  if (role !== "assistant" || !metadata) {
    return false;
  }
  const meta = asOptionalRecord(JSON.parse(metadata));
  return normalizeOptionalString(meta?.importedFrom) === "claude-cli";
}

export function noteImportedCliCoverage(
  coverage: ReturnType<typeof createCliAssistantCoverage>,
  imported: Pick<HistoryRow, "role" | "text" | "timestamp" | "metadata" | "external_key">,
  options: {
    match?: HistoryMatch;
    byIdentity: boolean;
    byRecordTime?: boolean;
    toolResult: boolean;
  },
): number | undefined {
  const matchedUser = options.match?.role === "user" ? options.match : undefined;
  return coverage.noteImported({
    role: imported.role,
    timestamp: imported.timestamp,
    duplicate: Boolean(options.match),
    claudeAssistant: isClaudeCliAssistantImport(imported.role, imported.metadata),
    matchedLocalTurn: matchedUser?.id,
    matchedLocalText: matchedUser ? decodeIndexedHistoryText(matchedUser.text) : undefined,
    matchedByIdentity: options.byIdentity && matchedUser !== undefined,
    matchedByRecordTime: options.byRecordTime === true,
    excludeExternalIdentity: imported.external_key !== null,
    toolResult: options.toolResult,
    hasText: imported.text !== null,
  }).segmentTurn;
}

export function toLocalCoverageUsers(
  rows: ReadonlyArray<
    Pick<HistoryRow, "id" | "text" | "timestamp" | "record_timestamp" | "external_key">
  >,
): LocalCoverageUser[] {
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
  return toLocalCoverageUsers(rows);
}

type CliAggregateCoverage = { dropped: Set<number>; uncovered: Map<number, string> };

export type CliCoverageUserTurn = {
  id: number;
  steerTargetRunId?: string;
  runId?: string;
};

export function toCliCoverageUserTurn(row: {
  id: number;
  metadata: string | null;
}): CliCoverageUserTurn {
  const meta = row.metadata ? asOptionalRecord(JSON.parse(row.metadata)) : undefined;
  const idempotencyKey = normalizeOptionalString(meta?.idempotencyKey);
  return {
    id: row.id,
    steerTargetRunId: normalizeOptionalString(meta?.steerTargetRunId),
    runId: idempotencyKey?.endsWith(":user") ? idempotencyKey.slice(0, -":user".length) : undefined,
  };
}

export function readCliAggregateCoverage(database: DatabaseSync): CliAggregateCoverage {
  const db = getNodeSqliteKysely<CoverageDatabase>(database);
  const userTurns = executeSqliteQuerySync(
    database,
    db
      .selectFrom("messages")
      .select(["id", "metadata"])
      .where("local_seq", "is not", null)
      .where("role", "=", "user")
      .orderBy("id"),
  ).rows.map(toCliCoverageUserTurn);
  const aggregateRows = executeSqliteQuerySync(
    database,
    db.selectFrom("coverage_aggregates").select(["message_id", "run_id"]).orderBy("message_id"),
  ).rows;
  const aggregateIds = aggregateRows.map((row) => row.message_id);
  const aggregateRunIds = new Map(
    aggregateRows.flatMap((row) => (row.run_id ? [[row.message_id, row.run_id] as const] : [])),
  );
  const segments = executeSqliteQuerySync(
    database,
    db.selectFrom("coverage_segments").select(["import_id", "turn"]).orderBy("import_id"),
  ).rows;
  return selectCliAggregateCoverage({
    userTurns,
    aggregateIds,
    aggregateRunIds,
    segments,
    readStoppedTexts: (ids) => {
      const texts = new Map<number, string>();
      for (let offset = 0; offset < ids.length; offset += INDEX_TEXT_BATCH_ROWS) {
        const slice = ids.slice(offset, offset + INDEX_TEXT_BATCH_ROWS);
        if (slice.length === 0) {
          continue;
        }
        const rows = executeSqliteQuerySync(
          database,
          db
            .selectFrom("coverage_aggregates")
            .select(["message_id", "stopped_text"])
            .where("message_id", "in", slice)
            .where("stopped_text", "is not", null),
        ).rows;
        for (const row of rows) {
          const text = decodeIndexedHistoryText(row.stopped_text);
          if (text !== null) {
            texts.set(row.message_id, text);
          }
        }
      }
      return texts;
    },
    readAggregateTexts: (ids) => readIndexedTexts(database, "messages", ids),
    readSegmentTexts: (ids) => readIndexedTexts(database, "imports", ids),
  });
}

export function selectCliAggregateCoverage(params: {
  userTurns: readonly CliCoverageUserTurn[];
  aggregateIds: readonly number[];
  aggregateRunIds?: ReadonlyMap<number, string>;
  segments: ReadonlyArray<{ import_id: number; turn: number }>;
  readStoppedTexts: (ids: readonly number[]) => ReadonlyMap<number, string>;
  readAggregateTexts: (ids: readonly number[]) => ReadonlyMap<number, string>;
  readSegmentTexts: (ids: readonly number[]) => ReadonlyMap<number, string>;
}): CliAggregateCoverage {
  const { userTurns, aggregateIds, segments: segmentRows } = params;
  const userIds = userTurns.map((turn) => turn.id);
  const dropped = new Set<number>();
  const uncovered = new Map<number, string>();
  if (aggregateIds.length === 0 || segmentRows.length === 0) {
    return { dropped, uncovered };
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
  // A steering input belongs to the run it targets, so a stopped reply after
  // it reconciles against segments recorded under the original prompt (and
  // any segment matched to the steering input itself), not only the steer.
  // A stopped reply names its own run. Every prompt answered by that run
  // (the original prompt plus each steer targeting it) owns the native
  // segments, however many times the run was steered. Group once so each
  // aggregate is a map lookup plus a binary-search slice, never a scan.
  const turnsByRunId = new Map<string, number[]>();
  for (const turn of userTurns) {
    const answeringRunId = turn.steerTargetRunId ?? turn.runId;
    if (answeringRunId) {
      const existing = turnsByRunId.get(answeringRunId);
      if (existing) {
        existing.push(turn.id);
      } else {
        turnsByRunId.set(answeringRunId, [turn.id]);
      }
    }
  }
  const aggregateTurns = (aggregateId: number): number[] => {
    const runId = params.aggregateRunIds?.get(aggregateId);
    const runTurns = runId ? turnsByRunId.get(runId) : undefined;
    if (runTurns?.length) {
      const turns = runTurns.slice(0, userIndexAtMost(runTurns, aggregateId) + 1);
      if (turns.length) {
        return turns;
      }
    }
    let index = userIndexAtMost(userIds, aggregateId);
    const nearest = userIds[index];
    if (nearest === undefined) {
      return [];
    }
    const turns = [nearest];
    while (index > 0) {
      const steerTarget = userTurns[index]?.steerTargetRunId;
      const previous = userTurns[index - 1];
      if (
        !steerTarget ||
        !previous ||
        (previous.runId !== undefined && previous.runId !== steerTarget) ||
        (previous.steerTargetRunId !== undefined &&
          previous.steerTargetRunId !== steerTarget &&
          previous.runId === undefined)
      ) {
        break;
      }
      turns.unshift(previous.id);
      index -= 1;
    }
    return turns;
  };
  const aggregatesByTurn = new Map<string, { turns: number[]; aggregateIds: number[] }>();
  for (const aggregateId of aggregateIds) {
    const turns = aggregateTurns(aggregateId);
    if (!turns.some((turn) => segmentsByTurn.has(turn))) {
      continue;
    }
    const key = turns.join(",");
    const existing = aggregatesByTurn.get(key);
    if (existing) {
      existing.aggregateIds.push(aggregateId);
    } else {
      aggregatesByTurn.set(key, { turns, aggregateIds: [aggregateId] });
    }
  }
  const groups = [...aggregatesByTurn.values()];
  for (let offset = 0; offset < groups.length; offset += COVERAGE_TURN_BATCH) {
    const batch = groups.slice(offset, offset + COVERAGE_TURN_BATCH);
    const aggregateSlice = batch.flatMap((group) => group.aggregateIds);
    const segmentSlice = batch.flatMap((group) =>
      group.turns.flatMap((turn) => segmentsByTurn.get(turn) ?? []),
    );
    const stoppedTexts = params.readStoppedTexts(aggregateSlice);
    const aggregateTexts = params.readAggregateTexts(aggregateSlice);
    const segmentTexts = params.readSegmentTexts(segmentSlice);
    for (const group of batch) {
      const segments = group.turns
        .flatMap((turn) => segmentsByTurn.get(turn) ?? [])
        .flatMap((id) => {
          const text = segmentTexts.get(id);
          return text ? [{ text }] : [];
        });
      const aggregates = group.aggregateIds.flatMap((id) => {
        const stoppedText = stoppedTexts.get(id);
        if (stoppedText !== undefined) {
          const rest = uncoveredStoppedText(stoppedText, segments);
          if (rest !== undefined) {
            uncovered.set(id, rest);
          }
          return [];
        }
        const text = aggregateTexts.get(id);
        return text ? [{ id, text }] : [];
      });
      for (const id of droppedCoveredAggregateIds({ aggregates, segments })) {
        dropped.add(id);
      }
    }
  }
  return { dropped, uncovered };
}
