import { expressionBuilder, sql } from "kysely";
import { transcriptEventJsonSql } from "../config/sessions/transcript-payload.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { engineUnboundedRowLimit } from "./database-engine/row-limit.js";
import { engineGreatest } from "./database-engine/scalar.js";
import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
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

function hasBody(alias: "event" | "parent") {
  const eb = expressionBuilder<Record<typeof alias, DB["transcript_events"]>, typeof alias>();
  return eb.or([
    eb(`${alias}.event_json`, "is not", null),
    eb(`${alias}.event_zstd`, "is not", null),
  ]);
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
function readP95(
  db: EngineConnection,
  params: { startMs?: number; endMs?: number; sessionIds?: string[]; sample?: number },
): number | undefined {
  if (params.sessionIds?.length === 0) {
    return undefined;
  }
  const payload = transcriptEventJsonSql(db, "event");
  const eventTime = usageTimestamp(db, "event");
  // CROSS JOIN keeps windows outer: the walk follows the window index, never every event.
  const kysely = getNodeSqliteKysely<LatencyDatabase>(db);
  let query = kysely
    .selectFrom("session_windows as w")
    // Header and cut belong to the window, not each reply. Keep copied fork turns out of its sample.
    .leftJoin("transcript_event_identities as cut", (join) =>
      join.onRef("cut.session_id", "=", "w.session_id").on((eb) =>
        eb(
          "cut.event_id",
          "=",
          eb
            .selectFrom("transcript_events as parent")
            .select((h) =>
              h
                .case()
                .when(hasBody("parent"))
                .then(
                  h.fn<string | null>("json_extract", [
                    transcriptEventJsonSql(db, "parent"),
                    h.val("$.inheritedThrough[0]"),
                  ]),
                )
                .end()
                .as("id"),
            )
            .whereRef("parent.session_id", "=", "w.session_id")
            .orderBy("parent.seq")
            .limit(1),
        ),
      ),
    )
    .crossJoin("transcript_events as event")
    .where((eb) => eb("event.seq", ">", eb.fn.coalesce("cut.seq", eb.val(-1))))
    .select((eb) => {
      const field = (path: string) => eb.fn<number | null>("json_extract", [payload, eb.val(path)]);
      const previousUser = eb
        .selectFrom("transcript_events as parent")
        .select((p) =>
          p.case().when(hasBody("parent")).then(usageTimestamp(db, "parent")).end().as("at"),
        )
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
    .where(hasBody("event"))
    // A rewrite copy carries `supersedesEntryId`; the turn it copies is already sampled.
    .where((eb) => eb(eb.fn("json_extract", [payload, eb.val("$.supersedesEntryId")]), "is", null))
    .where(
      /* kysely-allow-raw: the overview's internal-session predicate. */ sql<boolean>`NOT ${internalKey()}`,
    );
  const { startMs, endMs } = params;
  if (startMs !== undefined && endMs !== undefined) {
    query = query.where((eb) => eb.between(eventTime, startMs, endMs));
  } else if (startMs !== undefined) {
    query = query.where(eventTime, ">=", startMs);
  } else if (endMs !== undefined) {
    query = query.where(eventTime, "<=", endMs);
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
  // OFFSET 0 keeps SQLite from flattening this ordered stream and evaluating the duration
  // (including its previous-user lookup) again after testing the latency bound.
  let valid = kysely
    .selectFrom(query.limit(engineUnboundedRowLimit(db)).offset(0).as("turn"))
    .select("turn.ms")
    .where("turn.ms", "<=", MAX_LATENCY_MS)
    .where("turn.ms", ">=", -Number.MAX_VALUE);
  if (params.sample !== undefined) {
    valid = valid.limit(params.sample);
  }
  // In descending order the nearest-rank p95 skips floor(N / 20) values. Count and rank the same sample.
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      kysely
        .with(
          (cte) => cte("sample").materialized(),
          () => valid,
        )
        .selectFrom("sample")
        .select("ms")
        .orderBy("ms", "desc")
        .limit(1)
        .offset((eb) =>
          eb
            .selectFrom("sample")
            .select(
              /* kysely-allow-raw: exact nearest rank with SQLite integer division. */ sql<number>`count(*) / 20`.as(
                "idx",
              ),
            ),
        ),
    )?.ms ?? undefined
  );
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
  const range = readP95(db, {
    startMs: operation.startMs,
    endMs: operation.endMs,
    sessionIds: operation.population,
    sample: USAGE_LATENCY_P95_SAMPLE,
  });
  return {
    kind: "latency",
    ...(range === undefined ? {} : { range }),
    rows: operation.rows.map((sessionIds) =>
      readP95(db, {
        startMs: operation.startMs,
        endMs: operation.endMs,
        sessionIds,
      }),
    ),
  };
}
