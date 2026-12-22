import { sql } from "kysely";
import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  TRANSCRIPT_V2_HEADS,
  type TranscriptV2Database,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";

export function hasTranscriptV2Storage(database: EngineConnection): boolean {
  return !isPostgresSqlConnection(database) && tableExists(database, TRANSCRIPT_V2_HEADS);
}

export function isTranscriptV2(database: EngineConnection, sessionId: string): boolean {
  return (
    hasTranscriptV2Storage(database) &&
    executeSqliteQueryTakeFirstSync(
      database,
      getNodeSqliteKysely<TranscriptV2Database>(database)
        .selectFrom("transcript_v2_heads")
        .select("session_id")
        .where("session_id", "=", sessionId),
    ) !== undefined
  );
}

export function assertTranscriptV2Coverage(database: EngineConnection, sessionId: string): void {
  if (!hasTranscriptV2Storage(database)) {
    return;
  }
  const db = getNodeSqliteKysely<
    TranscriptV2Database & Pick<DB, "transcript_events" | "session_transcript_cold_archives">
  >(database);
  const head = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("transcript_v2_heads")
      .select("next_seq")
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom("session_transcript_cold_archives as archive")
              .select("archive.session_id")
              .whereRef("archive.session_id", "=", "transcript_v2_heads.session_id"),
          )
          .as("cold"),
      )
      .where("session_id", "=", sessionId),
  );
  if (!head) {
    return;
  }
  const rows = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("transcript_events")
      .select((eb) => [eb.fn.countAll<number>().as("count"), eb.fn.max("seq").as("last")])
      .where("session_id", "=", sessionId),
  );
  if (!rows || rows.count !== head.next_seq || (rows.last ?? -1) !== head.next_seq - 1) {
    throw new Error("Incomplete V2 transcript: missing logical positions");
  }
  if (head.cold) {
    return;
  }
  const missing = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom(
        sql
          .table("transcript_v2_logical_events")
          .$castTo<DB["transcript_events"]>()
          .as("transcript_events"),
      )
      .select("seq")
      .where("session_id", "=", sessionId)
      .where("event_json", "is", null)
      .where("event_zstd", "is", null)
      .limit(1),
  );
  if (missing) {
    throw new Error("Incomplete V2 transcript: missing shared payload");
  }
}
