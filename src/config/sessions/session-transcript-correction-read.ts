import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type {
  SessionTranscriptEventRow,
  SessionTranscriptWriteScope,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

/** Correction owns the full tail; stream decoded bodies because replacement needs every event. */
export function loadTranscriptCorrectionEventRowsAfterSeqSync(
  scope: SessionTranscriptWriteScope,
  afterSeq: number,
): SessionTranscriptEventRow[] {
  const resolved = resolveSqliteTranscriptScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  return readHotSessionTranscriptSnapshot(database, resolved.sessionId, "incremental", () => {
    const db = getSessionKysely(database.db);
    const rows: SessionTranscriptEventRow[] = [];
    for (const row of iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select([transcriptEventJsonSql(database.db).as("event_json"), "seq"])
        .where("session_id", "=", resolved.sessionId)
        .where("seq", ">", afterSeq)
        .orderBy("seq", "asc"),
    )) {
      const event = JSON.parse(row.event_json) as TranscriptEvent; // SAFETY: transcript writers persist canonical event JSON.
      rows.push({ event, seq: sqliteNumber(row.seq) });
    }
    return rows;
  });
}
