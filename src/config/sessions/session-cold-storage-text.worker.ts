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
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { TranscriptFtsDatabase, TranscriptFtsEntry } from "./session-transcript-fts.js";
import { TRANSCRIPT_INSERT_BATCH_SIZE } from "./transcript-payload.js";

function insertOlderIdentities(
  db: EngineConnection,
  sessionId: string,
  messageIds: readonly (string | null)[],
  reserve = messageIds.length,
): number {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  const lowest = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("session_transcript_fts_rows")
      .select((eb) => eb.fn.min<number | string | null>("id").as("id")),
  )?.id;
  const firstId = Math.min(1, Number(lowest ?? 1)) - reserve;
  executeSqliteQuerySync(
    db,
    kysely.insertInto("session_transcript_fts_rows").values(
      messageIds.map((message_id, index) => ({
        id: firstId + index,
        session_id: sessionId,
        message_id,
      })),
    ),
  );
  return firstId;
}

export function insertOlderSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  entries: readonly TranscriptFtsEntry[],
  reserve: number,
): void {
  const kysely = getNodeSqliteKysely<TranscriptFtsDatabase>(db);
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    for (let offset = 0; offset < entries.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
      const batch = entries.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
      const messageIds = batch.map((entry) => entry.messageId);
      const last = executeSqliteQueryTakeFirstSync(
        db,
        kysely
          .selectFrom("session_transcript_fts_rows")
          .select((eb) => eb.fn.max<number | string>("id").as("id"))
          .where("session_id", "=", sessionId),
      )?.id;
      const ceiling =
        last === undefined || last === null
          ? undefined
          : executeSqliteQueryTakeFirstSync(
              db,
              kysely
                .selectFrom("session_transcript_fts_rows")
                .select("id")
                .where("id", ">", Number(last))
                .where("session_id", "!=", sessionId)
                .orderBy("id")
                .limit(1),
            );
      let firstId: number;
      if (
        last !== undefined &&
        last !== null &&
        (ceiling === undefined || Number(last) + messageIds.length < ceiling.id)
      ) {
        firstId = Number(last) + 1;
        executeSqliteQuerySync(
          db,
          kysely.insertInto("session_transcript_fts_rows").values(
            messageIds.map((message_id, index) => ({
              id: firstId + index,
              session_id: sessionId,
              message_id,
            })),
          ),
        );
      } else {
        firstId = insertOlderIdentities(
          db,
          sessionId,
          messageIds,
          Math.max(reserve, messageIds.length),
        );
      }
      executeSqliteQuerySync(
        db,
        kysely.insertInto("session_transcript_fts").values(
          batch.map((entry, index) => ({
            rowid: firstId + index,
            text: entry.text,
            session_id: sessionId,
            message_id: entry.messageId,
            role: entry.role,
            timestamp: entry.timestamp,
          })),
        ),
      );
    }
  });
}

export function completeSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
): void {
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    executeSqliteQuerySync(
      db,
      getNodeSqliteKysely<Pick<DB, "session_transcript_cold_archives">>(db)
        .updateTable("session_transcript_cold_archives")
        .set({ text_indexed_at: Date.now() })
        .where("session_id", "=", sessionId)
        .where("text_indexed_at", "is", null),
    );
  });
}
