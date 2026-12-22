import { sql, type Compilable, type RawBuilder } from "kysely";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { assertSqliteJsonlReadBudget } from "../../infra/sqlite-jsonl-budget.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { transcriptPayloadRelation } from "./transcript-payload-read.js";
import { transcriptEventUtf8BytesSql, type TranscriptPayloadAlias } from "./transcript-payload.js";

export const POSTGRES_TRANSCRIPT_SLICE_ROWS = 256;
export const TRANSCRIPT_PAYLOAD_SLICE_BYTES = 2 * 1024 * 1024;

export function transcriptEventReadBytesSql(
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<number> {
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the canonical identity column. */ sql.ref(
      `${alias}.event_json`,
    );
  return /* kysely-allow-raw: recorded uncompressed bytes or native identity column metadata preserve existing byte budgets. */ sql<number>`coalesce(${transcriptEventUtf8BytesSql(alias)}, octet_length(${identity}))`;
}

// For queries that already read other event columns. Stats aggregates keep
// transcriptEventReadBytesSql, whose exact text an expression index can match.
export function transcriptEventHeaderReadBytesSql(
  alias: TranscriptPayloadAlias = "transcript_events",
): RawBuilder<number> {
  const identity =
    /* kysely-allow-raw: closed transcript aliases select the canonical identity column. */ sql.ref(
      `${alias}.event_json`,
    );
  return /* kysely-allow-raw: SQLite reads an identity payload's length from the record header; a later column would need the payload's overflow pages. */ sql<number>`CASE WHEN ${identity} IS NOT NULL THEN octet_length(${identity}) ELSE ${transcriptEventUtf8BytesSql(alias)} END`;
}

function selectTranscriptPayloadPage(
  database: EngineConnection,
  sessionId: string,
  afterSeq: number | undefined,
  throughSeq: number | undefined,
) {
  const db = getSessionKysely(database);
  const range = db
    .selectFrom(transcriptPayloadRelation(database, "transcript_events"))
    .where("session_id", "=", sessionId)
    .$if(throughSeq !== undefined, (query) => query.where("seq", "<=", throughSeq!))
    .$if(afterSeq !== undefined, (query) => query.where("seq", ">", afterSeq!))
    .orderBy("seq", "asc");
  const payloadBytes = transcriptEventHeaderReadBytesSql();
  let rows = range.select(["seq", payloadBytes.as("payload_bytes")]);
  if (isPostgresSqlConnection(database)) {
    const candidates = range
      .select("seq")
      .select(
        /* kysely-allow-raw: the window frame excludes the current row from the slice budget. */
        sql<number>`coalesce(sum(${payloadBytes}) over (order by seq rows between unbounded preceding and 1 preceding), 0)`.as(
          "bytes_before",
        ),
      )
      .limit(POSTGRES_TRANSCRIPT_SLICE_ROWS)
      .as("candidates");
    const lastSeq = db
      .selectFrom(candidates)
      .select((eb) => eb.fn.max("seq").as("last_seq"))
      .where("bytes_before", "<", TRANSCRIPT_PAYLOAD_SLICE_BYTES);
    rows = rows.where("seq", "<=", lastSeq);
  }
  return rows;
}

export function* iterateTranscriptPayloadRows<Row extends { seq: number; payload_bytes: number }>(
  db: EngineConnection,
  sessionId: string,
  select: (page: ReturnType<typeof selectTranscriptPayloadPage>) => Compilable<Row>,
  options: { afterSeq?: number; throughSeq?: number } = {},
) {
  let { afterSeq } = options;
  const postgres = isPostgresSqlConnection(db);
  for (;;) {
    const query = select(selectTranscriptPayloadPage(db, sessionId, afterSeq, options.throughSeq));
    const rows = iterateSqliteQuerySync(db, query);
    if (!postgres) {
      yield* rows;
      return;
    }
    let count = 0;
    let bytes = 0;
    for (const row of rows) {
      yield row;
      afterSeq = row.seq;
      count++;
      bytes += row.payload_bytes;
    }
    if (
      afterSeq === options.throughSeq ||
      (count < POSTGRES_TRANSCRIPT_SLICE_ROWS && bytes < TRANSCRIPT_PAYLOAD_SLICE_BYTES)
    ) {
      return;
    }
  }
}

export function assertTranscriptEventReadBudget(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  options: {
    beforeEventSeq?: number;
    maxEventBytes?: number;
  },
): void {
  const { beforeEventSeq, maxEventBytes } = options;
  if (maxEventBytes !== undefined && Number.isFinite(maxEventBytes) && maxEventBytes >= 0) {
    assertSqliteJsonlReadBudget(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("transcript_events")
        .select(["event_json", "event_utf8_bytes"])
        .where("session_id", "=", sessionId)
        .$if(beforeEventSeq !== undefined, (query) => query.where("seq", "<", beforeEventSeq!))
        .as("events"),
      Math.floor(maxEventBytes),
      "Trajectory transcript store",
    );
  }
}
