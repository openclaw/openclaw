import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { iterateSessionColdRecords } from "./session-cold-storage-chunks.js";
import { writeSessionColdRecordsInTransaction } from "./session-cold-storage-records.js";
import { deleteSessionTranscriptFtsRowsInTransaction } from "./session-transcript-fts.js";
import {
  reconcileSessionTranscriptIndexInTransaction,
  sessionTranscriptIndexNeedsReconcile,
} from "./session-transcript-index.js";
import {
  iterateTranscriptPayloadRows,
  TRANSCRIPT_PAYLOAD_SLICE_BYTES,
} from "./session-transcript-read-bytes.js";
import {
  prepareColdTranscriptPayload,
  readTranscriptPayload,
  type TranscriptPayloadRecord,
} from "./transcript-payload.js";

type ColdDatabase = Pick<OpenClawAgentDatabase, "db" | "path">;

/** Archival keeps the SQL selector's identities and active path while dropping eligible bodies. */
export function retainSessionColdNavigationInTransaction(
  database: ColdDatabase,
  sessionId: string,
  afterSeq: number,
  maxRows: number,
): { rows: number; afterSeq: number; phaseComplete?: true } {
  const db = getNodeSqliteKysely<DB>(database.db);
  const rows = [];
  let bytes = 0;
  for (const row of iterateTranscriptPayloadRows(
    database.db,
    sessionId,
    (page) =>
      page
        .select(["event_json", "event_zstd", "event_utf8_bytes", "navigation_json"])
        .limit(maxRows),
    { afterSeq },
  )) {
    rows.push(row);
    bytes += row.event_json === null ? (row.payload_bytes ?? 0) : Buffer.byteLength(row.event_json);
    if (bytes >= TRANSCRIPT_PAYLOAD_SLICE_BYTES || rows.length >= maxRows) {
      break;
    }
  }
  if (rows.length === 0) {
    return { rows: 0, afterSeq };
  }
  const lastSeq = rows.at(-1)!.seq;
  executeSqliteQuerySync(
    database.db,
    db
      .deleteFrom("session_transcript_active_event_facts")
      .where("session_id", "=", sessionId)
      .where("seq", ">", afterSeq)
      .where("seq", "<=", lastSeq),
  );
  executeSqliteQuerySync(
    database.db,
    db
      .updateTable("transcript_events")
      .set({ event_json: null, event_zstd: null })
      .where("session_id", "=", sessionId)
      .where("navigation_json", "is not", null)
      .where("seq", ">", afterSeq)
      .where("seq", "<=", lastSeq),
  );
  const update = prepareSqliteQuerySync<TranscriptPayloadRecord & { seq: number }>(
    database.db,
    (parameter) =>
      db
        .updateTable("transcript_events")
        .set({
          event_json: parameter((row) => row.event_json),
          event_zstd: parameter((row) => row.event_zstd),
          event_utf8_bytes: parameter((row) => row.event_utf8_bytes),
          navigation_json: parameter((row) => row.navigation_json),
          navigation_type: parameter((row) => row.navigation_type),
          navigation_custom_type: parameter((row) => row.navigation_custom_type),
          navigation_display: parameter((row) => row.navigation_display),
          message_role: parameter((row) => row.message_role),
          navigation_last_type: parameter((row) => row.navigation_last_type),
          navigation_last_custom_type: parameter((row) => row.navigation_last_custom_type),
          navigation_valid: parameter((row) => row.navigation_valid),
        })
        .where("session_id", "=", sessionId)
        .where(
          "seq",
          "=",
          parameter((row) => row.seq),
        ),
  );
  for (const row of rows) {
    if (row.navigation_json !== null) {
      continue;
    }
    update({
      seq: row.seq,
      ...prepareColdTranscriptPayload(database.db, readTranscriptPayload(row)),
    });
  }
  if (rows.length < maxRows && bytes < TRANSCRIPT_PAYLOAD_SLICE_BYTES) {
    return { rows: rows.length, afterSeq: lastSeq, phaseComplete: true };
  }
  return { rows: rows.length, afterSeq: lastSeq };
}

/** Doctor commits each verified archive independently; rollback leaves it eligible for retry. */
export function backfillSessionColdNavigationInTransaction(
  database: ColdDatabase,
  archive: Omit<SessionColdArchive, "archive_blob">,
): void {
  if (!database.db.isTransaction) {
    throw new Error("Cold navigation migration requires its owner's transaction");
  }
  writeSessionColdRecordsInTransaction(
    database,
    archive.session_id,
    iterateSessionColdRecords(database.db, database.path, archive),
    "navigation",
  );
  if (sessionTranscriptIndexNeedsReconcile(database.db, archive.session_id)) {
    // Older archives can lack a qualified index. Only that repair needs the canonical bodies.
    const db = getNodeSqliteKysely<DB>(database.db);
    const hydrate = prepareSqliteQuerySync<{ seq: number; event_json: string }>(
      database.db,
      (parameter) =>
        db
          .updateTable("transcript_events")
          .set({ event_json: parameter((row) => row.event_json) })
          .where("session_id", "=", archive.session_id)
          .where(
            "seq",
            "=",
            parameter((row) => row.seq),
          )
          .where("navigation_json", "is not", null),
    );
    for (const record of iterateSessionColdRecords(database.db, database.path, archive)) {
      if (record.kind === "event") {
        hydrate(record.row);
      }
    }
    reconcileSessionTranscriptIndexInTransaction(database.db, archive.session_id);
    executeSqliteQuerySync(
      database.db,
      db
        .updateTable("transcript_events")
        .set({ event_json: null })
        .where("session_id", "=", archive.session_id)
        .where("navigation_json", "is not", null),
    );
  }
  deleteSessionTranscriptFtsRowsInTransaction(database.db, archive.session_id);
}
