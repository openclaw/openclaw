import fs from "node:fs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { setSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import {
  prepareSqliteReadOnlyCopyInProcess,
  prepareSqliteReadOnlyLocationInProcess,
  readSourceJournalMode,
  readSourceSidecars,
  requiresPrivateRollbackRecovery,
} from "./sqlite-readonly-location.js";
import {
  readSqliteSchemaHeader,
  readSqliteSchemaHeaderFromSnapshot,
} from "./sqlite-schema-header.js";
import { SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS } from "./sqlite-snapshot-policy.js";
import { withSqliteSourceReadDatabase } from "./sqlite-source-handle.js";

export async function inspectSqliteSchemaHeaderInProcess(
  pathname: string,
  stagingRoot?: string,
  agentSchemaVersionForOwnership?: number,
  preserveSourceArtifacts = false,
  options: { cleanupFailure?: "warn" } = {},
) {
  const canonicalPath = fs.realpathSync.native(pathname);
  if (preserveSourceArtifacts) {
    return readSqliteSchemaHeaderFromSnapshot(
      await prepareSqliteReadOnlyCopyInProcess(canonicalPath, stagingRoot),
      undefined,
      agentSchemaVersionForOwnership,
      options,
    );
  }
  const mode = readSourceJournalMode(canonicalPath);
  const sidecars = readSourceSidecars(canonicalPath);
  if (mode !== "wal" || (sidecars.wal && sidecars.shm)) {
    let readError: unknown;
    try {
      return withSqliteSourceReadDatabase(canonicalPath, "source", (database) => {
        try {
          setSqliteBusyTimeout(
            database,
            resolveTimeoutMs("infra.sqlite-source-read-busy", SQLITE_SOURCE_READ_BUSY_TIMEOUT_MS),
          );
          return readSqliteSchemaHeader(database, agentSchemaVersionForOwnership);
        } catch (error) {
          readError = error;
          throw error;
        }
      });
    } catch (error) {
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
