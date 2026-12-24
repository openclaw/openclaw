import type { DatabaseSync } from "node:sqlite";
import type { RawBuilder } from "kysely";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
  sqliteStringSetEntries,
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
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  didTranscriptIndexTraversalAdvance,
  type TranscriptIndexBacklogRequest,
  type TranscriptIndexProgress,
} from "./session-transcript-index-maintenance.js";
import {
  deleteOrphanedTranscriptIndexRowsInTransaction,
  listSessionsNeedingTranscriptIndexReconcile,
  selectSessionTranscriptIndexStatus,
} from "./session-transcript-index.js";
import { createTranscriptQueryCache, getTranscriptKysely } from "./transcript-v2-reads.js";

const projectionTables = [
  "session_transcript_active_events",
  "session_transcript_fts_rows",
  "session_transcript_index_state",
] as const;
const observedTables = ["session_windows", ...projectionTables, "transcript_events"] as const;
const scanTables = [
  "session_windows",
  ...projectionTables,
  "openclaw_transcript_index_pending",
] as const;
const MAX_SESSIONS = 128;
const MAX_ORPHAN_ROWS = 512;
const installations = new WeakMap<DatabaseSync, { schemaVersion?: number }>();

type StatusDatabase = Pick<DB, "session_windows" | "transcript_events"> & {
  [Table in (typeof projectionTables)[number]]: DB[Table] & { rowid: number };
} & {
  openclaw_transcript_index_status: {
    id: number;
    sibling_write_revision: number;
    schema_version: number;
    complete: number;
    after_session: string | null;
    completed_traversals: number;
  };
  openclaw_transcript_index_pending: { session_id: string; state: number };
};

const admissionSeeks = createTranscriptQueryCache((db) => {
  const kysely = getTranscriptKysely<StatusDatabase>(db);
  const selectBatch = (after?: RawBuilder<string>) => {
    const [first, ...remaining] = scanTables.map((table) => {
      const source =
        table === "openclaw_transcript_index_pending" ? kysely.withSchema("temp") : kysely;
      // A range scan already yields distinct IDs on these three primary keys.
      // Event and FTS rows still need to skip over repeated IDs.
      if (
        table === "session_windows" ||
        table === "session_transcript_index_state" ||
        table === "openclaw_transcript_index_pending"
      ) {
        let page = source.selectFrom(table).select("session_id");
        if (after) {
          page = page.where("session_id", ">", after);
        }
        return kysely
          .selectFrom(page.orderBy("session_id").limit(MAX_SESSIONS).as("candidate"))
          .select("session_id");
      }
      const keys = source.withRecursive("session_keys", (query) => {
        let firstKey = query
          .selectFrom(table)
          .select((eb) => [
            eb.fn.min<string | null>("session_id").as("session_id"),
            eb.val(1).as("depth"),
          ]);
        if (after) {
          firstKey = firstKey.where("session_id", ">", after);
        }
        return firstKey.unionAll(
          query
            .selectFrom("session_keys")
            .select((eb) => [
              eb
                .selectFrom(table)
                .select((inner) => inner.fn.min<string | null>("session_id").as("session_id"))
                .whereRef(`${table}.session_id`, ">", "session_keys.session_id")
                .as("session_id"),
              eb("depth", "+", 1).as("depth"),
            ])
            .where("session_id", "is not", null)
            .where("depth", "<", MAX_SESSIONS),
        );
      });
      return kysely
        .selectFrom(keys.selectFrom("session_keys").select("session_id").as("candidate"))
        .select("session_id")
        .where("session_id", "is not", null);
    });
    return kysely
      .selectFrom(remaining.reduce((query, next) => query.union(next), first!).as("candidates"))
      .select("session_id")
      .orderBy("session_id")
      .limit(MAX_SESSIONS);
  };
  return {
    first: prepareSqliteQuerySync<void, { session_id: string }>(db, () => selectBatch()),
    after: prepareSqliteQuerySync<string, { session_id: string }>(db, (parameter) =>
      selectBatch(parameter((sessionId) => sessionId)),
    ),
  };
});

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
    const seeks = admissionSeeks(db);
    const batch = (state.after_session === null ? seeks.first() : seeks.after(state.after_session))
      .rows;
    let consumed = 0;
    for (const row of batch) {
      if (candidates.size === MAX_SESSIONS) {
        break;
      }
      state.after_session = row.session_id;
      candidates.add(row.session_id);
      consumed++;
    }
    if (consumed === batch.length && batch.length < MAX_SESSIONS) {
      state.complete = 1;
      reachedTraversalEnd = true;
      state.completed_traversals++;
    }
  }
  const classified =
    candidates.size === 0
      ? []
      : executeSqliteQuerySync(
          db,
          kysely
            .selectFrom(
              sqliteStringSetEntries(encodeSqliteStringSet([...candidates])).as("candidate"),
            )
            .select("candidate.value as session_id")
            .select((eb) =>
              kysely
                .selectFrom(
                  selectSessionTranscriptIndexStatus(db, eb.ref("candidate.value").$notNull(), {
                    checkPositions: true,
                  }).as("status"),
                )
                .select("needs_reconcile")
                .as("needs_reconcile"),
            )
            .orderBy("candidate.value"),
        ).rows;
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
    traversal: {
      schemaVersion: schema.schemaVersion,
      completedTraversals: state.completed_traversals,
    },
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
