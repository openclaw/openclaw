import { expressionBuilder } from "kysely";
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
import {
  deleteSessionTranscriptFtsRowsInTransaction,
  SESSION_TRANSCRIPT_TEXT_COMPLETE_ID,
  SESSION_TRANSCRIPT_TEXT_PENDING_ID,
  type TranscriptFtsDatabase,
  type TranscriptFtsEntry,
} from "./session-transcript-fts.js";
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

export function clearSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  maxRows: number,
  reserve: number,
): number {
  const eb = expressionBuilder<TranscriptFtsDatabase, "session_transcript_fts_rows">();
  const deleted = deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, {
    maxRows,
    condition: eb.or([
      eb("message_id", "is", null),
      eb("message_id", "!=", SESSION_TRANSCRIPT_TEXT_PENDING_ID),
    ]),
  });
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    const pending = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<TranscriptFtsDatabase>(db)
        .selectFrom("session_transcript_fts_rows")
        .select("id")
        .where("session_id", "=", sessionId)
        .where("message_id", "=", SESSION_TRANSCRIPT_TEXT_PENDING_ID),
    );
    if (!pending) {
      insertOlderIdentities(db, sessionId, [SESSION_TRANSCRIPT_TEXT_PENDING_ID], reserve + 1);
    }
  });
  return deleted;
}

export function insertOlderSessionTranscriptTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  entries: readonly TranscriptFtsEntry[],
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
        (ceiling === undefined || Number(last) + messageIds.length < Number(ceiling.id))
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
        firstId = insertOlderIdentities(db, sessionId, messageIds);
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
  deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, {
    messageIds: [SESSION_TRANSCRIPT_TEXT_PENDING_ID],
  });
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
    const complete = executeSqliteQueryTakeFirstSync(
      db,
      getNodeSqliteKysely<TranscriptFtsDatabase>(db)
        .selectFrom("session_transcript_fts_rows")
        .select("id")
        .where("session_id", "=", sessionId)
        .where("message_id", "=", SESSION_TRANSCRIPT_TEXT_COMPLETE_ID),
    );
    if (!complete) {
      insertOlderIdentities(db, sessionId, [SESSION_TRANSCRIPT_TEXT_COMPLETE_ID]);
    }
  });
}
