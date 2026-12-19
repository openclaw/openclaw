import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
  withoutSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  ensureSessionTranscriptArchiveSchema,
  SESSION_TRANSCRIPT_ARCHIVES_TABLE,
} from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { resolveRegisteredSqliteTranscriptArchiveName } from "./session-accessor.sqlite-archive-artifact.js";
import type {
  MaterializedSessionStateDeletePlan,
  TranscriptArchivePublishPlan,
  TranscriptArchivePublishResult,
} from "./session-accessor.sqlite-archive-types.js";

type TranscriptArchiveDatabase = Pick<OpenClawAgentKyselyDatabase, "session_transcript_archives">;

const PENDING_ARCHIVE_PUBLISH_BATCH_SIZE = 4;

/** Reset inventories the optional archive owner without creating its schema. */
export function readSessionTranscriptArchiveResetInventory(
  database: Pick<OpenClawAgentDatabase, "db">,
) {
  if (!tableExists(database.db, SESSION_TRANSCRIPT_ARCHIVES_TABLE)) {
    return [];
  }
  return executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db)
      .selectFrom("session_transcript_archives")
      .select(["session_id", "generation", "archive_name", "archive_sha256", "published_at"])
      .orderBy("session_id")
      .orderBy("generation"),
  ).rows;
}

/** Offline full-history reset also removes unpublished canonical recovery copies. */
export function deleteAllSessionTranscriptArchivesInTransaction(
  database: Pick<OpenClawAgentDatabase, "db">,
): void {
  if (!tableExists(database.db, SESSION_TRANSCRIPT_ARCHIVES_TABLE)) {
    return;
  }
  withoutSqliteDatabaseWriteScope(database.db, () =>
    executeSqliteQuerySync(
      database.db,
      getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db).deleteFrom(
        "session_transcript_archives",
      ),
    ),
  );
}

// Composite map keys keep repeated physical IDs distinct across transcript rewrites.
export function transcriptArchiveIdentityKey(sessionId: string, generation: string): string {
  return `${sessionId}\u0000${generation}`;
}

// Retain one publication plan per immutable archive identity.
export function uniqueTranscriptArchives<T extends { generation: string; sessionId: string }>(
  archives: readonly T[],
): T[] {
  return [
    ...new Map(
      archives.map((archive) => [
        transcriptArchiveIdentityKey(archive.sessionId, archive.generation),
        archive,
      ]),
    ).values(),
  ];
}

/** The archive table is optional until the first committed archive. */
export function hasPendingSessionTranscriptArchives(
  database: Pick<OpenClawAgentDatabase, "db">,
): boolean {
  return (
    tableExists(database.db, SESSION_TRANSCRIPT_ARCHIVES_TABLE) &&
    executeSqliteQueryTakeFirstSync(
      database.db,
      getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db)
        .selectFrom("session_transcript_archives")
        .select("session_id")
        .where("published_at", "is", null)
        .limit(1),
    ) !== undefined
  );
}

export function prepareSessionTranscriptArchivePublishPlans(
  database: OpenClawAgentDatabase,
  params: {
    archiveDirectory: string;
    requested: readonly Pick<TranscriptArchivePublishPlan, "sessionId" | "generation">[];
    recoverySessionKeys?: readonly string[];
  },
): TranscriptArchivePublishPlan[] {
  const db = getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db);
  if (params.requested.length > 0) {
    ensureSessionTranscriptArchiveSchema(database.db);
  } else if (!tableExists(database.db, SESSION_TRANSCRIPT_ARCHIVES_TABLE)) {
    return [];
  }
  const pendingArchives = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_transcript_archives")
      .select(["archive_name", "created_at", "encoding", "generation", "reason", "session_id"])
      .where("published_at", "is", null)
      .$if(params.recoverySessionKeys !== undefined, (query) =>
        query
          .where("session_key", "in", params.recoverySessionKeys!)
          .where("reason", "=", "deleted"),
      )
      .orderBy("created_at", "asc")
      .orderBy("session_id", "asc")
      .orderBy("generation", "asc")
      .limit(PENDING_ARCHIVE_PUBLISH_BATCH_SIZE),
  ).rows;
  for (const archive of pendingArchives) {
    if (
      (archive.encoding !== "identity" && archive.encoding !== "zstd") ||
      (archive.reason !== "deleted" && archive.reason !== "reset")
    ) {
      throw new Error(`Invalid pending SQLite transcript archive for ${archive.session_id}`);
    }
    // Stable builds could commit an oversized raw name before file publication.
    // Only pending rows can change names without orphaning a published file.
    const archiveName = resolveRegisteredSqliteTranscriptArchiveName({
      archiveDirectory: params.archiveDirectory,
      createdAt: archive.created_at,
      encoding: archive.encoding,
      generation: archive.generation,
      pendingName: archive.archive_name,
      reason: archive.reason,
      sessionId: archive.session_id,
    });
    if (archiveName === archive.archive_name) {
      continue;
    }
    withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(archive.session_id)], () =>
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_transcript_archives")
          .set({ archive_name: archiveName })
          .where("session_id", "=", archive.session_id)
          .where("generation", "=", archive.generation)
          .where("published_at", "is", null),
      ),
    );
  }
  const archives = uniqueTranscriptArchives([
    ...params.requested,
    ...pendingArchives.map((archive) => ({
      generation: archive.generation,
      sessionId: archive.session_id,
    })),
  ]);
  return archives.map((archive) => ({
    agentId: database.agentId,
    archiveDirectory: params.archiveDirectory,
    databasePath: database.path,
    generation: archive.generation,
    sessionId: archive.sessionId,
  }));
}

// The caller owns write admission and the transaction for this result batch.
export function recordSessionTranscriptArchivePublishResults(
  database: OpenClawAgentDatabase,
  results: readonly TranscriptArchivePublishResult[],
  nowMs: number,
): void {
  const db = getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db);
  for (const result of results) {
    withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(result.sessionId)], () =>
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_transcript_archives")
          .set((eb) => ({
            last_publish_attempt_at: nowMs,
            last_publish_error: result.error?.slice(0, 1024) ?? null,
            publish_attempts: eb("publish_attempts", "+", 1),
            ...(result.archivedPath ? { published_at: nowMs } : {}),
          }))
          .where("session_id", "=", result.sessionId)
          .where("generation", "=", result.generation),
      ),
    );
  }
}

/** Inserts the canonical archive row inside the lifecycle deletion transaction. */
export function persistSessionTranscriptArchive(
  database: OpenClawAgentDatabase,
  plan: MaterializedSessionStateDeletePlan,
): void {
  const archive = plan.archive;
  const generation = plan.snapshot.generation;
  const sessionKey = plan.snapshot.sessionKey;
  if (!archive || !generation || !sessionKey) {
    throw new Error(
      `Cannot persist SQLite transcript archive without an owner generation for ${plan.sessionId}`,
    );
  }
  ensureSessionTranscriptArchiveSchema(database.db);
  const db = getNodeSqliteKysely<TranscriptArchiveDatabase>(database.db);
  const inserted = withSqliteDatabaseWriteScope(
    database.db,
    [sqliteSessionIdWriteScope(plan.sessionId)],
    () =>
      executeSqliteQuerySync(
        database.db,
        db
          .insertInto("session_transcript_archives")
          .values({
            archive_blob: archive.bytes,
            archive_name: archive.archiveName,
            archive_sha256: archive.sha256,
            created_at: archive.createdAt,
            encoding: archive.encoding,
            generation,
            last_publish_attempt_at: null,
            last_publish_error: null,
            published_at: null,
            reason: plan.reason,
            session_id: plan.sessionId,
            session_key: sessionKey,
          })
          .onConflict((conflict) => conflict.columns(["session_id", "generation"]).doNothing()),
      ),
  );
  if (inserted.numAffectedRows === 1n) {
    return;
  }
  const persisted = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_archives")
      .select([
        "archive_blob",
        "archive_name",
        "archive_sha256",
        "created_at",
        "encoding",
        "reason",
        "session_key",
      ])
      .where("session_id", "=", plan.sessionId)
      .where("generation", "=", generation),
  );
  if (
    !persisted ||
    persisted.archive_name !== archive.archiveName ||
    persisted.archive_sha256 !== archive.sha256 ||
    persisted.created_at !== archive.createdAt ||
    persisted.encoding !== archive.encoding ||
    persisted.reason !== plan.reason ||
    persisted.session_key !== sessionKey ||
    !Buffer.from(persisted.archive_blob).equals(Buffer.from(archive.bytes))
  ) {
    throw new Error(`Conflicting SQLite transcript archive for ${plan.sessionId}`);
  }
}
