import nodePath from "node:path";
import {
  repairWorkerPromptRow,
  type LegacyWorkerPromptRepair,
} from "../config/sessions/legacy-worker-prompt.js";
import type { SqliteArchiveOneShotWorkerData } from "../config/sessions/session-accessor.sqlite-archive-types.js";
import { runSqliteTranscriptArchiveWorkerOperation } from "../config/sessions/session-accessor.sqlite-archive.js";
import {
  assertSqliteTranscriptDigestUnchanged,
  readTranscriptEventAtSeqInTransaction,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { updateSqliteTranscriptEventJsonInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
import { restoreSessionColdTranscript } from "../config/sessions/session-cold-storage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { formatErrorMessage } from "../infra/errors.js";
import { executeSqliteQuerySync } from "../infra/kysely-sync.js";
import { withSessionColdBackupCustody } from "../infra/session-cold-backup-custody.js";
import {
  listExistingAgentDatabaseTargets,
  resolveTargetSqliteOptions,
  type ExistingAgentDatabaseTarget,
} from "../infra/session-sqlite-migration-readers.js";
import { backupDoctorSqliteRepair } from "../infra/sqlite-index-recovery.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  getArtifactPreservingSqliteRead,
  openSqliteReadOnlyDatabase,
  prepareArtifactPreservingSqliteRead,
} from "../infra/sqlite-snapshot-source.js";
import { observeFileFamily } from "../infra/update-doctor-scan-receipts.js";
import { getOrCreateWeakOwnerMap } from "../shared/weak-owner-map.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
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
        .where("message_idempotency_key", "is not", null)
        .where("message_idempotency_key", "like", "worker-commit-%")
        .union(
          sql
            .selectFrom("session_transcript_cold_archives as cold")
            .select("cold.session_id")
            .where((eb) =>
              eb(
                "cold.event_count",
                ">",
                eb
                  .selectFrom("transcript_event_identities as identities")
                  .select((inner) => inner.fn.countAll<number>().as("count"))
                  .whereRef("identities.session_id", "=", "cold.session_id"),
              ),
            ),
        ),
    ).rows;
    if (!sessions.length) {
      return [];
    }
    const snapshot = getArtifactPreservingSqliteRead(target.sqlitePath);
    return await runSqliteTranscriptArchiveWorkerOperation<LegacyWorkerPromptRepair>({
      expectedMessageType: "done",
      nativeLocations: [snapshot?.canonicalPath ?? target.sqlitePath],
      signal,
      workerData: {
        type: "sqlite-transcript-archive-v2",
        operation: "legacy-worker-prompts",
        sourceStorePath: target.sqlitePath,
        snapshot,
        sessionIds: sessions.map((row) => row.session_id),
      } satisfies SqliteArchiveOneShotWorkerData,
    });
  } finally {
    db.close();
  }
}

type StartupScan = { revision: string; sessions: LegacyWorkerPromptRepair[] };
const startupScans = new WeakMap<OpenClawConfig, Map<string, StartupScan>>();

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
    affected: LegacyWorkerPromptRepair[];
  }[] = [];
  let count = 0;
  const targets = getDatabaseEngineInput("agent")
    ? []
    : (params.targets ?? listExistingAgentDatabaseTargets(params.cfg, env));
  const scans = params.targets ? undefined : getOrCreateWeakOwnerMap(startupScans, params.cfg);
  for (const target of targets) {
    signal?.throwIfAborted();
    const path = target.sqlitePath;
    const revision = scans && observeFileFamily(path);
    const previous = scans?.get(path);
    let sessions = previous?.revision === revision ? previous?.sessions : undefined;
    if (!sessions) {
      sessions = await withArtifactPreservingStateReads(() => inspectWorkerSessions(target), {
        agentDatabases: true,
      });
      if (scans && revision && revision === observeFileFamily(path)) {
        scans.set(path, { revision, sessions });
      }
    }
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
    pending: count ? "work" : "none",
    databasePaths: repairs.map(({ target }) => target.sqlitePath),
    notices,
    warnings,
    async apply() {
      const changes: string[] = [];
      try {
        for (const { target, affected } of repairs) {
          scans?.delete(target.sqlitePath);
          assertAccess();
          const backup = await withSessionColdBackupCustody(async () => {
            await using archive = await prepareSessionArchiveSnapshot(
              target.sqlitePath,
              nodePath.dirname(target.sqlitePath),
            );
            assertAccess();
            return await backupDoctorSqliteRepair(
              target.sqlitePath,
              "transcript-directives",
              archive,
            );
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
      } catch (cause) {
        if (!changes.length) {
          throw cause;
        }
        throw new Error([formatErrorMessage(cause), ...changes].join("\n"), { cause });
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
