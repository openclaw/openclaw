import { canonicalMigrationFilePath } from "../infra/session-sqlite-migration-manifest.js";
import { getUpdateRun } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { isUpdateRecoveryPending } from "../infra/update-run-recovery-schema.js";
import { loadUpdateRecovery } from "../infra/update-run-recovery.js";
import {
  isVerifiedSuccessfulUpdate,
  readCompletedUpdateHistory,
} from "./update-capture-cleanup.js";
import type { RecoveryCleanupArtifact } from "./update-cleanup-types.js";

type History = NonNullable<ReturnType<typeof readCompletedUpdateHistory>>;
type Classification = Pick<RecoveryCleanupArtifact, "outcome" | "reason">;

export const NOT_PROVABLY_UPDATER_OWNED_REASONS: ReadonlySet<string> = new Set([
  "unmanifested-recovery-original",
  "update-run-record-missing",
  "unreceipted-displaced-database",
  "orphan-database-snapshot",
]);

export type UpdateRunArtifactOwnership = {
  classify(runId: string, database: string, requireLaterUpdate?: boolean): Classification;
};

export type IntactUpdateBackup = { runId: string; database: string; verify: () => boolean };

export function createUpdateRunArtifactOwnership(
  history: History | undefined,
  intactBackups: readonly IntactUpdateBackup[],
  env: NodeJS.ProcessEnv,
): UpdateRunArtifactOwnership {
  const runs = new Map<string, UpdateRunRecord | undefined>(
    (history?.runs ?? []).map((run) => [run.runId, run]),
  );
  const lookup = (runId: string) => {
    if (!runs.has(runId)) {
      runs.set(runId, getUpdateRun(runId, { env }));
    }
    return runs.get(runId);
  };
  const pending = (run: UpdateRunRecord) => {
    const recovery = loadUpdateRecovery(run.runId, { env });
    return recovery !== undefined && isUpdateRecoveryPending(recovery);
  };
  const supersededBy = (run: UpdateRunRecord, laterStartedAt: number) =>
    run.finishedAtMs !== null &&
    laterStartedAt > run.createdAtMs &&
    laterStartedAt >= run.finishedAtMs;
  const verifiedAfter = history?.latestVerifiedSuccessStartedAt ?? 0;
  const successors = new Map<string, Array<{ startedAt: number; verify: () => boolean }>>();
  for (const backup of intactBackups) {
    const run = lookup(backup.runId);
    if (run) {
      const key = canonicalMigrationFilePath(backup.database);
      let verified: boolean | undefined;
      const entry = {
        startedAt: run.createdAtMs,
        verify: () => (verified ??= backup.verify()),
      };
      successors.set(key, [...(successors.get(key) ?? []), entry]);
    }
  }
  const hasVerifiedSuccessor = (run: UpdateRunRecord, database: string) =>
    (successors.get(canonicalMigrationFilePath(database)) ?? []).some(
      (successor) => supersededBy(run, successor.startedAt) && successor.verify(),
    );
  return {
    classify(runId, database, requireLaterUpdate) {
      if (!history) {
        return { outcome: "protected", reason: "unreadable-update-history" };
      }
      const run = lookup(runId);
      if (!run) {
        return { outcome: "protected", reason: "update-run-record-missing" };
      }
      if (run.status === "running" || run.finishedAtMs === null) {
        return { outcome: "protected", reason: "unfinished-update-run" };
      }
      if (pending(run)) {
        return { outcome: "protected", reason: "pending-update-recovery" };
      }
      if (isVerifiedSuccessfulUpdate(run) && !requireLaterUpdate) {
        return { outcome: "candidate", reason: "verified-update-backup" };
      }
      if (supersededBy(run, verifiedAfter)) {
        return { outcome: "candidate", reason: "superseded-by-verified-update" };
      }
      if (requireLaterUpdate && isVerifiedSuccessfulUpdate(run)) {
        return { outcome: "protected", reason: "awaiting-later-completed-update" };
      }
      if (history.hasPendingRecovery || history.hasUnfinishedRun) {
        return { outcome: "protected", reason: "awaiting-settled-update-history" };
      }
      if (!hasVerifiedSuccessor(run, database)) {
        return { outcome: "protected", reason: "newest-unverified-update-backup" };
      }
      return { outcome: "candidate", reason: "superseded-by-newer-update-backup" };
    },
  };
}
