import { existsSync } from "node:fs";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "../infra/node-sqlite.js";
import { isSqliteLockError, sqlitePrimaryResultCode } from "../infra/sqlite-error-diagnostics.js";
import {
  createSqliteLifecycleAggregateError,
  throwSqliteLifecycleErrors,
} from "../infra/sqlite-lifecycle-errors.js";
import type { OpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";

export function retainSqliteDatabaseRemovalExclusion(
  databasePath: string,
  maintenance: OpenClawDatabaseMaintenanceScope,
): void {
  if (!existsSync(databasePath)) {
    return;
  }
  const database = openNodeSqliteDatabase(resolveExistingSqliteFileUri(databasePath));
  const close = () => {
    if (!database.isOpen) {
      return;
    }
    const errors: unknown[] = [];
    try {
      if (database.isTransaction) {
        database.exec("ROLLBACK"); // sqlite-allow-raw -- Release the native removal exclusion before close.
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      database.close();
    } catch (error) {
      errors.push(error);
    }
    throwSqliteLifecycleErrors(errors, "SQLite state removal exclusion cleanup failed.");
  };
  try {
    maintenance.own(database, "shared-handles", close);
    database.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;"); // sqlite-allow-raw -- Native file-removal exclusion, without mutating journal mode.
  } catch (error) {
    try {
      close();
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "SQLite state removal admission and cleanup both failed.",
        error,
      );
    }
    if (isSqliteLockError(error)) {
      throw new Error(
        "Cannot remove OpenClaw state directory while another SQLite connection is active",
        {
          cause: error,
        },
      );
    }
    const code = sqlitePrimaryResultCode(error);
    if (code !== 11 && code !== 26) {
      throw error;
    }
    return;
  }
  if (process.platform === "win32") {
    close();
  }
}
