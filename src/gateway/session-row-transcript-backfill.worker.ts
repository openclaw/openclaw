import { readSessionTranscriptBoundedMessageTailPageFromProjection } from "../config/sessions/session-accessor.sqlite-active-events-read.js";
import { withCurrentProjectionSnapshot } from "../config/sessions/session-accessor.sqlite-active-projection.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.sqlite-contract.js";
import { preserveSessionEntryCacheAcrossWrite } from "../config/sessions/session-accessor.sqlite-entry-cache.js";
import {
  getActiveTranscriptKysely,
  readProjectionTranscriptPayload,
  readSnapshotEventRows,
  type CurrentTranscriptProjection,
  type SessionTranscriptBoundedMessageTailPage,
} from "../config/sessions/session-accessor.sqlite-projection-read.js";
import { iterateVisibleMessageMetadata } from "../config/sessions/session-accessor.sqlite-reset-window.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { SessionTranscriptColdError } from "../config/sessions/session-transcript-cold-error.js";
import {
  isSessionTranscriptProjectionUnavailableError,
  SessionTranscriptStorageUnavailableError,
} from "../config/sessions/session-transcript-projection-error.js";
import { transcriptEventReadBytesSql } from "../config/sessions/session-transcript-read-bytes.js";
import { transcriptPredicateSql } from "../config/sessions/transcript-payload.js";
import { executeSqliteQuerySync, executeSqliteQueryTakeFirstSync } from "../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { readSessionTranscriptTerminalModelFromTail } from "../sessions/transcript-terminal-model.js";
import type { OpenClawAgentDatabase } from "../state/openclaw-agent-db-contract.js";
import { projectSessionDisplayMessage } from "./session-display-projection.js";
import type { SessionRowTranscriptReadParams } from "./session-row-transcript-backfill.types.js";
import {
  EMPTY_SESSION_ROW_TRANSCRIPT_PROJECTION,
  projectSessionRowAssistantMessage,
  readStoredSessionRowTranscriptProjection,
  sessionRowPreviewMessage,
  SESSION_ROW_TRANSCRIPT_PREVIEW_MAX_BYTES,
  SESSION_ROW_TRANSCRIPT_TERMINAL_MAX_BYTES,
  type SessionRowTranscriptProjection,
} from "./session-row-transcript-preview.js";

function readSessionRowPreviewEventsFromProjection(
  projection: CurrentTranscriptProjection,
  tail: SessionTranscriptBoundedMessageTailPage,
  options: { maxMessages: number; maxBytes: number },
): TranscriptEvent[] {
  const suffix = tail.events.slice(tail.events.length - tail.newestContiguousEventCount);
  if (projection.state.activeEventCount === projection.state.activeMessageCount) {
    return suffix.map(({ event }) => event);
  }
  const excluded = tail.totalMessages - suffix.length - 1;
  const preceding =
    excluded >= 0
      ? Array.from(iterateVisibleMessageMetadata(projection, excluded, excluded + 1))[0]?.event_seq
      : undefined;
  const id = projection.resolved.sessionId;
  const db = getActiveTranscriptKysely(projection.database);
  const connection = projection.database.db;
  const recent = db
    .selectFrom("transcript_event_identities")
    .select("seq")
    .where("session_id", "=", id)
    .where("event_type", "=", "custom_message")
    .where("seq", ">", Math.max(tail.snapshot.boundarySeq ?? -1, preceding ?? -1))
    .orderBy("seq", "desc")
    .limit(options.maxMessages + 1)
    .as("recent");
  const rows = executeSqliteQuerySync(
    connection,
    db
      .selectFrom(recent)
      .leftJoin("session_transcript_active_events as active", (join) =>
        join.on("active.session_id", "=", id).onRef("active.event_seq", "=", "recent.seq"),
      )
      .innerJoin("transcript_events as event", (join) =>
        join.on("event.session_id", "=", id).onRef("event.seq", "=", "recent.seq"),
      )
      .select([
        "recent.seq",
        "active.active_position",
        transcriptEventReadBytesSql("event").as("bytes"),
        transcriptPredicateSql(connection, "navigation_display", "event").as("display"),
      ])
      .orderBy("recent.seq", "desc"),
  ).rows;
  let uncertainThrough = rows[options.maxMessages]?.seq ?? -1;
  const markers: number[] = [];
  let remaining = options.maxBytes;
  for (const row of rows.slice(0, options.maxMessages)) {
    if (row.active_position === null || row.display !== 1) {
      continue;
    }
    if (row.bytes + 1 > remaining) {
      uncertainThrough = row.seq;
      break;
    }
    markers.push(row.seq);
    remaining -= row.bytes + 1;
  }
  const events = suffix
    .filter(({ eventSeq }) => eventSeq > uncertainThrough)
    .map(({ eventSeq, event }) => ({ eventSeq, event }));
  for (const row of markers.length ? readSnapshotEventRows(projection, markers) : []) {
    const event: unknown = JSON.parse(readProjectionTranscriptPayload(projection, row, row.seq));
    events.push({ eventSeq: row.seq, event });
  }
  return events.toSorted((left, right) => left.eventSeq - right.eventSeq).map(({ event }) => event);
}

function readCurrentTerminalPreview(projection: CurrentTranscriptProjection) {
  const { database, resolved, state, version } = projection;
  if (version.updatedAt === null || !state.activeMessageCount) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_windows as window")
      .innerJoin("transcript_event_identities as head", "head.session_id", "window.session_id")
      .select(["window.row_transcript_json", "window.row_transcript_updated_at"])
      .where("window.session_id", "=", resolved.sessionId)
      .where("window.transcript_updated_at", "=", version.updatedAt)
      .where("head.seq", "=", state.indexedSeq)
      .where("head.event_type", "=", "message"),
  );
  const stored = readStoredSessionRowTranscriptProjection({
    json: row?.row_transcript_json,
    updatedAt: row?.row_transcript_updated_at,
    transcriptUpdatedAt: version.updatedAt,
    indexedSeq: state.indexedSeq,
  });
  return stored?.hasMessages &&
    stored.terminalModel &&
    stored.lastAssistantMessage &&
    stored.lastAssistantMessage !== "unknown" &&
    stored.lastAssistantMessage.text === stored.lastMessagePreview
    ? stored
    : undefined;
}

export function readSessionRowTranscriptFieldsInDatabase(
  database: CurrentTranscriptProjection["database"],
  params: SessionRowTranscriptReadParams,
  persist?: (
    fields: SessionRowTranscriptProjection,
    updatedAt: CurrentTranscriptProjection["version"]["updatedAt"],
  ) => void,
): SessionRowTranscriptProjection | undefined {
  const transcriptScope = { ...params, agentId: params.storeAgentId ?? params.agentId };
  try {
    return withCurrentProjectionSnapshot(
      transcriptScope,
      (projection) => {
        const stored = persist && readCurrentTerminalPreview(projection);
        if (stored) {
          return stored;
        }
        const options = {
          maxMessages: 20,
          maxBytes: SESSION_ROW_TRANSCRIPT_PREVIEW_MAX_BYTES,
          offset: 0,
        };
        const tail = readSessionTranscriptBoundedMessageTailPageFromProjection(projection, options);
        const terminalTail =
          tail.newestContiguousEventCount >= Math.min(8, tail.totalMessages)
            ? tail
            : readSessionTranscriptBoundedMessageTailPageFromProjection(projection, {
                maxMessages: 8,
                maxBytes: SESSION_ROW_TRANSCRIPT_TERMINAL_MAX_BYTES,
                offset: 0,
              });
        const fields: SessionRowTranscriptProjection = {
          ...EMPTY_SESSION_ROW_TRANSCRIPT_PROJECTION,
          hasMessages: tail.totalMessages > 0,
          terminalModel: readSessionTranscriptTerminalModelFromTail(
            terminalTail.events,
            Math.min(8, terminalTail.newestContiguousEventCount),
          ),
          indexedSeq: projection.state.indexedSeq < 0 ? null : projection.state.indexedSeq,
        };
        const events = readSessionRowPreviewEventsFromProjection(projection, tail, options);
        for (const event of events.toReversed()) {
          const projected = projectSessionDisplayMessage(sessionRowPreviewMessage(event), {
            flattenMarkdown: true,
          });
          if (!projected) {
            continue;
          }
          fields.lastMessagePreview ??= Buffer.from(projected.text, "utf16le").toString("utf16le");
          if (projected.role === "assistant") {
            fields.lastAssistantMessage = projectSessionRowAssistantMessage(event, projected.text);
            break;
          }
        }
        persist?.(fields, projection.version.updatedAt);
        return fields;
      },
      { transaction: database },
    );
  } catch (error) {
    if (
      isSessionTranscriptProjectionUnavailableError(error) ||
      error instanceof SessionTranscriptStorageUnavailableError ||
      error instanceof SessionTranscriptColdError
    ) {
      return undefined;
    }
    throw error;
  }
}

export function backfillSessionRowTranscriptFieldsInDatabase(
  database: OpenClawAgentDatabase,
  params: SessionRowTranscriptReadParams,
): SessionRowTranscriptProjection | undefined {
  return readSessionRowTranscriptFieldsInDatabase(database, params, (fields, updatedAt) =>
    preserveSessionEntryCacheAcrossWrite(database, () => {
      executeSqliteQuerySync(
        database.db,
        getSessionKysely(database.db)
          .updateTable("session_windows")
          .set({
            row_transcript_json: JSON.stringify(fields),
            row_transcript_updated_at: updatedAt,
          })
          .where("session_id", "=", params.sessionId),
      );
    }),
  );
}

/** Isolate just the display projection, after the terminal owner/preimage checks.
 * The primary row, commit grant and receipt are never inside this recovery scope.
 */
export function readOptionalTerminalActivityInDatabase(
  database: OpenClawAgentDatabase,
  params: SessionRowTranscriptReadParams,
) {
  const db = database.db;
  if (!isPostgresSqlConnection(db) || !db.isTransaction) {
    throw new Error("Terminal activity requires its owning PostgreSQL transaction");
  }
  // Pair SQL rollback with the corresponding cache/publication rollback. Failure
  // to recover the savepoint or an unknown native outcome must still fail closed.
  const unavailable = new Error("rolled back optional terminal activity");
  db.exec("SAVEPOINT openclaw_terminal_activity");
  try {
    return withSqlitePostCommitPublications(db, () => {
      let timestamp: number | undefined;
      try {
        const preview = backfillSessionRowTranscriptFieldsInDatabase(
          database,
          params,
        )?.lastAssistantMessage;
        timestamp =
          preview && typeof preview !== "string" ? Math.trunc(preview.timestamp) : undefined;
      } catch (error) {
        if (hasSqliteWorkerOutcomeUnknown(error) || !db.isOpen || !db.isTransaction) {
          throw error;
        }
        db.exec("ROLLBACK TO SAVEPOINT openclaw_terminal_activity");
        db.exec("RELEASE SAVEPOINT openclaw_terminal_activity");
        throw unavailable;
      }
      db.exec("RELEASE SAVEPOINT openclaw_terminal_activity");
      return timestamp;
    });
  } catch (error) {
    if (error !== unavailable) {
      throw error;
    }
    return undefined;
  }
}
