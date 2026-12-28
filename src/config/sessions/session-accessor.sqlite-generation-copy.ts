import { createHash } from "node:crypto";
import path from "node:path";
import { requireDirectorySync, syncDirectorySync } from "../../infra/directory-durability.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import {
  copyTrajectoryLogForRepair,
  readTrajectoryLogSync,
  readLogRecord,
  removeTrajectoryLog,
} from "../../trajectory/runtime-log.js";
import {
  prepareTrajectoryPayload,
  createTrajectoryImportDigest,
  readTrajectoryPayload,
} from "../../trajectory/runtime-payload.js";
import { publishSessionEntryCacheInvalidation } from "./session-accessor.sqlite-entry-cache.js";
import type {
  SqliteSessionGenerationClaim,
  SqliteSessionGenerationComparison,
  SqliteSessionGenerationWindow,
} from "./session-accessor.sqlite-generation.types.js";
import { readSessionInputArtifactRows } from "./session-accessor.sqlite-pending-inputs-repair.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { createTranscriptIdentityInserter } from "./session-accessor.sqlite-transcript-identity.js";
import {
  assertSessionTranscriptHot,
  readSessionColdTranscript,
} from "./session-cold-storage-state.js";
import {
  markSessionTranscriptIndexDirtyInTransaction,
  reconcileSessionTranscriptIndexInTransaction,
} from "./session-transcript-index.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import {
  readTranscriptStorageEncoding,
  transcriptEventJsonSql,
  type TranscriptPayloadRecord,
} from "./transcript-payload.js";
import { deriveTranscriptPredicateFields } from "./transcript-predicate-fields.js";
import { copyTranscriptGaps, releaseTranscriptRows } from "./transcript-v2-ranges.js";
import {
  assertTranscriptV2Coverage,
  hasTranscriptV2Storage,
  isTranscriptV2,
} from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";
import { markTranscriptV2 } from "./transcript-v2.js";

const getGenerationTranscriptKysely = (database: Pick<OpenClawAgentDatabase, "db">) =>
  getTranscriptKysely<Pick<DB, "transcript_events" | "transcript_event_identities">>(database.db);

export function readSqliteSessionGenerationWindows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionKeys: readonly string[],
  sessionIds: readonly string[],
): SqliteSessionGenerationWindow[] {
  return executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("session_windows")
      .selectAll()
      .where((eb) =>
        eb.or([
          eb("session_key", "in", sqliteStringSet(sessionKeys)),
          eb("session_id", "in", sqliteStringSet(sessionIds)),
        ]),
      )
      .orderBy("session_id"),
  ).rows;
}

function readSqliteSessionGenerationRows(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
) {
  const db = getSessionKysely(database.db);
  const log = isPostgresSqlConnection(database.db)
    ? undefined
    : readTrajectoryLogSync(readOpenClawAgentDatabaseIdentity(database).canonicalPath, sessionId);
  const trajectoryEvents = iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("trajectory_runtime_events")
      .selectAll()
      .where("session_id", "=", sessionId)
      .orderBy("seq"),
  );
  if (log) {
    const digest = createTrajectoryImportDigest();
    for (const row of trajectoryEvents) {
      digest.add(row);
    }
    const imported = digest.finish();
    if (imported && imported !== log.importedDigest) {
      throw new Error("Trajectory log conflicts with the session's stored events");
    }
  }
  return {
    identities: iterateSqliteQuerySync(
      database.db,
      getGenerationTranscriptKysely(database)
        .selectFrom("transcript_event_identities")
        .selectAll()
        .where("session_id", "=", sessionId)
        .orderBy("event_id"),
    ),
    rewriteWatermarks: iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_rewrite_watermarks")
        .selectAll()
        .where("session_id", "=", sessionId),
    ),
    log,
    trajectoryEvents,
    parentStreamEvents: iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("acp_parent_stream_events")
        .selectAll()
        .where("session_id", "=", sessionId)
        .orderBy("run_id")
        .orderBy("seq"),
    ),
  };
}

export function readSqliteSessionGenerationClaim(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  window: SqliteSessionGenerationWindow,
): SqliteSessionGenerationClaim {
  return readSqliteSessionGenerationFacts(database, window, true);
}

export function readSqliteSessionGenerationComparison(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  window: SqliteSessionGenerationWindow,
): SqliteSessionGenerationComparison {
  return readSqliteSessionGenerationFacts(database, window, false);
}

function readSqliteSessionGenerationFacts(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  window: SqliteSessionGenerationWindow,
  custody: true,
): SqliteSessionGenerationClaim;
function readSqliteSessionGenerationFacts(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  window: SqliteSessionGenerationWindow,
  custody: false,
): SqliteSessionGenerationComparison;
function readSqliteSessionGenerationFacts(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  window: SqliteSessionGenerationWindow,
  custody: boolean,
): SqliteSessionGenerationComparison | SqliteSessionGenerationClaim {
  const rows = readSqliteSessionGenerationRows(database, window.session_id);
  const coldArchive = readSessionColdTranscript(database.db, window.session_id);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(window))
    .update("\n")
    .update(JSON.stringify(coldArchive ?? null))
    .update("\n");
  const contentFingerprint = createHash("sha256");
  if (coldArchive) {
    contentFingerprint.update(JSON.stringify(["cold", coldArchive])).update("\n");
  }
  const hashRows = <Row>(
    table: string,
    tableRows: Iterable<Row>,
    content?: (row: Row) => readonly unknown[],
  ) => {
    fingerprint.update(table).update("\n");
    for (const row of tableRows) {
      fingerprint.update(JSON.stringify(row)).update("\n");
      if (content) {
        contentFingerprint.update(JSON.stringify(content(row))).update("\n");
      }
    }
  };
  const events = getGenerationTranscriptKysely(database)
    .selectFrom("transcript_events")
    .where("session_id", "=", window.session_id)
    .orderBy("seq");
  if (coldArchive) {
    hashRows("events", iterateSqliteQuerySync(database.db, events.selectAll()));
  } else {
    hashRows(
      "events",
      iterateSqliteQuerySync(
        database.db,
        events
          .select(["session_id", "seq"])
          .select(transcriptEventJsonSql(database.db).as("event_json"))
          .select("created_at"),
      ),
      (row) => ["event", row.seq, row.event_json],
    );
  }
  hashRows(
    "identities",
    rows.identities,
    coldArchive
      ? undefined
      : (row) => [
          "identity",
          row.event_id,
          row.event_type,
          row.parent_id,
          row.seq,
          row.message_idempotency_key,
        ],
  );
  hashRows("rewriteWatermarks", rows.rewriteWatermarks, () => ["rewrite"]);
  if (rows.log) {
    hashRows("trajectoryEvents", rows.log.records, (row) => [
      "trajectory",
      row.seq,
      row.runId,
      readLogRecord(row),
    ]);
  } else {
    hashRows("trajectoryEvents", rows.trajectoryEvents, (row) => [
      "trajectory",
      row.seq,
      row.run_id,
      readTrajectoryPayload(row),
    ]);
  }
  hashRows("parentStreamEvents", rows.parentStreamEvents, (row) => [
    "parentStream",
    row.seq,
    row.run_id,
    row.event_json,
  ]);
  hashRows(
    "sessionConversations",
    executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("session_conversations")
        .selectAll()
        .where("session_id", "=", window.session_id)
        .orderBy("conversation_id")
        .orderBy("role"),
    ).rows,
    (row) => ["conversation", row.role, row.conversation_id, row.route_context_json],
  );
  if (custody) {
    const inputs = readSessionInputArtifactRows(database, window.session_id);
    hashRows("pendingInputs", inputs.pendingInputs);
    hashRows("inputCompletions", inputs.inputCompletions);
  }
  const comparison = {
    window,
    coldArchive,
    contentFingerprint: contentFingerprint.digest("hex"),
  };
  return custody ? { ...comparison, fingerprint: fingerprint.digest("hex") } : comparison;
}

export function rehomeSqliteSessionGenerationWindow(
  window: SqliteSessionGenerationWindow,
  canonicalKey: string,
  sourceKeys: ReadonlySet<string>,
): SqliteSessionGenerationWindow {
  return {
    ...window,
    session_key: canonicalKey,
    parent_session_key:
      window.parent_session_key &&
      sourceKeys.has(normalizeStoreSessionKey(window.parent_session_key))
        ? canonicalKey
        : window.parent_session_key,
    spawned_by:
      window.spawned_by && sourceKeys.has(normalizeStoreSessionKey(window.spawned_by))
        ? canonicalKey
        : window.spawned_by,
  };
}

export function copySqliteSessionGenerationRows(params: {
  destination: OpenClawAgentDatabase;
  sessionId: string;
  source: Pick<OpenClawAgentDatabase, "db" | "path">;
  sourceWindowPresent: boolean;
}): void {
  if (
    readOpenClawAgentDatabaseIdentity(params.source).identity ===
    readOpenClawAgentDatabaseIdentity(params.destination).identity
  ) {
    return;
  }
  assertSessionTranscriptHot(params.source.db, params.sessionId);
  assertSessionTranscriptHot(params.destination.db, params.sessionId);
  assertTranscriptV2Coverage(params.source.db, params.sessionId);
  const sourceDb = getSessionKysely(params.source.db);
  const tables = [
    "transcript_event_identities",
    "transcript_events",
    "transcript_rewrite_watermarks",
    "trajectory_runtime_events",
    "acp_parent_stream_events",
  ] as const;
  if (
    !params.sourceWindowPresent &&
    !tables.some((table) =>
      executeSqliteQueryTakeFirstSync(
        params.source.db,
        sourceDb
          .selectFrom(table)
          .select("session_id")
          .where("session_id", "=", params.sessionId)
          .limit(1),
      ),
    )
  ) {
    return;
  }
  const { identities, rewriteWatermarks, trajectoryEvents, parentStreamEvents, log } =
    readSqliteSessionGenerationRows(params.source, params.sessionId);
  const destinationDb = getSessionKysely(params.destination.db);
  releaseTranscriptRows(params.destination.db, params.sessionId);
  if (isTranscriptV2(params.source.db, params.sessionId)) {
    markTranscriptV2(params.destination.db, params.sessionId);
    copyTranscriptGaps(params.source.db, params.destination.db, params.sessionId);
  } else if (hasTranscriptV2Storage(params.destination.db)) {
    executeSqliteQuerySync(
      params.destination.db,
      getTranscriptKysely<TranscriptV2Database>(params.destination.db)
        .deleteFrom("transcript_v2_heads")
        .where("session_id", "=", params.sessionId),
    );
  }
  for (const table of tables) {
    executeSqliteQuerySync(
      params.destination.db,
      destinationDb.deleteFrom(table).where("session_id", "=", params.sessionId),
    );
  }
  const eventQuery = getGenerationTranscriptKysely(params.source)
    .selectFrom("transcript_events")
    .where("session_id", "=", params.sessionId)
    .orderBy("seq");
  const insertEvent = prepareSqliteQuerySync<
    TranscriptPayloadRecord & { seq: number; created_at: number }
  >(params.destination.db, (parameter) =>
    destinationDb.insertInto("transcript_events").values({
      session_id: params.sessionId,
      seq: parameter((row) => row.seq),
      created_at: parameter((row) => row.created_at),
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
    }),
  );
  const destinationEncoding = isPostgresSqlConnection(params.destination.db)
    ? undefined
    : readTranscriptStorageEncoding(params.destination.db);
  if (destinationEncoding !== "UTF-8") {
    for (const row of iterateSqliteQuerySync(
      params.source.db,
      eventQuery
        .select(["session_id", "seq", "created_at"])
        .select(transcriptEventJsonSql(params.source.db).as("event_json")),
    )) {
      insertEvent({
        ...row,
        ...deriveTranscriptPredicateFields(row.event_json),
        event_zstd: null,
        event_utf8_bytes: null,
        navigation_json: null,
      });
    }
  } else {
    for (const row of iterateSqliteQuerySync(params.source.db, eventQuery.selectAll())) {
      insertEvent(row);
    }
  }
  const insertIdentity = createTranscriptIdentityInserter(
    params.destination,
    params.sessionId,
    false,
  );
  for (const row of identities) {
    insertIdentity({
      seq: row.seq,
      eventId: row.event_id,
      eventType: row.event_type,
      parentId: row.parent_id,
      messageIdempotencyKey: row.message_idempotency_key,
      createdAt: row.created_at,
    });
  }
  for (const row of rewriteWatermarks) {
    executeSqliteQuerySync(
      params.destination.db,
      destinationDb.insertInto("transcript_rewrite_watermarks").values(row),
    );
  }
  if (!log) {
    for (const row of trajectoryEvents) {
      executeSqliteQuerySync(
        params.destination.db,
        destinationDb.insertInto("trajectory_runtime_events").values(
          destinationEncoding === "UTF-8"
            ? row
            : {
                ...row,
                ...prepareTrajectoryPayload(
                  params.destination.db,
                  readTrajectoryPayload(row),
                  destinationEncoding ?? "UTF-8",
                ),
              },
        ),
      );
    }
  }
  for (const row of parentStreamEvents) {
    executeSqliteQuerySync(
      params.destination.db,
      destinationDb.insertInto("acp_parent_stream_events").values(row),
    );
  }
  markSessionTranscriptIndexDirtyInTransaction(params.destination.db, params.sessionId);
  reconcileSessionTranscriptIndexInTransaction(params.destination.db, params.sessionId);
  const owner = executeSqliteQueryTakeFirstSync(
    params.destination.db,
    destinationDb
      .selectFrom("session_windows")
      .select("session_key")
      .where("session_id", "=", params.sessionId),
  );
  if (owner) {
    const store = readOpenClawAgentDatabaseIdentity(params.destination).canonicalPath;
    if (
      log &&
      !stageSqliteTransactionState(params.destination.db, {
        stage: () => copyTrajectoryLogForRepair(store, log),
        prepareCommit: () => {
          requireDirectorySync(
            syncDirectorySync(store + ".trajectories"),
            "Repaired trajectory log",
          );
          requireDirectorySync(
            syncDirectorySync(path.dirname(store)),
            "Repaired trajectory log parent",
          );
        },
        rollback: () => removeTrajectoryLog(store, params.sessionId),
        commit() {},
      })
    ) {
      throw new Error("Trajectory log copy requires the session repair transaction");
    }
    publishSessionEntryCacheInvalidation(params.destination, { sessionKey: owner.session_key });
  }
}
