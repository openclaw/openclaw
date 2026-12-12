import { hasLocalWorkspaceProjectionInDatabase } from "../../gateway/worker-environments/local-workspace-store.kernel.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { requestSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import type { OpenClawStateDatabaseOptions } from "../../state/openclaw-state-db-contract.js";
import type { DB } from "../../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import {
  worktreeRegistryPublication,
  withWorktreeRegistryWorkerReceipt,
} from "./registry-publication.js";
import {
  getRegistryWorktreeInDatabase,
  rowToRecordInDatabase,
  WORKTREE_RECORD_COLUMNS,
  worktreeGcRevision,
} from "./registry-read.kernel.js";
import { assertWorktreeRegistryPredicates } from "./registry-run-end.worker.js";
import type { ManagedWorktreeRecord, WorktreeRemovalDeferral } from "./types.js";

export function deferWorktreeCleanupInWorker(
  {
    observed,
    reason,
    retry,
    removalToken,
  }: {
    observed: ManagedWorktreeRecord;
    reason: string | null;
    retry?: WorktreeRemovalDeferral;
    removalToken?: string;
  },
  options: OpenClawStateDatabaseOptions,
): boolean {
  return runOpenClawStateWriteTransaction(
    ({ db }) =>
      withWorktreeRegistryWorkerReceipt(db, () => {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        if (removalToken) {
          assertWorktreeRegistryPredicates(db, [
            { kind: "removal-claim", id: observed.id, token: removalToken },
          ]);
        }
        const current = getRegistryWorktreeInDatabase(db, observed.id);
        const revision = worktreeGcRevision(observed);
        if (!current || worktreeGcRevision(current) !== revision) {
          return false;
        }
        const rows = executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "worktrees">>(db)
            .updateTable("worktrees")
            .set({
              gc_protection_json:
                reason === null ? null : JSON.stringify({ revision, reason, retry }),
            })
            .where("id", "=", observed.id)
            .returning(WORKTREE_RECORD_COLUMNS),
        ).rows;
        worktreeRegistryPublication.rows(db, rows);
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
        return true;
      }),
    options,
    { operationLabel: "worktrees.deferCleanup" },
  );
}

export function retireMissingWorktreeInWorker(
  {
    observed,
    removedAt,
  }: {
    observed: Pick<
      ManagedWorktreeRecord,
      "id" | "path" | "lastActiveAt" | "repoRoot" | "repoFingerprint"
    >;
    removedAt: number;
  },
  options: OpenClawStateDatabaseOptions,
): { record?: ManagedWorktreeRecord; protection?: "local-workspace-projection" } {
  return runOpenClawStateWriteTransaction(
    ({ db }) =>
      withWorktreeRegistryWorkerReceipt(db, () => {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
        // Projection creation checks the live registry in its own write transaction.
        // Whichever writer commits first fences the other, including unfinished preparation.
        if (hasLocalWorkspaceProjectionInDatabase(db, observed.id)) {
          return {
            record: getRegistryWorktreeInDatabase(db, observed.id),
            protection: "local-workspace-projection",
          };
        }
        // A path probe cannot retire a restored lifecycle or a rebound repository.
        const retired = executeSqliteQuerySync(
          db,
          getNodeSqliteKysely<Pick<DB, "worktrees">>(db)
            .updateTable("worktrees")
            .set({ removed_at: removedAt })
            .where("id", "=", observed.id)
            .where("removed_at", "is", null)
            // A private exact-state retirement path may still hold the complete
            // source. Only its explicit recovery owner can finalize that lifecycle.
            .where((eb) =>
              eb.or([
                eb("snapshot_ref", "is", null),
                eb("snapshot_ref", "not like", "refs/openclaw/snapshots/exact-%"),
              ]),
            )
            .where("path", "=", observed.path)
            .where("last_active_at", "=", observed.lastActiveAt)
            .where("repo_root", "=", observed.repoRoot)
            .where("repo_fingerprint", "=", observed.repoFingerprint)
            .returning(WORKTREE_RECORD_COLUMNS),
        ).rows[0];
        worktreeRegistryPublication.rows(db, retired ? [retired] : []);
        const record = retired
          ? rowToRecordInDatabase(retired, db)
          : getRegistryWorktreeInDatabase(db, observed.id);

        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
        return { record };
      }),
    options,
    { operationLabel: "worktrees.retireMissing" },
  );
}
