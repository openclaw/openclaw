import type { DatabaseSync } from "node:sqlite";
import {
  assertSqliteIntegrity,
  isTerminalSqliteIntegrityError,
  SqliteRepairableForeignKeyError,
  type SqliteIntegrityCheckOptions,
} from "../infra/sqlite-integrity.js";
import { readOpenClawDatabaseQuarantineFailure } from "./openclaw-quarantine-store.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";

/** A recorded open failure or quarantine verdict makes Doctor rescan indexes and clear it. */
export function hasRecordedStateDatabaseDamage(pathname: string, env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    openClawStateDatabaseCache.getOpenClawStateDatabaseRecordedFailure(pathname) ||
    readOpenClawDatabaseQuarantineFailure("state", pathname, { env, fresh: true }),
  );
}

/**
 * Doctor's index repair decision: "corrupt" proves damage that only an index scan can
 * repair, "foreign-key" leaves known orphan rows to the readability repair, and any
 * other failure (busy, unreadable) is thrown to the caller.
 */
export function classifyStateDatabaseIntegrity(
  database: DatabaseSync,
  pathname: string,
  integrity: SqliteIntegrityCheckOptions,
): "verified" | "corrupt" | "foreign-key" {
  try {
    assertSqliteIntegrity(database, pathname, integrity);
    return "verified";
  } catch (error) {
    if (error instanceof Error && isTerminalSqliteIntegrityError(error)) {
      return "corrupt";
    }
    if (error instanceof SqliteRepairableForeignKeyError) {
      return "foreign-key";
    }
    throw error;
  }
}
