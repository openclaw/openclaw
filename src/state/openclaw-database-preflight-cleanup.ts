import type { DatabaseSync } from "node:sqlite";
import { clearNodeSqliteKyselyCacheForDatabase } from "../infra/kysely-sync.js";
import {
  throwSqliteLifecycleErrors,
  SqliteSnapshotCleanupError,
} from "../infra/sqlite-lifecycle-errors.js";
import { deferSqliteSnapshotCleanupAfterRead } from "../infra/sqlite-readonly-location-cleanup.js";
import type { PreparedSqliteReadOnlyLocation } from "../infra/sqlite-readonly-location.types.js";

export async function cleanupOpenClawStatePreflight(options: {
  database: DatabaseSync | undefined;
  closeAdmission: (() => void) | undefined;
  snapshot: PreparedSqliteReadOnlyLocation | undefined;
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
  try {
    if (options.snapshot && !(await options.snapshot.cleanupAsync())) {
      cleanupErrors.push(
        new SqliteSnapshotCleanupError(
          `SQLite read-only worker snapshot cleanup failed: ${options.snapshot.location}`,
        ),
      );
    }
  } catch (error) {
    if (
      options.inspectionErrors.length > 0 ||
      cleanupErrors.length > 0 ||
      !deferSqliteSnapshotCleanupAfterRead(error, options.snapshot?.cleanupRoot)
    ) {
      cleanupErrors.push(error);
    }
  }
  if (cleanupErrors.length > 0) {
    throwSqliteLifecycleErrors(
      [...options.inspectionErrors, ...cleanupErrors],
      "State database schema inspection cleanup failed",
    );
  }
}

/** Cleans one agent fallback snapshot. A returned error still consumed the copy. */
export async function cleanupAgentPreflightSnapshot(
  snapshot: PreparedSqliteReadOnlyLocation | undefined,
  readSucceeded: boolean,
): Promise<unknown> {
  if (!snapshot) {
    return undefined;
  }
  try {
    if (!(await snapshot.cleanupAsync())) {
      return new Error(`SQLite read-only worker snapshot cleanup failed: ${snapshot.location}`);
    }
  } catch (error) {
    if (!readSucceeded || !deferSqliteSnapshotCleanupAfterRead(error, snapshot.cleanupRoot)) {
      return error;
    }
  }
  return undefined;
}
