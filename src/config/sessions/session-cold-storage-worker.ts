import type { MessagePort } from "node:worker_threads";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseScopedWriteTokenForPath,
  readSqliteDatabaseWriteTokenForPath,
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { SqliteWorkerExecutionAuthority } from "../../infra/sqlite-worker-contract.js";
import { assertDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import {
  retainOpenClawAgentDatabaseReadOnly,
  withOpenClawAgentDatabaseReadOnly,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import { ensureSessionTranscriptColdCleanupMarksSchema } from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import type {
  SessionColdArchive,
  SessionColdCleanupMarkVerdict,
  SessionColdExternalization,
  SessionColdPlan,
  SessionColdPrepared,
} from "./session-accessor.sqlite-archive-types.js";
import {
  readSessionStateDeleteSnapshot,
  sqliteSessionStateDeleteSnapshotsEqual,
} from "./session-accessor.sqlite-delete-snapshot.js";
import { resolveTranscriptAppendRefusal } from "./session-accessor.sqlite-transcript-write-guard.js";
import { readVerifiedSessionColdChunks } from "./session-cold-storage-chunks.js";
import {
  decodeSessionColdRecords,
  resolveSessionColdArchivePath,
  sessionColdFileRevision,
  verifyPublishedSessionColdArchive,
} from "./session-cold-storage-codec.js";
import {
  detachArchivedSessionInTransaction,
  type PreparedColdDetachment,
} from "./session-cold-storage-detach.worker.js";
import { readSessionColdStorageProtection } from "./session-cold-storage-eligibility.js";
import type { SessionColdRestorationGuard } from "./session-cold-storage-guard.types.js";
import {
  prepareSessionColdNavigationSlice,
  retainSessionColdNavigationInTransaction,
  type PreparedColdNavigationSlice,
} from "./session-cold-storage-navigation.js";
import {
  writeSessionColdRecordsInTransaction,
  type SessionColdWriteRecord,
} from "./session-cold-storage-records.js";
import { retainSessionColdFilesForReset } from "./session-cold-storage-reset-files.js";
import type { SessionDetachmentCandidate } from "./session-cold-storage-selection.js";
import {
  readSessionAdmissionProtectionKeys,
  SESSION_COLD_CLEANUP_RULE_VERSION,
} from "./session-cold-storage-selection.js";
import {
  readSessionColdLockedValidation,
  type prepareSessionColdSourceGuard,
  type SessionColdSourceMatches,
} from "./session-cold-storage-source-guard.worker.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import {
  completeSessionTranscriptTextInTransaction,
  forgetSessionTranscriptTextInTransaction,
  insertOlderSessionTranscriptTextInTransaction,
} from "./session-cold-storage-text.worker.js";
import type { SessionColdMutationResult, SessionColdSource } from "./session-cold-storage.types.js";
import type { SessionSourceValidation } from "./session-source-authority.js";
import { readSessionSourceValidation } from "./session-source-predicate.worker.js";
import {
  assertSessionStoreReadCandidate,
  isSessionStoreReadCandidateCurrent,
} from "./session-store-read-candidates.js";
import {
  publishUnchangedSessionTranscriptAuthority,
  readStagedSessionTranscriptAuthority,
} from "./session-transcript-authority.js";
import { deleteSessionTranscriptFtsRowsInTransaction } from "./session-transcript-fts.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import {
  createSessionTranscriptTurnKernel,
  sqliteSessionTranscriptTurnRebound,
} from "./session-turn.kernel.js";
import { resolveSessionWorkStartError } from "./session-work-start.js";
import { prepareTranscriptPayloadForReuse } from "./transcript-payload.js";

export type SessionColdMutationPlan = { databaseOptions: SessionColdPlan["databaseOptions"] } & (
  | {
      kind: "cold-maintain";
      cleanupMarks?: { install: boolean; verdicts: SessionColdCleanupMarkVerdict[] };
    }
  | {
      kind: "cold-detach";
      storePath: string;
      candidate: SessionDetachmentCandidate;
    }
  | { kind: "cold-sweep"; sessionId: string; afterSeq?: number; maxRows: number }
  | {
      kind: "cold-batch";
      prepared: SessionColdPrepared[];
      externalizations: SessionColdExternalization[];
      beforeMs: number;
      protectionKeys: string[];
      liveSessionKeys: string[];
    }
  | {
      kind: "cold-restore";
      sessionId: string;
      archive: Omit<SessionColdArchive, "archive_blob">;
      guard?: SessionColdRestorationGuard;
    }
  | {
      kind: "cold-text";
      sessionId: string;
      archive: Omit<SessionColdArchive, "archive_blob">;
    }
);
export type SessionColdWorkerData = {
  source: SessionColdSource;
  executionAuthority?: SqliteWorkerExecutionAuthority;
  commitGate: SharedArrayBuffer;
  sourceMatches?: SessionColdSourceMatches;
  plan: SessionColdMutationPlan;
};

export type SqliteArchiveMutationRequest = {
  type: "cold-mutation";
  operationId: number;
  data: SessionColdWorkerData;
  port: MessagePort;
};

export function assertSessionColdSourceCurrent(pathname: string, source: SessionColdSource): void {
  for (const custody of source.readCustody ?? []) {
    assertSessionStoreReadCandidate(custody.sourcePath, custody.candidates);
    for (const candidate of custody.candidates) {
      if (!isSessionStoreReadCandidateCurrent(candidate)) {
        throw new Error("Cold transcript selection changed outside its original custody");
      }
      if (candidate.identity) {
        assertDatabasePathIdentity(candidate.path, candidate.identity);
      }
    }
  }
  assertDatabasePathIdentity(pathname, source.readIdentity);
}

export async function prepareSessionColdRestoreInWorker(
  plan: Extract<SessionColdMutationPlan, { kind: "cold-restore" | "cold-text" }>,
): Promise<() => Generator<SessionColdWriteRecord>> {
  const opened = withOpenClawAgentDatabaseReadOnly(
    (database) => readSessionColdTranscript(database.db, plan.sessionId),
    plan.databaseOptions,
  );
  if (
    !opened.found ||
    !opened.value ||
    opened.value.archive_sha256 !== plan.archive.archive_sha256
  ) {
    throw new Error("Cold transcript changed before restoration");
  }
  const archive = opened.value;
  const verify = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(
        database.db,
        () => {
          for (const chunk of readVerifiedSessionColdChunks(
            database.db,
            plan.databaseOptions.path,
            archive,
          )) {
            void chunk;
          }
        },
        { databaseLabel: database.path, operationLabel: "cold restore verification" },
      ),
    plan.databaseOptions,
  );
  if (!verify.found) {
    throw new Error("Cold transcript disappeared before restoration");
  }
  return function* () {
    const retained = retainOpenClawAgentDatabaseReadOnly(plan.databaseOptions);
    if (!retained.found) {
      throw new Error("Cold transcript disappeared before restoration");
    }
    try {
      const database = retained.database.db;
      const retainedProjection =
        executeSqliteQueryTakeFirstSync(
          database,
          getNodeSqliteKysely<DB>(database)
            .selectFrom("session_transcript_index_state")
            .select("indexed_seq")
            .where("session_id", "=", plan.sessionId),
        )?.indexed_seq === archive.last_seq;
      for (const chunk of readVerifiedSessionColdChunks(
        database,
        plan.databaseOptions.path,
        archive,
      )) {
        const navigation = new Map(
          executeSqliteQuerySync(
            database,
            getNodeSqliteKysely<DB>(database)
              .selectFrom("transcript_events")
              .select(["seq", "navigation_json"])
              .where("session_id", "=", plan.sessionId)
              .where("seq", ">=", "first_seq" in chunk.archive ? chunk.archive.first_seq : 0)
              .where("seq", "<=", chunk.archive.last_seq)
              .where("navigation_json", "is not", null),
          ).rows.map((row) => [row.seq, row.navigation_json!]),
        );
        for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
          if (plan.kind === "cold-text") {
            if (record.kind === "fts") {
              yield record;
            }
            continue;
          }
          if (retainedProjection && record.kind !== "event" && record.kind !== "fts") {
            continue;
          }
          yield record.kind === "event"
            ? {
                ...record,
                preparedPayload: prepareTranscriptPayloadForReuse(
                  database,
                  record.row.event_json,
                  undefined,
                  navigation.get(record.row.seq),
                ),
              }
            : record;
        }
      }
    } finally {
      retained.claim.release();
    }
  };
}

export function sweepSessionColdInTransaction(
  database: OpenClawAgentDatabase,
  input: { sessionId: string; afterSeq?: number; maxRows: number },
  preparedNavigation?: PreparedColdNavigationSlice,
): { rows: number; afterSeq?: number; phaseComplete?: true; done?: true } {
  if (readSessionColdTranscript(database.db, input.sessionId)?.storage !== "file") {
    return { rows: 0 };
  }
  const db = getNodeSqliteKysely<DB>(database.db);
  const readEmbeddedChunk = () =>
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_transcript_cold_archive_chunks")
        .select("chunk_index")
        .where("session_id", "=", input.sessionId)
        .where("archive_blob", "is not", null)
        .orderBy("chunk_index")
        .limit(1),
    );
  return withSqliteDatabaseWriteScope(
    database.db,
    [sqliteSessionIdWriteScope(input.sessionId)],
    () => {
      if (input.afterSeq !== undefined) {
        const slice = retainSessionColdNavigationInTransaction(
          database,
          input.sessionId,
          input.afterSeq,
          input.maxRows,
          preparedNavigation,
        );
        return slice.phaseComplete && !readEmbeddedChunk() ? { ...slice, done: true } : slice;
      }
      const chunk = readEmbeddedChunk();
      if (!chunk) {
        return { rows: 0 };
      }
      executeSqliteQuerySync(
        database.db,
        db
          .updateTable("session_transcript_cold_archive_chunks")
          .set({ archive_blob: null })
          .where("session_id", "=", input.sessionId)
          .where("chunk_index", "=", chunk.chunk_index),
      );
      return { rows: 1 };
    },
  );
}

function writeSessionColdCleanupMarksInTransaction(
  database: Pick<OpenClawAgentDatabase, "db">,
  verdicts: readonly SessionColdCleanupMarkVerdict[],
): void {
  if (isPostgresSqlConnection(database.db)) {
    return;
  }
  ensureSessionTranscriptColdCleanupMarksSchema(database.db);
  const db = getNodeSqliteKysely<DB>(database.db);
  const verifiedAt = Date.now();
  for (const verdict of verdicts) {
    const verified = {
      verified_rule: SESSION_COLD_CLEANUP_RULE_VERSION,
      verified_at: verifiedAt,
      verified_max_seq: verdict.maxSeq,
    };
    const archive = db
      .selectFrom("session_transcript_cold_archives")
      .where("session_id", "=", verdict.sessionId)
      .where("storage", "=", "file")
      .where("archive_sha256", "=", verdict.archiveSha256)
      .where("archived_at", "=", verdict.archivedAt);
    withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(verdict.sessionId)], () =>
      executeSqliteQuerySync(
        database.db,
        verdict.observedEpoch === null
          ? db
              .insertInto("session_transcript_cold_cleanup_marks")
              .columns([
                "session_id",
                "archive_sha256",
                "archived_at",
                "epoch",
                "verified_rule",
                "verified_at",
                "verified_max_seq",
              ])
              .expression(
                archive.select((eb) => [
                  "session_id",
                  "archive_sha256",
                  "archived_at",
                  eb.val(0).as("epoch"),
                  eb.val(verified.verified_rule).as("verified_rule"),
                  eb.val(verified.verified_at).as("verified_at"),
                  eb.val(verified.verified_max_seq).as("verified_max_seq"),
                ]),
              )
              .onConflict((conflict) => conflict.column("session_id").doNothing())
          : db
              .updateTable("session_transcript_cold_cleanup_marks")
              .set({
                ...verified,
                archive_sha256: verdict.archiveSha256,
                archived_at: verdict.archivedAt,
              })
              .where("session_id", "=", verdict.sessionId)
              .where("epoch", "=", verdict.observedEpoch)
              .where((eb) => eb.exists(archive.select("session_id"))),
      ),
    );
  }
}

function writeSessionColdTextInTransaction(
  database: OpenClawAgentDatabase,
  plan: Extract<SessionColdMutationPlan, { kind: "cold-text" }>,
  unit: Parameters<typeof mutateSessionColdTranscriptInWorker>[1],
  result: SessionColdMutationResult,
): boolean {
  const current = readSessionColdTranscript(database.db, plan.sessionId);
  if (
    !unit ||
    current?.generation !== plan.archive.generation ||
    current.archive_sha256 !== plan.archive.archive_sha256
  ) {
    return false;
  }
  if (unit.phase === "clear") {
    result.restoreCleanupRows = deleteSessionTranscriptFtsRowsInTransaction(
      database.db,
      plan.sessionId,
      { maxRows: 256 },
    );
  } else if (unit.phase === "rows") {
    insertOlderSessionTranscriptTextInTransaction(
      database.db,
      plan.sessionId,
      unit.records.flatMap((record) =>
        record.kind === "fts"
          ? [
              {
                messageId: record.row.message_id,
                text: record.row.text,
                role: record.row.role,
                timestamp: record.row.timestamp,
              },
            ]
          : [],
      ),
      plan.archive.event_count,
    );
  } else {
    completeSessionTranscriptTextInTransaction(database.db, plan.sessionId);
    return false;
  }
  return true;
}

type ColdBatch = Extract<SessionColdMutationPlan, { kind: "cold-batch" }>;

function readColdBatchProtection(
  database: Pick<OpenClawAgentDatabase, "db">,
  plan: ColdBatch,
  assertCurrent?: () => void,
) {
  const sessionIds = [
    ...plan.prepared.map((item) => item.plan.sessionId),
    ...plan.externalizations.map((item) => item.archive.session_id),
  ];
  const protectionKeys = readSessionAdmissionProtectionKeys(database, sessionIds, assertCurrent);
  if ([...protectionKeys].some((key) => !plan.protectionKeys.includes(key))) {
    throw new Error("Transcript ownership changed; cold archival was canceled");
  }
  return plan.prepared.length
    ? readSessionColdStorageProtection(
        database,
        plan.beforeMs,
        new Set(plan.liveSessionKeys),
        sessionIds,
        assertCurrent,
      )
    : new Set<string>();
}

export function prepareColdBatchCommit(plan: ColdBatch, assertCurrent?: () => void) {
  const revisions = new Map<string, string>();
  const { path } = plan.databaseOptions;
  for (const { archive, chunks } of [...plan.prepared, ...plan.externalizations]) {
    for (const file of chunks.length ? chunks : [archive]) {
      assertCurrent?.();
      const filename = resolveSessionColdArchivePath(path, file.archive_name);
      revisions.set(filename, sessionColdFileRevision(filename));
      verifyPublishedSessionColdArchive(path, file);
    }
  }
  const token = readSqliteDatabaseWriteTokenForPath(path);
  const opened =
    token === undefined
      ? undefined
      : withOpenClawAgentDatabaseReadOnly(
          (database) =>
            runSqliteReadSnapshotSync(database.db, () =>
              readColdBatchProtection(database, plan, assertCurrent),
            ),
          plan.databaseOptions,
        );
  return (database: OpenClawAgentDatabase) => {
    const protectedIds =
      opened?.found &&
      token !== undefined &&
      token === readSqliteDatabaseWriteTokenForPath(database.path)
        ? opened.value
        : readColdBatchProtection(database, plan, assertCurrent);
    for (const [filename, revision] of revisions) {
      if (sessionColdFileRevision(filename) !== revision) {
        throw new Error("Cold archive changed before publication; its SQLite copy was retained");
      }
    }
    return protectedIds;
  };
}

export function prepareColdSweepNavigationInDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  input: { sessionId: string; afterSeq?: number; maxRows: number },
  assertCurrent?: () => void,
): ((current: OpenClawAgentDatabase) => PreparedColdNavigationSlice | undefined) | undefined {
  assertCurrent?.();
  if (input.afterSeq === undefined) {
    return undefined;
  }
  const scope = [sqliteSessionIdWriteScope(input.sessionId)];
  const token = readSqliteDatabaseScopedWriteTokenForPath(database.path, scope);
  if (token === undefined) {
    return undefined;
  }
  const prepared = runSqliteReadSnapshotSync(
    database.db,
    () => {
      if (readSessionColdTranscript(database.db, input.sessionId)?.storage !== "file") {
        return undefined;
      }
      return prepareSessionColdNavigationSlice(
        database,
        input.sessionId,
        input.afterSeq!,
        input.maxRows,
        assertCurrent,
      );
    },
    { databaseLabel: database.path, operationLabel: "cold navigation preparation" },
  );
  if (!prepared) {
    return undefined;
  }
  return (current: OpenClawAgentDatabase) =>
    token === readSqliteDatabaseScopedWriteTokenForPath(current.path, scope) ? prepared : undefined;
}

export function prepareColdSweepNavigation(
  plan: Extract<SessionColdMutationPlan, { kind: "cold-sweep" }>,
  assertCurrent?: () => void,
): ((database: OpenClawAgentDatabase) => PreparedColdNavigationSlice | undefined) | undefined {
  assertCurrent?.();
  if (plan.afterSeq === undefined) {
    return undefined;
  }
  const opened = withOpenClawAgentDatabaseReadOnly(
    (database) => prepareColdSweepNavigationInDatabase(database, plan, assertCurrent),
    plan.databaseOptions,
  );
  return opened.found ? opened.value : undefined;
}

export function mutateSessionColdTranscriptInWorker(
  plan: SessionColdMutationPlan,
  restore:
    | { phase: "clear" | "complete" }
    | { phase: "rows"; records: readonly SessionColdWriteRecord[] }
    | undefined,
  onCommit: (database: OpenClawAgentDatabase, validation?: SessionSourceValidation) => void,
  sourceGuard?: ReturnType<typeof prepareSessionColdSourceGuard>,
  preparedDetach?: PreparedColdDetachment,
  batch = plan.kind === "cold-batch" ? prepareColdBatchCommit(plan) : undefined,
  assertCurrent?: () => void,
  preparedSweep = plan.kind === "cold-sweep" && plan.afterSeq !== undefined
    ? prepareColdSweepNavigation(plan, assertCurrent)
    : undefined,
): SessionColdMutationResult {
  assertCurrent?.();
  const startedAt = performance.now();
  const completed = runOpenClawAgentWriteTransaction(
    (database) => {
      const db = getNodeSqliteKysely<DB>(database.db);
      const result: SessionColdMutationResult = {
        archivedTranscripts: 0,
        externalizedTranscripts: 0,
        restored: false,
      };
      let sourceValidation: SessionSourceValidation | undefined;
      if (plan.kind === "cold-maintain") {
        if (plan.cleanupMarks) {
          writeSessionColdCleanupMarksInTransaction(database, plan.cleanupMarks.verdicts);
        }
        onCommit(database);
        return result;
      }
      if (plan.kind === "cold-detach") {
        result.detachedSessions = Number(
          detachArchivedSessionInTransaction(
            database,
            plan.storePath,
            plan.candidate,
            preparedDetach,
            () => onCommit(database),
            assertCurrent,
          ),
        );
        return result;
      }
      if (plan.kind === "cold-sweep") {
        result.sweep = {
          ...sweepSessionColdInTransaction(database, plan, preparedSweep?.(database)),
          elapsedMs: 0,
        };
        onCommit(database);
        return result;
      }
      if (plan.kind === "cold-text") {
        result.restorePending = writeSessionColdTextInTransaction(database, plan, restore, result);
        if (!result.restorePending) {
          onCommit(database);
        }
        return result;
      }
      if (plan.kind === "cold-batch") {
        if (!batch) {
          throw new Error("Missing cold archive preparation");
        }
        const protectedIds = batch(database);
        for (const prepared of plan.prepared) {
          assertCurrent?.();
          const { sessionId, snapshot } = prepared.plan;
          const fresh = readSessionStateDeleteSnapshot(database.db, sessionId);
          if (
            readSessionColdTranscript(database.db, sessionId) ||
            sessionTranscriptIndexNeedsReconcile(database.db, sessionId) ||
            protectedIds.has(sessionId) ||
            !sqliteSessionStateDeleteSnapshotsEqual(fresh, snapshot) ||
            fresh.transcriptUpdatedAt === null ||
            fresh.transcriptUpdatedAt >= plan.beforeMs
          ) {
            continue;
          }
          withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(sessionId)], () => {
            executeSqliteQuerySync(
              database.db,
              db.insertInto("session_transcript_cold_archives").values(prepared.archive),
            );
            for (const chunk of prepared.chunks) {
              assertCurrent?.();
              executeSqliteQuerySync(
                database.db,
                db
                  .insertInto("session_transcript_cold_archive_chunks")
                  .values({ ...chunk, archive_blob: null }),
              );
            }
            completeSessionTranscriptTextInTransaction(database.db, sessionId);
          });
          if (fresh.sessionKey) {
            publishUnchangedSessionTranscriptAuthority(database, fresh.sessionKey);
          }
          result.archivedTranscripts++;
        }
        for (const { archive } of plan.externalizations) {
          assertCurrent?.();
          const current = readSessionColdTranscript(database.db, archive.session_id);
          if (
            !current ||
            current.storage !== "sqlite" ||
            current.generation !== archive.generation ||
            current.archive_sha256 !== archive.archive_sha256 ||
            current.archive_name !== archive.archive_name
          ) {
            continue;
          }
          withSqliteDatabaseWriteScope(
            database.db,
            [sqliteSessionIdWriteScope(archive.session_id)],
            () => {
              executeSqliteQuerySync(
                database.db,
                db
                  .updateTable("session_transcript_cold_archives")
                  .set({ storage: "file", archive_blob: null })
                  .where("session_id", "=", archive.session_id),
              );
            },
          );
          result.externalizedTranscripts++;
        }
      } else {
        if (plan.guard?.kind === "turn") {
          const { sessionKey, options } = plan.guard;
          const kernel = createSessionTranscriptTurnKernel(
            {
              agentId: plan.guard.agentId,
              path: database.path,
              sessionId: plan.sessionId,
              sessionKey,
            },
            { ...options, messages: [], sessionFile: "" },
          );
          const selected = kernel.readEntry(database);
          const entries = new Map([[sessionKey, selected?.entry]]);
          sourceValidation = sourceGuard
            ? sourceGuard.read(database, entries)
            : readSessionSourceValidation(database, plan.guard.sources, undefined, entries);
          const { refusedSource } = sourceValidation;
          if (refusedSource) {
            return { ...result, refusedSource };
          }
          if (
            (plan.guard.requireActive &&
              resolveSessionWorkStartError(sessionKey, selected?.entry)) ||
            !kernel.resolveExpectedEntry(selected)
          ) {
            return { ...result, turnRebound: sqliteSessionTranscriptTurnRebound(selected, "") };
          }
        } else if (plan.guard?.kind === "locked") {
          const validation = readSessionColdLockedValidation(
            { database, sessionId: plan.sessionId, guard: plan.guard, sourceGuard },
            resolveTranscriptAppendRefusal,
          );
          sourceValidation = validation.sourceValidation;
          if (sourceValidation.refusedSource || validation.writerRefusal) {
            return {
              ...result,
              refusedSource: sourceValidation.refusedSource,
              writerRefusal: validation.writerRefusal,
            };
          }
        }
        const current = readSessionColdTranscript(database.db, plan.sessionId);
        if (!current) {
          return result;
        }
        if (
          current.generation !== plan.archive.generation ||
          current.archive_sha256 !== plan.archive.archive_sha256 ||
          !restore
        ) {
          throw new Error("Cold transcript changed during restoration");
        }
        const session_id = plan.sessionId;
        withSqliteDatabaseWriteScope(database.db, [sqliteSessionIdWriteScope(session_id)], () => {
          if (restore.phase === "clear") {
            forgetSessionTranscriptTextInTransaction(database.db, session_id);
            result.restoreCleanupRows = deleteSessionTranscriptFtsRowsInTransaction(
              database.db,
              session_id,
              { maxRows: 256 },
            );
          } else if (restore.phase === "rows") {
            writeSessionColdRecordsInTransaction(database, session_id, restore.records, "restore");
          } else {
            retainSessionColdFilesForReset(database, current);
            executeSqliteQuerySync(
              database.db,
              db
                .deleteFrom("session_transcript_cold_archives")
                .where("session_id", "=", session_id),
            );
            result.restored = true;
          }
        });
        if (!result.restored) {
          result.restorePending = true;
          return result;
        }
        result.sessionKey = executeSqliteQueryTakeFirstSync(
          database.db,
          db
            .selectFrom("session_windows")
            .select("session_key")
            .where("session_id", "=", session_id),
        )?.session_key;
      }
      if (result.restored && result.sessionKey) {
        publishUnchangedSessionTranscriptAuthority(database, result.sessionKey);
      }
      result.transcriptPublication = readStagedSessionTranscriptAuthority(database);
      onCommit(database, sourceValidation);
      sourceGuard?.assertForeign();
      return result;
    },
    plan.databaseOptions,
    { operationLabel: `session.cold.${plan.kind.slice("cold-".length)}` },
  );
  if (completed.sweep) {
    completed.sweep.elapsedMs = performance.now() - startedAt;
  }
  return completed;
}
