import { note } from "../../packages/terminal-core/src/note.js";
import {
  applyLegacyWorkerPromptUpdate,
  type planLegacyWorkerPromptUpdates,
} from "../config/sessions/legacy-worker-prompt-updates.js";
import {
  assertSqliteTranscriptDigestUnchanged,
  readTranscriptEventAtSeqInTransaction,
  type SqliteTranscriptSnapshotDigest,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { updateSqliteTranscriptEventJsonInTransaction } from "../config/sessions/session-accessor.sqlite-transcript-store.js";
import { prepareSessionArchiveSnapshot } from "../config/sessions/session-cold-storage-backup.js";
import { restoreSessionColdTranscript } from "../config/sessions/session-cold-storage.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type {
  ExistingAgentDatabaseTarget,
  resolveTargetSqliteOptions,
} from "../infra/session-sqlite-migration-readers.js";
import { backupDoctorSqliteRepair } from "../infra/sqlite-index-recovery.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { VERSION, resolveRuntimeServiceBuildId, resolveRuntimeServiceCommit } from "../version.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";
import type { ReadOnlySqliteTranscriptReader } from "./doctor-session-sqlite-transcript-readers.js";
import { scanDoctorSessionTranscripts } from "./doctor-session-transcript-scan.js";
import { countLabel } from "./doctor-state-integrity-format.js";

const NOTE_TITLE = "Saved worker instructions";

type LegacyWorkerPromptRepairParams = {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  shouldRepair: boolean;
  integrityCheck?: "quick" | "full";
  targets?: readonly ExistingAgentDatabaseTarget[];
};

function scanParams(params: LegacyWorkerPromptRepairParams) {
  const env = params.env ?? process.env;
  return {
    cfg: params.cfg,
    env,
    targets: params.targets,
    cleanScanIdentity: (target: ExistingAgentDatabaseTarget) => [
      "session-legacy-worker-prompts:v1",
      VERSION,
      resolveRuntimeServiceBuildId(),
      resolveRuntimeServiceCommit(),
      process.versions.node,
      env.OPENCLAW_PROFILE ?? null,
      target.agentId,
      target.storePath,
      params.shouldRepair,
      params.integrityCheck ?? null,
    ],
  };
}

export async function repairSessionLegacyWorkerPrompts(params: LegacyWorkerPromptRepairParams) {
  const changes: string[] = [];
  const warnings: string[] = [];
  const backedUp = new Set<string>();
  let foundSessions = 0;
  let foundEvents = 0;
  let repairedSessions = 0;
  let repairedEvents = 0;
  let preservedIntervals = 0;
  let failed = false;
  const signal = resolveSqliteInspectionSignal();
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  const assertEffectAccess = (databasePath: string) => {
    signal?.throwIfAborted();
    maintenance?.assertDatabaseAccess(databasePath);
  };
  const recordFailure = (message: string) => {
    failed = true;
    warnings.push(`${message}. Repair could not be completed. Existing backups were retained.`);
  };
  const repairs: Array<{
    sessionId: string;
    target: ExistingAgentDatabaseTarget;
    databaseOptions: ReturnType<typeof resolveTargetSqliteOptions>;
    snapshot: SqliteTranscriptSnapshotDigest;
    plan: ReturnType<typeof planLegacyWorkerPromptUpdates>;
    cold: boolean;
  }> = [];
  let selectedIds: readonly string[] = [];
  let snapshots:
    | Awaited<ReturnType<ReadOnlySqliteTranscriptReader["userPromptRepairSnapshots"]>>
    | undefined;
  await scanDoctorSessionTranscripts(
    {
      ...scanParams(params),
      title: NOTE_TITLE,
      failureLabel: "Failed to inspect saved worker instructions",
      selectSessionIds: (reader) => {
        selectedIds = reader.sessionIds(true);
        snapshots = undefined;
        return selectedIds;
      },
      onError: recordFailure,
    },
    async ({ reader, sessionId, target, databaseOptions, reportError }) => {
      snapshots ??= await reader.userPromptRepairSnapshots(selectedIds);
      const result = snapshots.get(sessionId);
      if (!result?.ok) {
        reportError(
          `Failed to read saved history for session ${sessionId} (${target.agentId})`,
          result?.error ?? new Error("Transcript inspection returned no snapshot"),
        );
        return false;
      }
      const { plan, snapshot, cold } = result;
      preservedIntervals += plan.preservedIntervals;
      if (plan.updates.length === 0) {
        return plan.preservedIntervals === 0;
      }
      foundSessions += 1;
      foundEvents += plan.updates.length;
      if (params.shouldRepair) {
        repairs.push({ sessionId, target, databaseOptions, snapshot, plan, cold });
      }
      return false;
    },
  );
  signal?.throwIfAborted();
  maintenance?.assertReadAdmission();
  for (const { sessionId, target, databaseOptions, snapshot, plan, cold } of repairs) {
    assertEffectAccess(target.sqlitePath);
    try {
      if (!backedUp.has(target.sqlitePath)) {
        const prepareSnapshot = await prepareSessionArchiveSnapshot(target.sqlitePath);
        assertEffectAccess(target.sqlitePath);
        const backup = await backupDoctorSqliteRepair(target.sqlitePath, "transcript-directives", {
          prepareSnapshot,
        });
        backedUp.add(target.sqlitePath);
        changes.push(`Saved pre-repair SQLite backup: ${backup}`);
      }
      assertEffectAccess(target.sqlitePath);
      if (cold) {
        await restoreSessionColdTranscript({
          agentId: target.agentId,
          storePath: target.storePath,
          sessionId,
          env: params.env ?? process.env,
        });
      }
      assertEffectAccess(target.sqlitePath);
      runOpenClawAgentWriteTransaction(
        (database) => {
          assertSqliteTranscriptDigestUnchanged(database, sessionId, snapshot);
          function* repairedRows() {
            for (const update of plan.updates) {
              const row = readTranscriptEventAtSeqInTransaction(database, sessionId, update.seq);
              yield {
                seq: update.seq,
                eventJson: applyLegacyWorkerPromptUpdate(row?.event, update),
              };
            }
          }
          updateSqliteTranscriptEventJsonInTransaction(database, sessionId, repairedRows());
        },
        databaseOptions,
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
      repairedSessions += 1;
      repairedEvents += plan.updates.length;
    } catch {
      assertEffectAccess(target.sqlitePath);
      recordFailure(
        `Failed to repair saved instructions for session ${sessionId} (${target.agentId})`,
      );
    }
  }
  if (repairedSessions > 0) {
    changes.push(
      `Removed obsolete generated instructions from ${countLabel(repairedSessions, "session")} (${countLabel(repairedEvents, "event")}); original messages and attachments were preserved.`,
    );
  }
  if (preservedIntervals > 0) {
    warnings.push(
      `Preserved ${countLabel(preservedIntervals, "instruction interval")} because its generated content could not be proven.`,
    );
  }
  const pending: DoctorMaintenancePending =
    foundEvents > 0 ? "work" : warnings.length > 0 ? "undecidable" : "none";
  return { changes, warnings, pending, foundSessions, foundEvents, failed };
}

export async function noteSessionLegacyWorkerPromptHealth(
  params: LegacyWorkerPromptRepairParams & { onWarnings?: (warnings: string[]) => void },
): Promise<void> {
  const result = await repairSessionLegacyWorkerPrompts(params);
  const lines = [...result.changes, ...result.warnings];
  if (!params.shouldRepair && result.foundEvents > 0) {
    lines.push(
      `Found obsolete generated instructions in ${countLabel(result.foundSessions, "session")}.`,
      'Run "openclaw doctor --fix" to repair them without resetting chat history.',
    );
  }
  if (lines.length > 0) {
    note(lines.join("\n"), NOTE_TITLE);
  }
  if (result.warnings.length > 0) {
    params.onWarnings?.(result.warnings);
  }
}
