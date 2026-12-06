import type { DatabaseSync } from "node:sqlite";
import { clearNodeSqliteKyselyCacheForDatabase } from "../infra/kysely-sync.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";

/** Retain native close failures alongside the original inspection error. */
export async function cleanupOpenClawStatePreflight(options: {
  database: DatabaseSync | undefined;
  closeAdmission: (() => void) | undefined;
  inspectionErrors: readonly unknown[];
}): Promise<void> {
  const cleanupErrors: unknown[] = [];
  if (options.database) {
    try {
      options.closeAdmission?.();
    } catch (error) {
      cleanupErrors.push(error);
    }
    try {
      clearNodeSqliteKyselyCacheForDatabase(options.database);
      options.database.close();
    } catch (error) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length > 0) {
    // Preserve an earlier inspection/cancellation as the cause and first error.
    throwSqliteLifecycleErrors(
      [...options.inspectionErrors, ...cleanupErrors],
      "State database schema inspection cleanup failed",
    );
  }
}
