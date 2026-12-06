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
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
} from "../sqlite-worker-identity.js";
import { readEngineAnchor } from "./open.js";
import type { BackupEngine } from "./types.js";

/** Reads an already captured private image without reacquiring its live source. */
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

/** Child-only: ordinary live reads need only the schema and anchor pages. */
export async function readBackupEngineInProcess(
  sourcePath: string,
  preserveSourceArtifacts = false,
): Promise<BackupEngine> {
  return inspectPhysicalStoreInProcess(sourcePath, preserveSourceArtifacts, (db) =>
    readEngineAnchorIdentity(db, sourcePath),
  );
}

/** Child-only physical inspection shares the engine reader's source and cleanup custody. */
export async function inspectPhysicalStoreInProcess<T>(
  sourcePath: string,
  preserveSourceArtifacts: boolean,
  inspect: (db: DatabaseSync) => T,
): Promise<T> {
  const identity = preserveSourceArtifacts ? readDatabasePathIdentitySync(sourcePath) : undefined;
  try {
    const inspected = tryInspectSqliteReadOnlyInProcess(sourcePath, inspect, {
      preserveSourceArtifacts,
    });
    if (inspected) {
      if (identity) {
        assertExistingDatabaseIdentity(sourcePath, identity.key, identity.birthtime);
      }
      return inspected.value;
    }
  } catch (error) {
    // Ordinary backup inspection can use a committed private image under offline custody.
    // A busy preserving metadata read should report the lock without copying the store.
    if (
      preserveSourceArtifacts ||
      (!(error instanceof StateDatabaseAdmissionPendingError) &&
        !(error instanceof StateDatabaseOfflineMaintenanceError) &&
        !isSqliteLockError(error))
    ) {
      throw error;
    }
  }
  // Hot journals and incomplete WAL families still require private recovery.
  const prepared = await prepareSqliteReadOnlyCopyInProcess(sourcePath, undefined, identity);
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
