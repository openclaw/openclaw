import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { isIncognitoSessionKey } from "../../shared/incognito-session-key.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { isTranscriptV2, mayShareTranscript } from "./transcript-v2-read.js";

type ConversionDatabase = TranscriptV2Database &
  Pick<DB, "session_transcript_index_state" | "session_windows" | "transcript_events">;

function isConvertibleTranscript(database: EngineConnection, sessionId: string): boolean {
  if (!mayShareTranscript(database, sessionId)) {
    return false;
  }
  const chat = executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<ConversionDatabase>(database)
      .selectFrom("session_windows as chat")
      .innerJoin("transcript_events as event", "event.session_id", "chat.session_id")
      .leftJoin("session_transcript_index_state as state", "state.session_id", "chat.session_id")
      .select((eb) => [
        "chat.session_key",
        eb.fn.countAll<number>().as("count"),
        eb.fn.max("event.seq").as("last"),
        eb.fn.max("state.indexed_seq").as("indexed"),
      ])
      .where("chat.session_id", "=", sessionId)
      .groupBy("chat.session_key"),
  );
  return (
    chat !== undefined &&
    chat.count === chat.last + 1 &&
    (chat.indexed ?? -1) <= chat.last &&
    !isIncognitoSessionKey(chat.session_key)
  );
}

export function canShareTranscript(database: EngineConnection, sessionId: string): boolean {
  return isTranscriptV2(database, sessionId) || isConvertibleTranscript(database, sessionId);
}

export function convertTranscriptToV2(database: EngineConnection, sessionId: string): boolean {
  if (isTranscriptV2(database, sessionId)) {
    return true;
  }
  if (!isConvertibleTranscript(database, sessionId)) {
    return false;
  }
  withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(sessionId)], () =>
    executeSqliteQuerySync(
      database,
      getNodeSqliteKysely<ConversionDatabase>(database)
        .insertInto("transcript_v2_heads")
        .values({ session_id: sessionId }),
    ),
  );
  return true;
}
