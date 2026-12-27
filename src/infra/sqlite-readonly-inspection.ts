import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { sqlitePrimaryResultCode } from "./sqlite-error-diagnostics.js";
import {
  isSqliteReadOnlyError,
  readSourceJournalMode,
  readSourceSidecars,
  requiresPrivateRollbackRecovery,
  SqliteSourceChangedError,
} from "./sqlite-readonly-location.js";
import { readSqliteSchemaCookie } from "./sqlite-schema-contract.js";
import { SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS } from "./sqlite-snapshot-policy.js";
import { withSqliteSourceReadDatabase } from "./sqlite-source-handle.js";

export function tryInspectSqliteReadOnlyInProcess<T>(
  pathname: string,
  inspect: (database: DatabaseSync) => T,
  options: {
    allowClosedWal?: boolean;
    preserveSourceArtifacts?: boolean;
    snapshotAfterClosedWalFailure?: boolean;
  } = {},
): { value: T } | undefined {
  const canonicalPath = fs.realpathSync.native(pathname);
  let mode: ReturnType<typeof readSourceJournalMode>;
  try {
    mode = readSourceJournalMode(canonicalPath);
  } catch (error) {
    if (error instanceof SqliteSourceChangedError) {
      return undefined;
    }
    throw error;
  }
  const sidecars = readSourceSidecars(canonicalPath);
  const preserve = options.preserveSourceArtifacts === true;
  const closedWal =
    !preserve && options.allowClosedWal && !sidecars.wal && !sidecars.shm && !sidecars.journal;
  if (
    mode === "empty" ||
    (mode === "wal" && !(sidecars.wal && sidecars.shm) && !closedWal) ||
    (preserve && (mode !== "wal" || sidecars.journal))
  ) {
    return undefined;
  }
  const read = (database: DatabaseSync) => {
    try {
      // sqlite-allow-raw -- SQLite connection policy and deferred read admission, not a row query.
      database.exec(
        `PRAGMA busy_timeout = ${resolveTimeoutMs("infra.sqlite-source-read-busy", SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS)}; PRAGMA trusted_schema = OFF; BEGIN;`,
      );
      // sqlite-allow-raw -- Stepping this SQLite pragma pins the schema read snapshot.
      database.prepare("PRAGMA schema_version;").get();
    } catch (error) {
      let currentMode: ReturnType<typeof readSourceJournalMode>;
      try {
        currentMode = readSourceJournalMode(canonicalPath);
      } catch (inspectionError) {
        if (inspectionError instanceof SqliteSourceChangedError) {
          return undefined;
        }
        throw inspectionError;
      }
      const currentSidecars = readSourceSidecars(canonicalPath);
      if (
        (currentMode === "wal" && !(currentSidecars.wal && currentSidecars.shm)) ||
        (currentMode === "rollback" && currentSidecars.journal && isSqliteReadOnlyError(error)) ||
        (preserve && isSqliteReadOnlyError(error))
      ) {
        return undefined;
      }
      throw error;
    }
    const value = inspect(database);
    // sqlite-allow-raw -- End the read-only snapshot without committing any source changes.
    database.exec("ROLLBACK;");
    return { value };
  };
  try {
    return withSqliteSourceReadDatabase(canonicalPath, "source", read, { readOnlyShm: preserve });
  } catch (error) {
    if (mode === "wal" && closedWal && options.snapshotAfterClosedWalFailure) {
      return undefined;
    }
    if (preserve && isSqliteCantOpenError(error)) {
      return undefined;
    }
    throw error;
  }
}

const SQLITE_CANTOPEN_RESULT_CODE = 14;

function isSqliteCantOpenError(error: unknown): boolean {
  return sqlitePrimaryResultCode(error) === SQLITE_CANTOPEN_RESULT_CODE;
}

export function requiresSqliteRollbackRecoveryInProcess(pathname: string): boolean {
  return withSqliteSourceReadDatabase(pathname, "source", (database) => {
    try {
      readSqliteSchemaCookie(database);
      return false;
    } catch (error) {
      if (!requiresPrivateRollbackRecovery(pathname, error)) {
        throw error;
      }
      return true;
    }
  });
}
