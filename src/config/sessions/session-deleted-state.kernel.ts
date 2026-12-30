import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { SessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.types.js";
import { clearSqliteSessionEntryPreservingWindows } from "./session-accessor.sqlite-entry-clear.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import {
  isDeletedSessionStateKey,
  matchesDeletedSessionStateKey,
  resolveDeletedSessionStateKey,
} from "./session-deleted-state-key.js";
import { deleteSessionTranscriptFtsRowsInTransaction } from "./session-transcript-fts.js";

const INLINE_DELETE_MAX_ROWS = 1_000;

export type DeletedSessionStateUnit = { sessionId?: string; maxRows: number };
export type DeletedSessionStateProgress = { rows: number; hasMore: boolean };

export function exceedsInlineSessionStateDeletion(snapshot: SessionStateDeleteSnapshot): boolean {
  return (
    (snapshot.lastSeq ?? 0) +
      (snapshot.trajectoryLastSeq ?? 0) +
      snapshot.acpParentStreamEventCount >
    INLINE_DELETE_MAX_ROWS
  );
}

export function detachDeletedSessionStateInTransaction(
  database: OpenClawAgentDatabase,
  sessionId: string,
): boolean {
  const db = getSessionKysely(database.db);
  const window = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_windows")
      .select(["session_key", "updated_at"])
      .where("session_id", "=", sessionId),
  );
  if (!window) {
    return false;
  }
  const agentId = resolveAgentIdFromSessionKey(window.session_key, database.agentId);
  const sessionKey = resolveDeletedSessionStateKey(agentId, sessionId);
  const occupied = executeSqliteQueryTakeFirstSync(
    database.db,
    db.selectFrom("session_nodes").select("session_key").where("session_key", "=", sessionKey),
  );
  if (occupied) {
    return false;
  }
  clearSqliteSessionEntryPreservingWindows(database, {
    sessionId,
    sessionKey,
    updatedAt: window.updated_at,
  });
  withSqliteDatabaseWriteScope(
    database.db,
    [window.session_key, sessionKey, sqliteSessionIdWriteScope(sessionId)],
    () => {
      for (const table of [
        "session_conversations",
        "session_pending_inputs",
        "session_input_completions",
        "session_transcript_cold_archives",
        "session_transcript_index_state",
      ] as const) {
        executeSqliteQuerySync(
          database.db,
          db.deleteFrom(table).where("session_id", "=", sessionId),
        );
      }
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_windows")
          .set({
            session_key: sessionKey,
            previous_session_id: null,
            transcript_updated_at: null,
            row_transcript_json: null,
            row_transcript_updated_at: null,
            status: null,
            primary_conversation_id: null,
            parent_session_key: null,
            spawned_by: null,
            display_name: null,
          })
          .where("session_id", "=", sessionId),
      );
    },
  );
  return true;
}

function selectDeletedSessionState(database: OpenClawAgentDatabase, sessionId?: string) {
  return executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_nodes")
      .select(["session_key", "current_session_id"])
      .where((eb) => eb("entry_valid", "=", eb.lit(-1)))
      .where((eb) => matchesDeletedSessionStateKey(eb.ref("session_key")))
      .$if(sessionId !== undefined, (query) => query.where("current_session_id", "=", sessionId!)),
  ).rows.find((row) => isDeletedSessionStateKey(row.session_key, row.current_session_id));
}

export function deleteDetachedSessionStateUnitInTransaction(
  database: OpenClawAgentDatabase,
  input: DeletedSessionStateUnit,
): DeletedSessionStateProgress {
  const target = selectDeletedSessionState(database, input.sessionId);
  if (!target) {
    return { rows: 0, hasMore: false };
  }
  const sessionId = target.current_session_id;
  const db = getSessionKysely(database.db);
  return withSqliteDatabaseWriteScope(
    database.db,
    [target.session_key, sqliteSessionIdWriteScope(sessionId)],
    () => {
      const limit = input.maxRows;
      const affected = (query: Parameters<typeof executeSqliteQuerySync>[1]) =>
        Number(executeSqliteQuerySync(database.db, query).numAffectedRows ?? 0n);
      const steps = [
        () =>
          deleteSessionTranscriptFtsRowsInTransaction(database.db, sessionId, { maxRows: limit }),
        () =>
          affected(
            db
              .deleteFrom("session_transcript_active_events")
              .where("session_id", "=", sessionId)
              .where("active_position", "in", (eb) =>
                eb
                  .selectFrom("session_transcript_active_events")
                  .select("active_position")
                  .where("session_id", "=", sessionId)
                  .orderBy("active_position")
                  .limit(limit),
              ),
          ),
        ...(["transcript_events", "trajectory_runtime_events"] as const).map(
          (table) => () =>
            affected(
              db
                .deleteFrom(table)
                .where("session_id", "=", sessionId)
                .where("seq", "in", (eb) =>
                  eb
                    .selectFrom(table)
                    .select("seq")
                    .where("session_id", "=", sessionId)
                    .orderBy("seq")
                    .limit(limit),
                ),
            ),
        ),
        () => {
          const run = executeSqliteQueryTakeFirstSync(
            database.db,
            db
              .selectFrom("acp_parent_stream_events")
              .select("run_id")
              .where("session_id", "=", sessionId)
              .limit(1),
          );
          return run
            ? affected(
                db
                  .deleteFrom("acp_parent_stream_events")
                  .where("session_id", "=", sessionId)
                  .where("run_id", "=", run.run_id)
                  .where("seq", "in", (eb) =>
                    eb
                      .selectFrom("acp_parent_stream_events")
                      .select("seq")
                      .where("session_id", "=", sessionId)
                      .where("run_id", "=", run.run_id)
                      .orderBy("seq")
                      .limit(limit),
                  ),
              )
            : 0;
        },
      ];
      for (const step of steps) {
        const rows = step();
        if (rows > 0) {
          return { rows, hasMore: true };
        }
      }
      executeSqliteQuerySync(
        database.db,
        db.deleteFrom("session_nodes").where("session_key", "=", target.session_key),
      );
      return {
        rows: 1,
        hasMore: input.sessionId === undefined && selectDeletedSessionState(database) !== undefined,
      };
    },
  );
}
