import type { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { runWithSqliteCleanup, SqliteSnapshotCleanupError } from "../sqlite-lifecycle-errors.js";
import {
  prepareSqliteReadOnlyCopyInProcess,
  requiresPrivateRollbackRecovery,
} from "../sqlite-readonly-location.js";
import { openSqliteReadOnlyDatabase } from "../sqlite-snapshot-source.js";
import { runSqliteReadSnapshotSync } from "../sqlite-transaction.js";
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
export async function readBackupEngineInProcess(sourcePath: string): Promise<BackupEngine> {
  return inspectPhysicalStoreInProcess(sourcePath, (db) =>
    readEngineAnchorIdentity(db, sourcePath),
  );
}

/** Child-only physical inspection shares the engine reader's source and cleanup custody. */
export async function inspectPhysicalStoreInProcess<T>(
  sourcePath: string,
  inspect: (db: DatabaseSync) => T,
): Promise<T> {
  try {
    using db = openSqliteReadOnlyDatabase(sourcePath);
    return runSqliteReadSnapshotSync(db, () => inspect(db));
  } catch (error) {
    if (!requiresPrivateRollbackRecovery(sourcePath, error)) {
      throw error;
    }
  }
  // A hot rollback journal requires writable recovery on independent bytes.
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
      return runSqliteReadSnapshotSync(db, () => inspect(db));
    },
  );
}
