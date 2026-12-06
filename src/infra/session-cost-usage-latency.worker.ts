import { sql } from "kysely";
import { transcriptEventJsonSql } from "../config/sessions/transcript-payload.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { engineGreatest } from "./database-engine/scalar.js";
import { getNodeSqliteKysely, iterateSqliteQuerySync, sqliteStringSet } from "./kysely-sync.js";
import { internalKey } from "./session-cost-usage-overview-sql.worker.js";
import { MAX_LATENCY_MS } from "./session-cost-usage-rollup.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type LatencyDatabase = Pick<DB, "transcript_events" | "session_windows">;

/** Timed turns a range p95 reads at most; a range with fewer is exact. */
const USAGE_LATENCY_P95_SAMPLE = 10_000;

export type UsageLatencyOperation = {
  kind: "latency";
  startMs?: number;
  endMs?: number;
  /** Sessions the range p95 describes; every session of the range when absent. */
  population?: string[];
  /** Session ids of each report row; each row gets the exact p95 of its turns. */
  rows: string[][];
};

export type UsageLatencyResult = {
  kind: "latency";
  range?: number;
  rows: Array<number | undefined>;
};

/**
 * Turn latency read from the transcript, by the scanner rule: an assistant event's
 * `durationMs`, else its time since the previous user event; at most `MAX_LATENCY_MS`.
 */
function timedTurns(
  db: EngineConnection,
  params: { startMs?: number; endMs?: number; sessionIds?: string[]; sample?: number },
): number[] {
  if (params.sessionIds?.length === 0) {
    return [];
  }
  const payload = transcriptEventJsonSql(db, "event");
  // CROSS JOIN keeps windows outer: the walk follows the window index, never every event.
  let query = getNodeSqliteKysely<LatencyDatabase>(db)
    .selectFrom("session_windows as w")
    .crossJoin("transcript_events as event")
    .select((eb) => {
      const field = (path: string) => eb.fn<number | null>("json_extract", [payload, eb.val(path)]);
      const previousUser = eb
        .selectFrom("transcript_events as parent")
        .select("parent.created_at")
        .whereRef("parent.session_id", "=", "event.session_id")
        .whereRef("parent.seq", "<", "event.seq")
        .where("parent.message_role", "=", "user")
        .orderBy("parent.seq", "desc")
        .limit(1);
      // `coalesce` stops at the first value: the user lookup runs only for untimed replies.
      return eb.fn
        .coalesce(
          field("$.message.durationMs"),
          field("$.durationMs"),
          engineGreatest(db, [eb.val(0), eb(eb.ref("event.created_at"), "-", previousUser)]),
        )
        .as("ms");
    })
    .whereRef("event.session_id", "=", "w.session_id")
    .where("event.message_role", "=", "assistant")
    // Cold archival keeps the row but drops its body; such turns are outside p95.
    .where((eb) =>
      eb.or([eb("event.event_json", "is not", null), eb("event.event_zstd", "is not", null)]),
    )
    .where(
      /* kysely-allow-raw: the overview's internal-session predicate. */ sql<boolean>`NOT ${internalKey()}`,
    );
  if (params.startMs !== undefined) {
    query = query.where("event.created_at", ">=", params.startMs);
  }
  if (params.endMs !== undefined) {
    query = query.where("event.created_at", "<=", params.endMs);
  }
  if (params.sessionIds) {
    // One JSON bind for any population size. On the sampled range read, the unary `+` keeps
    // the walk in window `updated_at` order instead of a session_id lookup of every member.
    const sessionIds = params.sessionIds;
    query = query.where((eb) =>
      eb(
        params.sample === undefined
          ? eb.ref("w.session_id")
          : /* kysely-allow-raw: a unary plus only steers the SQLite planner. */ sql<string>`+${eb.ref("w.session_id")}`,
        "in",
        sqliteStringSet(sessionIds),
      ),
    );
  }
  if (params.sample !== undefined) {
    // Newest session activity first, then newest turn; the walk stops at `sample` turns.
    if (params.startMs !== undefined) {
      query = query.where("w.transcript_updated_at", ">=", params.startMs);
    }
    query = query.orderBy("w.updated_at", "desc").orderBy("event.seq", "desc");
  }
  const samples: number[] = [];
  for (const { ms } of iterateSqliteQuerySync(db, query)) {
    if (typeof ms === "number" && Number.isFinite(ms) && ms <= MAX_LATENCY_MS) {
      samples.push(ms);
      if (samples.length === params.sample) {
        break;
      }
    }
  }
  return samples;
}

function p95(samples: number[]): number | undefined {
  if (samples.length === 0) {
    return undefined;
  }
  const sorted = Float64Array.from(samples).toSorted();
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

/**
 * p95 of 10,000 timed turns from the most recently active sessions in the range (all of
 * them when the range has fewer), and the exact p95 of each row's sessions. Deleted and
 * cold-stored sessions have no transcript events and fall outside both; a range or row
 * without any timed transcript turn returns no value, so the caller keeps the stored p95.
 */
export function readUsageLatencyInDatabase(
  db: EngineConnection,
  operation: UsageLatencyOperation,
): UsageLatencyResult {
  // PostgreSQL stores keep the p95 their quarter rows carry.
  if (isPostgresSqlConnection(db)) {
    return { kind: "latency", rows: [] };
  }
  const range = p95(
    timedTurns(db, {
      startMs: operation.startMs,
      endMs: operation.endMs,
      sessionIds: operation.population,
      sample: USAGE_LATENCY_P95_SAMPLE,
    }),
  );
  return {
    kind: "latency",
    ...(range === undefined ? {} : { range }),
    rows: operation.rows.map((sessionIds) =>
      p95(timedTurns(db, { startMs: operation.startMs, endMs: operation.endMs, sessionIds })),
    ),
  };
}
