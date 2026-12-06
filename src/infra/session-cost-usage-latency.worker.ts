import { expressionBuilder, sql } from "kysely";
import { transcriptEventJsonSql } from "../config/sessions/transcript-payload.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { engineGreatest } from "./database-engine/scalar.js";
import {
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "./kysely-sync.js";
import { internalKey } from "./session-cost-usage-overview-sql.worker.js";
import { MAX_LATENCY_MS } from "./session-cost-usage-rollup.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type LatencyDatabase = Pick<
  DB,
  "transcript_events" | "transcript_event_identities" | "session_windows"
>;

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
 * Seq of the last event a fork or message cut copied from its source transcript, which already
 * counts those turns. The cut is exact because both writers copy the prefix to the front of the
 * transcript, right after the header; a copy that is not front-loaded would be mis-cut.
 */
function inheritedCuts(db: EngineConnection): (sessionId: string) => number | undefined {
  const kysely = getNodeSqliteKysely<LatencyDatabase>(db);
  const through = prepareSqliteQueryTakeFirstSync<string, { id: string | null }>(db, (parameter) =>
    kysely
      .selectFrom("transcript_events as parent")
      .select((eb) =>
        eb
          .fn<string | null>("json_extract", [
            transcriptEventJsonSql(db, "parent"),
            eb.val("$.inheritedThrough[0]"),
          ])
          .as("id"),
      )
      .where(
        "parent.session_id",
        "=",
        parameter((sessionId) => sessionId),
      )
      .orderBy("parent.seq")
      .limit(1),
  );
  const seqOf = prepareSqliteQueryTakeFirstSync<{ sessionId: string; id: string }, { seq: number }>(
    db,
    (parameter) =>
      kysely
        .selectFrom("transcript_event_identities")
        .select("seq")
        .where(
          "session_id",
          "=",
          parameter(({ sessionId }) => sessionId),
        )
        .where(
          "event_id",
          "=",
          parameter(({ id }) => id),
        ),
  );
  const cuts = new Map<string, number | undefined>();
  return (sessionId) => {
    if (!cuts.has(sessionId)) {
      const id = through(sessionId)?.id;
      cuts.set(sessionId, id ? seqOf({ sessionId, id })?.seq : undefined);
    }
    return cuts.get(sessionId);
  };
}

// Usage counts message time, which can precede the transcript envelope's created_at.
function usageTimestamp(db: EngineConnection, alias: "event" | "parent") {
  const eb = expressionBuilder<Record<typeof alias, DB["transcript_events"]>, typeof alias>();
  const args = [transcriptEventJsonSql(db, alias), eb.val("$.message.timestamp")];
  return eb
    .case()
    .when(eb.fn<string>("json_type", args), "in", ["integer", "real"])
    .then(eb.fn<number>("json_extract", args))
    .else(eb.ref(`${alias}.created_at`))
    .end();
}

/**
 * Turn latency read from the transcript, by the scanner rule: an assistant event's
 * `durationMs`, else its time since the previous user event; at most `MAX_LATENCY_MS`.
 * Turns billing does not count are left out: rewrite copies and inherited history.
 */
function timedTurns(
  db: EngineConnection,
  inheritedCut: (sessionId: string) => number | undefined,
  params: { startMs?: number; endMs?: number; sessionIds?: string[]; sample?: number },
): number[] {
  if (params.sessionIds?.length === 0) {
    return [];
  }
  const payload = transcriptEventJsonSql(db, "event");
  const eventTime = usageTimestamp(db, "event");
  // CROSS JOIN keeps windows outer: the walk follows the window index, never every event.
  let query = getNodeSqliteKysely<LatencyDatabase>(db)
    .selectFrom("session_windows as w")
    .crossJoin("transcript_events as event")
    .select(["event.session_id as sessionId", "event.seq as seq"])
    .select((eb) => {
      const field = (path: string) => eb.fn<number | null>("json_extract", [payload, eb.val(path)]);
      const previousUser = eb
        .selectFrom("transcript_events as parent")
        .select(usageTimestamp(db, "parent").as("at"))
        .whereRef("parent.session_id", "=", "event.session_id")
        .whereRef("parent.seq", "<", "event.seq")
        .where("parent.message_role", "=", "user")
        .orderBy("parent.seq", "desc")
        .limit(1);
      // `coalesce` stops at the first value: the user lookup runs only for untimed replies.
      // The lookup takes the previous user row in stored order, not the reply's branch ancestor.
      return eb.fn
        .coalesce(
          field("$.message.durationMs"),
          field("$.durationMs"),
          engineGreatest(db, [eb.val(0), eb(eventTime, "-", previousUser)]),
        )
        .as("ms");
    })
    .whereRef("event.session_id", "=", "w.session_id")
    .where("event.message_role", "=", "assistant")
    // Accepted edge: the sample can include turns on branches left by in-session branch
    // navigation, and on branches displaced by controls written before 2026-11-15; billing
    // excludes those. History a fork inherited and rewrite copies are excluded from both.
    // Cold archival keeps the row but drops its body; such turns are outside p95.
    .where((eb) =>
      eb.or([eb("event.event_json", "is not", null), eb("event.event_zstd", "is not", null)]),
    )
    // A rewrite copy carries `supersedesEntryId`; the turn it copies is already sampled.
    .where((eb) => eb(eb.fn("json_extract", [payload, eb.val("$.supersedesEntryId")]), "is", null))
    .where(
      /* kysely-allow-raw: the overview's internal-session predicate. */ sql<boolean>`NOT ${internalKey()}`,
    );
  if (params.startMs !== undefined) {
    query = query.where(eventTime, ">=", params.startMs);
  }
  if (params.endMs !== undefined) {
    query = query.where(eventTime, "<=", params.endMs);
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
  for (const { ms, sessionId, seq } of iterateSqliteQuerySync(db, query)) {
    if (typeof ms === "number" && Number.isFinite(ms) && ms <= MAX_LATENCY_MS) {
      if (seq <= (inheritedCut(sessionId) ?? -1)) {
        continue;
      }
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
  const inheritedCut = inheritedCuts(db);
  const range = p95(
    timedTurns(db, inheritedCut, {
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
      p95(
        timedTurns(db, inheritedCut, {
          startMs: operation.startMs,
          endMs: operation.endMs,
          sessionIds,
        }),
      ),
    ),
  };
}
