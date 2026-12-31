import type { DatabaseSync } from "node:sqlite";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseSiblingWriteRevision,
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import {
  getAdmittedSqliteSchemaFacts,
  installSqliteTempTrackingSchema,
} from "../../infra/sqlite-schema-facts.js";
import {
  compareTranscriptSessionIds,
  didTranscriptIndexTraversalAdvance,
  type TranscriptIndexBacklogRequest,
  type TranscriptIndexProgress,
  type TranscriptIndexScan,
} from "./session-transcript-index-maintenance.js";
import {
  classifyTranscriptIndexSessions,
  projectionTables,
  trackedPageSeeks,
  TRANSCRIPT_INDEX_PAGE_SESSIONS as MAX_SESSIONS,
  type StatusDatabase,
} from "./session-transcript-index-scan.worker.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  listSessionsNeedingTranscriptIndexReconcile,
} from "./session-transcript-index.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

const observedTables = ["session_windows", ...projectionTables, "transcript_events"] as const;
const MAX_ORPHAN_ROWS = 512;
const installations = new WeakMap<DatabaseSync, { schemaVersion?: number }>();

function installStatusTracking(db: DatabaseSync, schemaVersion: number): void {
  let installation = installations.get(db);
  if (!installation) {
    installation = {};
    installations.set(db, installation);
    const retained = installation;
    registerNodeSqliteDisposeCallback(db, () => {
      retained.schemaVersion = undefined;
    });
  }
  if (installation.schemaVersion === schemaVersion) {
    return;
  }
  // sqlite-allow-raw -- Keep TEMP tracking writes off disk while holding the agent writer.
  db.exec("PRAGMA temp.journal_mode = MEMORY; PRAGMA temp.cache_size = -16384;");
  installSqliteTempTrackingSchema(db, {
    statusTable: "openclaw_transcript_index_status",
    pendingTable: "openclaw_transcript_index_pending",
    pendingIndex: "openclaw_transcript_index_pending_state",
    observedTables,
  });
  stageSqliteTransactionState(db, {
    stage: () => {
      installation.schemaVersion = schemaVersion;
    },
    rollback: () => {
      installation.schemaVersion = undefined;
    },
    commit: () => {},
  });
}

export function maintainSessionTranscriptIndexStatus(
  db: EngineConnection,
  readinessOnly = false,
  backlog?: TranscriptIndexBacklogRequest,
  scan?: TranscriptIndexScan,
): TranscriptIndexProgress & { sessionIds: string[] } {
  if (!db.isTransaction) {
    throw new Error("Transcript projection status requires its writer transaction");
  }
  if (isPostgresSqlConnection(db)) {
    deleteOrphanedTranscriptIndexRowsInTransaction(db);
    const sessionIds = listSessionsNeedingTranscriptIndexReconcile(db, MAX_SESSIONS + 1);
    return {
      sessionIds: sessionIds.slice(0, readinessOnly ? 1 : MAX_SESSIONS),
      hasMore: sessionIds.length > MAX_SESSIONS,
      traversalComplete: true,
    };
  }
  const siblingWriteRevision = readSqliteDatabaseSiblingWriteRevision(db);
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (!schema) {
    throw new Error("Transcript projection status requires admitted schema facts");
  }
  installStatusTracking(db, schema.schemaVersion);
  const kysely = getTranscriptKysely<StatusDatabase>(db);
  const temporary = kysely.withSchema("temp");
  const state = executeSqliteQueryTakeFirstSync(
    db,
    temporary.selectFrom("openclaw_transcript_index_status").selectAll().where("id", "=", 1),
  )!;
  const resetPending = state.schema_version !== schema.schemaVersion;
  if (resetPending) {
    executeSqliteQuerySync(db, temporary.deleteFrom("openclaw_transcript_index_pending"));
    state.complete = 0;
    state.after_session = null;
    state.sibling_write_revision = siblingWriteRevision ?? -1;
  } else if (state.complete && state.sibling_write_revision !== siblingWriteRevision) {
    state.complete = 0;
    state.after_session = null;
    state.sibling_write_revision = siblingWriteRevision ?? -1;
  }
  const currentTraversal = () => ({
    schemaVersion: schema.schemaVersion,
    completedTraversals: state.completed_traversals,
    ...(state.complete || state.after_session === null
      ? {}
      : {
          position: {
            after: state.after_session,
            siblingWriteRevision: state.sibling_write_revision,
          },
        }),
  });
  let statusChanged = resetPending || !state.complete;
  const candidates = new Set(
    resetPending
      ? []
      : executeSqliteQuerySync(
          db,
          temporary
            .selectFrom("openclaw_transcript_index_pending")
            .select("session_id")
            .where("state", "=", 0)
            .orderBy("session_id")
            .limit(state.complete ? MAX_SESSIONS : MAX_SESSIONS / 2),
        ).rows.map((row) => row.session_id),
  );
  let reachedTraversalEnd = false;
  if (!state.complete) {
    const seeks = trackedPageSeeks(db);
    const canHandOff = backlog && !backlog.previous && !scan && state.after_session !== null;
    const limit = canHandOff ? MAX_SESSIONS + 1 : MAX_SESSIONS;
    const scanned =
      scan &&
      state.after_session !== null &&
      scan.from.after === state.after_session &&
      scan.from.siblingWriteRevision === state.sibling_write_revision &&
      scan.from.schemaVersion === schema.schemaVersion &&
      scan.from.completedTraversals === state.completed_traversals
        ? scan
        : undefined;
    const batch = scanned
      ? // Sessions already queued in the scanned range must be rechecked too.
        [
          ...new Set([
            ...scanned.sessionIds,
            ...executeSqliteQuerySync(
              db,
              temporary
                .selectFrom("openclaw_transcript_index_pending")
                .select("session_id")
                .where("session_id", ">", scanned.from.after)
                // A finished scan covers the rest, including queued sessions deleted since.
                .$if(!scanned.end, (query) => query.where("session_id", "<=", scanned.through))
                .orderBy("session_id")
                .limit(MAX_SESSIONS + 1),
            ).rows.map((row) => row.session_id),
          ]),
        ]
          .toSorted(compareTranscriptSessionIds)
          .map((session_id) => ({ session_id }))
      : (state.after_session === null
          ? seeks.first()
          : seeks.after({ after: state.after_session, limit })
        ).rows;
    let consumed = 0;
    let through = state.after_session;
    for (const row of batch) {
      if (candidates.size === MAX_SESSIONS && !candidates.has(row.session_id)) {
        break;
      }
      through = row.session_id;
      candidates.add(row.session_id);
      consumed++;
    }
    const consumedAll = consumed === batch.length;
    if (canHandOff && !consumedAll) {
      return {
        sessionIds: [],
        hasMore: true,
        traversalComplete: false,
        traversal: currentTraversal(),
      };
    }
    state.after_session = scanned && consumedAll ? scanned.through : through;
    if (consumedAll && (scanned ? scanned.end : batch.length < limit)) {
      state.complete = 1;
      reachedTraversalEnd = true;
      state.completed_traversals++;
    }
  }
  const classified = classifyTranscriptIndexSessions(db, [...candidates]);
  const orphanIds = classified
    .filter((row) => row.needs_reconcile === null)
    .map((row) => row.session_id!);
  let unfinishedFrom = orphanIds.length;
  if (orphanIds.length > 0) {
    const stored = getNodeSqliteKysely<StatusDatabase>(db);
    for (const table of projectionTables) {
      const rows = executeSqliteQuerySync(
        db,
        stored
          .selectFrom(table)
          .select(["session_id", "rowid as rowId"])
          .where("session_id", "in", orphanIds)
          .orderBy("session_id")
          .limit(MAX_ORPHAN_ROWS + 1),
      ).rows;
      const overflow = rows[MAX_ORPHAN_ROWS];
      if (overflow) {
        unfinishedFrom = Math.min(unfinishedFrom, orphanIds.indexOf(overflow.session_id));
      }
      const selected = rows.slice(0, MAX_ORPHAN_ROWS);
      if (selected.length > 0) {
        withSqliteDatabaseWriteScope(
          db,
          selected.map((row) => sqliteSessionIdWriteScope(row.session_id)),
          () =>
            executeSqliteQuerySync(
              db,
              stored.deleteFrom(table).where(
                "rowid",
                "in",
                selected.map((orphanRow) => orphanRow.rowId),
              ),
            ),
        );
      }
    }
  }
  const unfinished = new Set(orphanIds.slice(unfinishedFrom));
  const pending = classified
    .filter((row) => row.needs_reconcile || unfinished.has(row.session_id!))
    .map((row) => ({
      session_id: row.session_id!,
      state: unfinished.has(row.session_id!) ? 0 : 1,
    }));
  if (candidates.size > 0) {
    executeSqliteQuerySync(
      db,
      temporary
        .deleteFrom("openclaw_transcript_index_pending")
        .where("session_id", "in", [...candidates]),
    );
  }
  if (pending.length > 0) {
    executeSqliteQuerySync(
      db,
      temporary.insertInto("openclaw_transcript_index_pending").values(pending),
    );
  }
  const hasUnknown =
    state.complete !== 0 &&
    (resetPending
      ? pending.some((row) => row.state === 0)
      : executeSqliteQueryTakeFirstSync(
          db,
          temporary
            .selectFrom("openclaw_transcript_index_pending")
            .select("session_id")
            .where("state", "=", 0)
            .limit(1),
        ) !== undefined);
  const traversalComplete =
    siblingWriteRevision !== undefined &&
    (reachedTraversalEnd || (state.complete !== 0 && !hasUnknown));
  if (
    state.complete &&
    (state.sibling_write_revision !== siblingWriteRevision || (hasUnknown && !reachedTraversalEnd))
  ) {
    state.complete = 0;
    state.after_session = null;
    state.sibling_write_revision = siblingWriteRevision ?? -1;
    statusChanged = true;
  }
  if (statusChanged) {
    executeSqliteQuerySync(
      db,
      temporary
        .updateTable("openclaw_transcript_index_status")
        .set({
          sibling_write_revision: state.sibling_write_revision,
          schema_version: schema.schemaVersion,
          complete: state.complete,
          after_session: state.after_session,
          completed_traversals: state.completed_traversals,
        })
        .where("id", "=", 1),
    );
  }
  const progress = {
    hasMore: siblingWriteRevision === undefined || !state.complete || hasUnknown,
    traversalComplete,
    traversal: currentTraversal(),
  };
  if (
    backlog &&
    progress.hasMore &&
    !traversalComplete &&
    !didTranscriptIndexTraversalAdvance(backlog.previous, progress.traversal)
  ) {
    return { ...progress, sessionIds: [] };
  }
  const sessionIds = resetPending
    ? pending.filter((row) => row.state === 1).map((row) => row.session_id)
    : executeSqliteQuerySync(
        db,
        temporary
          .selectFrom("openclaw_transcript_index_pending")
          .select("session_id")
          .where("state", "=", 1)
          .orderBy("session_id")
          .$if(readinessOnly, (query) => query.limit(1)),
      ).rows.map((row) => row.session_id);
  return {
    sessionIds,
    ...(readinessOnly && !traversalComplete && pending.some((row) => row.state === 1)
      ? { foundPendingInBatch: true }
      : {}),
    ...progress,
  };
}
