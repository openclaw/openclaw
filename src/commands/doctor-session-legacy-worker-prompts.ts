import {
  appendSqliteTranscriptSnapshotDigestRow,
  assertSqliteTranscriptDigestUnchanged,
  createEmptySqliteTranscriptSnapshotDigest,
  readTranscriptEventAtSeqInTransaction,
  readTranscriptEventRowsDigest,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { updateSqliteTranscriptEventJsonInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
import { iterateSessionColdRecords } from "../config/sessions/session-cold-storage-chunks.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import { restoreSessionColdTranscript } from "../config/sessions/session-cold-storage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import {
  listExistingAgentDatabaseTargets,
  resolveTargetSqliteOptions,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { backupDoctorSqliteRepair } from "../infra/sqlite-index-recovery.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  openSqliteReadOnlyDatabase,
  prepareArtifactPreservingSqliteRead,
} from "../infra/sqlite-snapshot-source.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { legacyWorkerPromptPlan, repairWorkerPromptRow } from "./doctor-legacy-worker-prompt.js";
import type { DoctorStartupMigration } from "./doctor-startup-migrations.js";
import { countLabel } from "./doctor-state-integrity-format.js";

async function inspectWorkerSessions(target: ExistingAgentDatabaseTarget) {
  const signal = resolveSqliteInspectionSignal();
  await prepareArtifactPreservingSqliteRead(target.sqlitePath, signal);
  const db = openSqliteReadOnlyDatabase(target.sqlitePath);
  try {
    if (
      !tableExists(db, "transcript_event_identities") ||
      !tableExists(db, "session_transcript_cold_archives")
    ) {
      return [];
    }
    const sql = getSessionKysely(db);
    const sessions = executeSqliteQuerySync(
      db,
      sql
        .selectFrom("transcript_event_identities")
        .select("session_id")
        .where("message_idempotency_key", "like", "worker-commit-%")
        .union(sql.selectFrom("session_transcript_cold_archives").select("session_id")),
    ).rows;
    return sessions.flatMap(({ session_id: sessionId }) => {
      signal?.throwIfAborted();
      const plan = legacyWorkerPromptPlan();
      const archive = readSessionColdTranscript(db, sessionId);
      let snapshot = createEmptySqliteTranscriptSnapshotDigest();
      if (archive) {
        for (const record of iterateSessionColdRecords(db, target.sqlitePath, archive)) {
          if (record.kind === "event") {
            const row = { seq: record.row.seq, eventJson: record.row.event_json };
            snapshot = appendSqliteTranscriptSnapshotDigestRow(snapshot, row);
            plan.visit(row);
          }
        }
      } else {
        snapshot = readTranscriptEventRowsDigest({ db }, sessionId, plan.visit);
      }
      const { edits, preserved } = plan.finish();
      return edits.length || preserved
        ? [{ sessionId, snapshot, cold: Boolean(archive), edits, preserved }]
        : [];
    });
  } finally {
    db.close();
  }
}

export async function planLegacyWorkerPrompts(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  targets?: readonly ExistingAgentDatabaseTarget[];
  integrityCheck?: "quick" | "full";
}): Promise<DoctorStartupMigration & { warnings: string[]; notices: string[] }> {
  const { env } = params;
  const signal = resolveSqliteInspectionSignal();
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  const assertAccess = () => {
    signal?.throwIfAborted();
    maintenance?.assertDatabaseAccess(resolveOpenClawStateSqlitePath(env));
  };
  const warnings: string[] = [];
  const notices: string[] = [];
  const repairs: {
    target: ExistingAgentDatabaseTarget;
    affected: Awaited<ReturnType<typeof inspectWorkerSessions>>;
  }[] = [];
  let count = 0;
  const targets = getDatabaseEngineInput("agent")
    ? []
    : (params.targets ?? listExistingAgentDatabaseTargets(params.cfg, env));
  for (const target of targets) {
    const sessions = await withArtifactPreservingStateReads(() => inspectWorkerSessions(target), {
      agentDatabases: true,
    });
    for (const session of sessions) {
      if (session.preserved) {
        warnings.push(
          `OpenClaw kept the instructions in session ${session.sessionId} because it couldn’t verify who added them.`,
        );
      }
    }
    const affected = sessions.filter((session) => session.edits.length);
    if (affected.length) {
      repairs.push({ target, affected });
      count += affected.length;
    }
  }
  if (count) {
    notices.push(
      `Found outdated worker instructions in ${countLabel(count, "session")}. Run "openclaw doctor --fix" to remove them.`,
    );
  }
  return {
    id: "session-legacy-worker-prompts",
    pending: count ? "work" : warnings.length ? "undecidable" : "none",
    databasePaths: repairs.map(({ target }) => target.sqlitePath),
    notices,
    warnings,
    async apply() {
      const changes: string[] = [];
      for (const { target, affected } of repairs) {
        assertAccess();
        const prepareSnapshot = await prepareSessionArchiveSnapshot(target.sqlitePath);
        assertAccess();
        const backup = await backupDoctorSqliteRepair(target.sqlitePath, "transcript-directives", {
          prepareSnapshot,
        });
        changes.push(`Saved pre-repair SQLite backup: ${backup}`);
        for (const { sessionId, cold, snapshot, edits } of affected) {
          assertAccess();
          if (cold) {
            await restoreSessionColdTranscript(
              { agentId: target.agentId, storePath: target.storePath, sessionId, env },
              assertAccess,
              undefined,
              undefined,
              signal,
            );
            assertAccess();
          }
          runOpenClawAgentWriteTransaction(
            (database) => {
              assertSqliteTranscriptDigestUnchanged(database, sessionId, snapshot);
              updateSqliteTranscriptEventJsonInTransaction(
                database,
                sessionId,
                edits.map((edit) => ({
                  seq: edit.seq,
                  eventJson: () =>
                    repairWorkerPromptRow(
                      readTranscriptEventAtSeqInTransaction(database, sessionId, edit.seq)?.event,
                      edit,
                    ),
                })),
              );
            },
            resolveTargetSqliteOptions(target, env),
            {
              operationLabel: "doctor.session-legacy-worker-prompts",
              repairAdmission: {
                integrityCheck: params.integrityCheck,
                integrityTables: [
                  "transcript_events",
                  "transcript_rewrite_watermarks",
                  "session_windows",
                  "session_transcript_index_state",
                  "session_transcript_active_events",
                  "session_transcript_fts_rows",
                  "session_transcript_fts",
                ],
              },
            },
          );
        }
      }
      if (count) {
        changes.push(
          `Removed outdated worker instructions from ${countLabel(count, "session")}. Your messages and attachments are unchanged.`,
        );
      }
      return { changes, warnings };
    },
  };
}
