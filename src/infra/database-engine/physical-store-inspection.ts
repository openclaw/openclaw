import type { DatabaseSync } from "node:sqlite";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../gateway-state-owner-errors.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { isSqliteLockError } from "../sqlite-error-diagnostics.js";
import { runWithSqliteCleanup, SqliteSnapshotCleanupError } from "../sqlite-lifecycle-errors.js";
import { tryInspectSqliteReadOnlyInProcess } from "../sqlite-readonly-inspection.js";
import { prepareSqliteReadOnlyCopyInProcess } from "../sqlite-readonly-location.js";
import { readEngineAnchor } from "./open.js";
import type { BackupEngine } from "./types.js";

export function readBackupEngineImage(imagePath: string, sourcePath: string): BackupEngine {
  using db = openNodeSqliteDatabase(imagePath, { readOnly: true });
  return readEngineAnchorIdentity(db, sourcePath);
}

export function readEngineAnchorIdentity(db: DatabaseSync, sourcePath: string): BackupEngine {
  const rows = readEngineAnchor(db);
  if (!rows) {
    return { engine: "sqlite" };
  }
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row?.engine !== "postgres" ||
    typeof row.store_id !== "string" ||
    typeof row.schema !== "string" ||
    !/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(row.schema)
  ) {
    throw new Error(`Invalid PostgreSQL anchor: ${sourcePath}. Restore its matched backup.`);
  }
  return { engine: "postgres", storeId: row.store_id, namespace: row.schema };
}

export async function readBackupEngineInProcess(
  sourcePath: string,
  preserveSourceArtifacts = false,
): Promise<BackupEngine> {
  return inspectPhysicalStoreInProcess(sourcePath, preserveSourceArtifacts, (db) =>
    readEngineAnchorIdentity(db, sourcePath),
  );
}

export async function inspectPhysicalStoreInProcess<T>(
  sourcePath: string,
  preserveSourceArtifacts: boolean,
  inspect: (db: DatabaseSync) => T,
): Promise<T> {
  if (!preserveSourceArtifacts) {
    try {
      const inspected = tryInspectSqliteReadOnlyInProcess(sourcePath, inspect);
      if (inspected) {
        return inspected.value;
      }
    } catch (error) {
      if (
        !(error instanceof StateDatabaseAdmissionPendingError) &&
        !(error instanceof StateDatabaseOfflineMaintenanceError) &&
        !isSqliteLockError(error)
      ) {
        throw error;
      }
    }
  }
  const prepared = await prepareSqliteReadOnlyCopyInProcess(sourcePath);
  return runWithSqliteCleanup(
    {
      release() {
        if (!prepared.cleanup()) {
          throw new SqliteSnapshotCleanupError(
            `SQLite engine inspection cleanup failed: ${sourcePath}`,
          );
        }
      },
    },
    "SQLite engine inspection",
    () => {
      using db = openNodeSqliteDatabase(prepared.location, { readOnly: true });
      return inspect(db);
    },
  );
}
