import { sql, type AliasableExpression } from "kysely";
import {
  createSqliteQueryCache,
  encodeSqliteStringSet,
  prepareSqliteQuerySync,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import type { SessionTranscriptStats } from "./session-accessor.sqlite-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";

type TranscriptStatsRow = Omit<
  SessionTranscriptStats,
  "lastMutationAtMs" | "lastObservedMutationAtMs"
> & {
  position: number;
  lastMutationAtMs: number | null;
  lastObservedMutationAtMs: number | null;
  generation: string | null;
  coldSessionId: string | null;
  sessionKey: string | null;
};

function transcriptStatsFromRow(row: TranscriptStatsRow | undefined): SessionTranscriptStats {
  return {
    eventCount: row?.eventCount ?? 0,
    maxSeq: row?.maxSeq ?? 0,
    sizeBytes: row?.sizeBytes ?? 0,
    ...(row?.lastMutationAtMs != null ? { lastMutationAtMs: row.lastMutationAtMs } : {}),
    ...(row?.lastObservedMutationAtMs != null
      ? { lastObservedMutationAtMs: row.lastObservedMutationAtMs }
      : {}),
  };
}

export type TranscriptExportPosition = {
  generation: string;
  throughSeq: number;
  eventCount: number;
  sizeBytes: number;
};

type TranscriptStatsQueryParams = { ids: readonly string[]; afterSeq: number };

const transcriptStatsQuery = createSqliteQueryCache((database: EngineConnection) => {
  const db = getSessionKysely(database);
  const prepare = (point: boolean, includeGeneration = false) =>
    prepareSqliteQuerySync<TranscriptStatsQueryParams, TranscriptStatsRow>(
      database,
      (parameter) => {
        const id = parameter(({ ids }) => ids[0]!);
        const requested = (): AliasableExpression<{ key: number; value: string | null }> =>
          point
            ? db.selectNoFrom([id.as("value"), sql.lit(0).as("key")])
            : sqliteStringSetEntries(parameter(({ ids }) => encodeSqliteStringSet(ids)));
        const hotIds = db
          .selectFrom(requested().as("ids"))
          .leftJoin(
            "session_transcript_cold_archives as archive",
            "archive.session_id",
            "ids.value",
          )
          .where("archive.session_id", "is", null)
          .select("ids.value");
        return db
          .selectFrom(requested().as("target"))
          .leftJoin(
            db
              .selectFrom("transcript_events")
              .select((eb) => [
                "session_id",
                eb.fn.countAll<number>().as("event_count"),
                eb.fn.max<number>("seq").as("max_seq"),
                // kysely-allow-raw: JSONL byte size includes newline separators without decoding payloads.
                sql<number>`CAST(COALESCE(SUM(${transcriptEventHeaderReadBytesSql()}), 0) + COUNT(*) - 1 AS BIGINT)`.as(
                  "size_bytes",
                ),
              ])
              .where("session_id", point ? "=" : "in", hotIds)
              .$if(point && includeGeneration, (query) =>
                query.where(
                  "seq",
                  ">",
                  parameter(({ afterSeq }) => afterSeq),
                ),
              )
              .$if(!point || isPostgresSqlConnection(database), (query) =>
                query.groupBy("session_id"),
              )
              .as("events"),
            "events.session_id",
            "target.value",
          )
          .leftJoin("session_transcript_cold_archives as cold", "cold.session_id", "target.value")
          .leftJoin("session_windows as session", "session.session_id", "target.value")
          .where((eb) =>
            eb.or([
              eb("events.session_id", "is not", null),
              eb("cold.session_id", "is not", null),
              eb("session.session_id", "is not", null),
            ]),
          )
          .select((eb) => [
            "target.key as position",
            eb.fn.coalesce("cold.event_count", "events.event_count", eb.val(0)).as("eventCount"),
            eb.fn.coalesce("cold.last_seq", "events.max_seq", eb.val(0)).as("maxSeq"),
            eb.fn.coalesce("cold.raw_bytes", "events.size_bytes", eb.val(0)).as("sizeBytes"),
            "session.transcript_observed_at as lastObservedMutationAtMs",
            "session.transcript_updated_at as lastMutationAtMs",
            "cold.session_id as coldSessionId",
            (includeGeneration ? eb.ref("session.session_key") : eb.val(null)).as("sessionKey"),
            (includeGeneration
              ? eb
                  .selectFrom("transcript_rewrite_watermarks as rewrite")
                  .select("rewrite.generation")
                  .whereRef("rewrite.session_id", "=", "target.value")
              : eb.val(null)
            ).as("generation"),
          ]);
      },
    );
  return {
    point: prepare(true),
    batch: prepare(false),
    export: prepare(true, true),
    batchWithGeneration: prepare(false, true),
  };
});

export function readTranscriptStatsBatchFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionIds: readonly string[],
  options: { includeGeneration: true },
): Array<
  SessionTranscriptStats & { generation: string | null; cold: boolean; sessionKey: string | null }
>;
export function readTranscriptStatsBatchFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionIds: readonly string[],
  options?: { includeGeneration?: false },
): SessionTranscriptStats[];
export function readTranscriptStatsBatchFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionIds: readonly string[],
  options: { includeGeneration?: boolean } = {},
): Array<
  SessionTranscriptStats & {
    generation?: string | null;
    cold?: boolean;
    sessionKey?: string | null;
  }
> {
  const queries = transcriptStatsQuery(database.db);
  const point = sessionIds.length <= (options.includeGeneration ? 1 : 10);
  const read = options.includeGeneration
    ? point
      ? queries.export
      : queries.batchWithGeneration
    : point
      ? queries.point
      : queries.batch;
  return chunkItems(sessionIds, point ? 1 : 400).flatMap((chunk) => {
    const rows = new Map(read({ ids: chunk, afterSeq: -1 }).rows.map((row) => [row.position, row]));
    return chunk.map((_, position) => {
      const row = rows.get(position);
      return {
        ...transcriptStatsFromRow(row),
        ...(options.includeGeneration
          ? {
              generation: row?.generation ?? null,
              cold: row?.coldSessionId != null,
              sessionKey: row?.sessionKey ?? null,
            }
          : {}),
      };
    });
  });
}

function readAppendedTranscriptStatsFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  earlier: TranscriptExportPosition,
) {
  const row = transcriptStatsQuery(database.db).export({
    ids: [sessionId],
    afterSeq: earlier.throughSeq,
  }).rows[0];
  if (!row || row.coldSessionId !== null || row.generation !== earlier.generation) {
    return undefined;
  }
  const appended = transcriptStatsFromRow(row);
  return {
    ...appended,
    ...(appended.eventCount === 0
      ? {
          eventCount: earlier.eventCount,
          maxSeq: earlier.throughSeq,
          sizeBytes: earlier.sizeBytes,
        }
      : {
          eventCount: earlier.eventCount + appended.eventCount,
          sizeBytes: earlier.sizeBytes + appended.sizeBytes + 1,
        }),
    generation: row.generation,
    cold: false,
    sessionKey: row.sessionKey,
  };
}

export function readTranscriptExportStatsFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  requests: readonly { sessionId: string; resume?: TranscriptExportPosition }[],
) {
  const appended = requests.map(({ sessionId, resume }) =>
    resume ? readAppendedTranscriptStatsFromDatabase(database, sessionId, resume) : undefined,
  );
  const whole = readTranscriptStatsBatchFromDatabase(
    database,
    requests.flatMap(({ sessionId }, index) => (appended[index] ? [] : [sessionId])),
    { includeGeneration: true },
  );
  return appended.map((stats) => ({
    resumable: stats !== undefined,
    stats: stats ?? whole.shift()!,
  }));
}

export function readTranscriptStatsFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): SessionTranscriptStats {
  return readTranscriptStatsBatchFromDatabase(database, [sessionId])[0]!;
}
