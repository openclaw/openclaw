import type { DatabaseSync } from "node:sqlite";
import { expressionBuilder, sql } from "kysely";
import {
  transcriptEventFieldsSql,
  transcriptEventFieldSql,
} from "../config/sessions/transcript-payload.js";
import { getTranscriptKysely } from "../config/sessions/transcript-v2-reads.js";
import type { DB } from "../state/openclaw-agent-db.generated.js";
import { jsonPathValue } from "./database-engine/json-values.js";
import { engineUnboundedRowLimit } from "./database-engine/row-limit.js";
import { engineGreatest } from "./database-engine/scalar.js";
import { executeSqliteQueryTakeFirstSync, sqliteStringSet } from "./kysely-sync.js";
import { internalKey } from "./session-cost-usage-overview-sql.worker.js";
import { MAX_LATENCY_MS } from "./session-cost-usage-rollup.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";

type LatencyDatabase = Pick<
  DB,
  "transcript_events" | "transcript_event_identities" | "session_windows"
>;
type CandidateLatencyEvent = Pick<
  DB["session_windows"],
  "session_id" | "updated_at" | "transcript_updated_at"
> &
  Pick<DB["transcript_events"], "seq" | "created_at"> & { payload_fields: string };
type CandidateLatencyDatabase = LatencyDatabase & { candidate_events: CandidateLatencyEvent };

const USAGE_LATENCY_P95_SAMPLE = 10_000;

export type UsageLatencyOperation = {
  kind: "latency";
  startMs?: number;
  endMs?: number;
  population?: string[];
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

function usageTimestamp(db: DatabaseSync, alias: "event" | "parent") {
  const eb = expressionBuilder<Record<typeof alias, DB["transcript_events"]>, typeof alias>();
  return eb.fn.coalesce(
    transcriptEventFieldSql<number>(db, alias, "$.message.timestamp", { number: true }),
    eb.ref(`${alias}.created_at`),
  );
}

function readP95(
  db: DatabaseSync,
  params: { startMs?: number; endMs?: number; sessionIds?: string[]; sample?: number },
): number | undefined {
  if (params.sessionIds?.length === 0) {
    return undefined;
  }
  const kysely = getTranscriptKysely<CandidateLatencyDatabase>(db);
  let candidates = kysely
    .selectFrom("session_windows as w")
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
                .then(transcriptEventFieldSql<string>(db, "parent", "$.inheritedThrough[0]"))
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
    .whereRef("event.session_id", "=", "w.session_id")
    .where((eb) => eb("event.seq", ">", eb.fn.coalesce("cut.seq", eb.val(-1))))
    .where("event.message_role", "=", "assistant")
    .where(hasBody("event"))
    .where(
      /* kysely-allow-raw: the overview's internal-session predicate. */ sql<boolean>`NOT ${internalKey()}`,
    )
    .select([
      "w.session_id as session_id",
      "w.updated_at as updated_at",
      "w.transcript_updated_at as transcript_updated_at",
      "event.seq as seq",
      "event.created_at as created_at",
    ])
    .select(
      transcriptEventFieldsSql(db, "event", [
        { name: "messageTimestamp", path: "$.message.timestamp", number: true },
        { name: "messageDurationMs", path: "$.message.durationMs" },
        { name: "durationMs", path: "$.durationMs" },
        { name: "supersedesEntryId", path: "$.supersedesEntryId" },
      ]).as("payload_fields"),
    );
  if (params.sample !== undefined && params.sessionIds?.length === 1) {
    // A single window has a fixed update time. Equality lets SQLite seek it
    // and walk the event index backwards without sorting the whole transcript.
    candidates = candidates.where("w.session_id", "=", sqliteStringSet(params.sessionIds));
  } else if (params.sessionIds) {
    const sessionIds = params.sessionIds;
    candidates = candidates.where((eb) =>
      eb(
        params.sample === undefined
          ? eb.ref("w.session_id")
          : /* kysely-allow-raw: a unary plus only steers the SQLite planner. */ sql<string>`+${eb.ref("w.session_id")}`,
        "in",
        sqliteStringSet(sessionIds),
      ),
    );
  }
  if (params.sample !== undefined && params.startMs !== undefined) {
    candidates = candidates.where("w.transcript_updated_at", ">=", params.startMs);
  }
  if (params.sample !== undefined) {
    candidates = candidates.orderBy("w.updated_at", "desc").orderBy("event.seq", "desc");
  }
  const candidateEvents = candidates
    .limit(engineUnboundedRowLimit(db))
    .offset(0)
    .as("candidate_events");
  const field = <T>(name: string) =>
    jsonPathValue<T>(
      db,
      /* kysely-allow-raw: fixed literal subquery column holding only the projected scalars. */ sql.ref(
        "candidate_events.payload_fields",
      ),
      sql.val(`$.${name}`),
    );
  const candidateExpression = expressionBuilder<
    Record<"candidate_events", CandidateLatencyEvent>,
    "candidate_events"
  >();
  const eventTime = candidateExpression.fn.coalesce(
    field<number>("messageTimestamp"),
    candidateExpression.ref("candidate_events.created_at"),
  );
  let query = kysely
    .selectFrom(candidateEvents)
    .select((eb) => {
      const previousUser = eb
        .selectFrom("transcript_events as parent")
        .select((p) =>
          p.case().when(hasBody("parent")).then(usageTimestamp(db, "parent")).end().as("at"),
        )
        .whereRef("parent.session_id", "=", "candidate_events.session_id")
        .whereRef("parent.seq", "<", "candidate_events.seq")
        .where("parent.message_role", "=", "user")
        .orderBy("parent.seq", "desc")
        .limit(1);
      return eb.fn
        .coalesce(
          field<number>("messageDurationMs"),
          field<number>("durationMs"),
          engineGreatest(db, [eb.val(0), eb(eventTime, "-", previousUser)]),
        )
        .as("ms");
    })
    .where((eb) => eb(field<string>("supersedesEntryId"), "is", null));
  const { startMs, endMs } = params;
  if (startMs !== undefined && endMs !== undefined) {
    query = query.where((eb) => eb.between(eventTime, startMs, endMs));
  } else if (startMs !== undefined) {
    query = query.where(eventTime, ">=", startMs);
  } else if (endMs !== undefined) {
    query = query.where(eventTime, "<=", endMs);
  }
  if (params.sample !== undefined) {
    query = query
      .orderBy("candidate_events.updated_at", "desc")
      .orderBy("candidate_events.seq", "desc");
  }
  let valid = kysely
    .selectFrom(query.limit(engineUnboundedRowLimit(db)).offset(0).as("turn"))
    .select("turn.ms")
    .where("turn.ms", "<=", MAX_LATENCY_MS)
    .where("turn.ms", ">=", -Number.MAX_VALUE);
  if (params.sample !== undefined) {
    valid = valid.limit(params.sample);
  }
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

export function readUsageLatencyInDatabase(
  db: EngineConnection,
  operation: UsageLatencyOperation,
): UsageLatencyResult {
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
