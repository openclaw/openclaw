import fs from "node:fs";
import { setSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import {
  prepareSqliteReadOnlyLocationInProcess,
  requiresPrivateRollbackRecovery,
} from "./sqlite-readonly-location.js";
import {
  readSqliteSchemaHeader,
  readSqliteSchemaHeaderFromSnapshot,
} from "./sqlite-schema-header.js";
import { SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS } from "./sqlite-snapshot-policy.js";
import { withSqliteSourceReadDatabase } from "./sqlite-source-handle.js";

/** Inspect fixed metadata in one read transaction, recovering hot rollback journals privately. */
export async function inspectSqliteSchemaHeaderInProcess(
  pathname: string,
  stagingRoot?: string,
  agentSchemaVersionForOwnership?: number,
  options: { cleanupFailure?: "warn" } = {},
) {
  const canonicalPath = fs.realpathSync.native(pathname);
  {
    let readError: unknown;
    try {
      return withSqliteSourceReadDatabase(canonicalPath, "source", (database) => {
        try {
          setSqliteBusyTimeout(database, SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS);
          return readSqliteSchemaHeader(database, agentSchemaVersionForOwnership);
        } catch (error) {
          readError = error;
          throw error;
        }
      });
    } catch (error) {
      // Only SQLite's recovery-required refusal permits private recovery.
      // Ordinary I/O, admission, and native close errors must stay failures.
      if (error !== readError || !requiresPrivateRollbackRecovery(canonicalPath, error)) {
        throw error;
      }
    }
  }
  const prepared = await prepareSqliteReadOnlyLocationInProcess(canonicalPath, stagingRoot);
  return readSqliteSchemaHeaderFromSnapshot(
    prepared,
    undefined,
    agentSchemaVersionForOwnership,
    options,
  );
}
