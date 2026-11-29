import fs from "node:fs";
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

const SQLITE_HEADER_BYTES = 100;
// https://sqlite.org/fileformat2.html#user_version_number
const SQLITE_HEADER_USER_VERSION_OFFSET = 60;

/**
 * Every anchor writer (`openEngineStore` on a store without data, port publication into an
 * empty file, restore of a captured anchor) leaves the header's user_version at zero, and an
 * anchor is never created over a store that has a schema. Versioned stores carry their schema
 * version there, so a nonzero value rules the file out as an anchor. A file claiming to be an
 * anchor with a nonzero version is classified as SQLite; its capture's integrity check decides.
 * This is a plain read in the probe child, which holds no SQLite locks on the source.
 */
function isVersionedSqliteStore(sourcePath: string): boolean {
  const header = Buffer.alloc(SQLITE_HEADER_BYTES);
  const fd = fs.openSync(sourcePath, "r");
  try {
    if (fs.readSync(fd, header, 0, SQLITE_HEADER_BYTES, 0) < SQLITE_HEADER_BYTES) {
      return false;
    }
  } finally {
    fs.closeSync(fd);
  }
  return (
    header.toString("latin1", 0, 16) === "SQLite format 3\0" &&
    header.readUInt32BE(SQLITE_HEADER_USER_VERSION_OFFSET) !== 0
  );
}

/** Child-only: ordinary live reads need only the schema and anchor pages. */
export async function readBackupEngineInProcess(
  sourcePath: string,
  preserveSourceArtifacts = false,
): Promise<BackupEngine> {
  // An artifact-preserving probe copies the whole source; a versioned store cannot be an anchor.
  if (preserveSourceArtifacts && isVersionedSqliteStore(sourcePath)) {
    return { engine: "sqlite" };
  }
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
  if (!preserveSourceArtifacts) {
    try {
      const inspected = tryInspectSqliteReadOnlyInProcess(sourcePath, inspect);
      if (inspected) {
        return inspected.value;
      }
    } catch (error) {
      // Offline custody and exclusive source locks can prevent native inspection.
      // A private read keeps the established committed-image inspection contract.
      if (
        !(error instanceof StateDatabaseAdmissionPendingError) &&
        !(error instanceof StateDatabaseOfflineMaintenanceError) &&
        !isSqliteLockError(error)
      ) {
        throw error;
      }
    }
  }
  // Strict captures, hot journals, and incomplete WAL families keep private bytes.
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
