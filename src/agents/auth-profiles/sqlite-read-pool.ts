import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  isDeletedAgentDatabasePath,
  matchesAgentDatabaseReadCandidatePath,
  registerAgentDatabaseReaderCloser,
} from "../../infra/agent-database-readers.js";
import { hasErrnoCode } from "../../infra/errno.js";
import {
  clearNodeSqliteKyselyCacheForDatabase,
  enableNodeSqliteKyselyStatementCache,
} from "../../infra/kysely-sync.js";
import { isPathInside } from "../../infra/path-guards.js";
import { registerProcessExitCleanup } from "../../infra/process-exit-cleanup.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import type { SqliteAuthSchema } from "../../infra/sqlite-readonly-auth-schema.js";
import { admitSqliteSchema } from "../../infra/sqlite-schema-facts.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import { assertSupportedAgentSchemaVersion } from "../../state/openclaw-agent-db-schema-read.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../../state/openclaw-state-db-contract.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  maintenanceOwnerHasSourceCustody,
} from "../../state/openclaw-state-maintenance-context.js";

export type AuthProfileReadDatabaseOpener = (
  pathname: string,
  options: { timeout: number },
) => DatabaseSync;

const AUTH_PROFILE_READ_HANDLE_CAP = 64;
const AUTH_PROFILE_READ_IDLE_MS = 30 * 60_000;
type AuthProfileReadHandle = {
  db: DatabaseSync;
  identity: string | undefined;
  ready: boolean;
  schemaVersion?: number;
  idleTimer?: ReturnType<typeof setTimeout>;
};
const authProfileReadDatabases = new Map<string, AuthProfileReadHandle>();
let unregisterReadHandleExitClose: (() => void) | null = null;

type AuthProfileReadPoolCloseScope =
  | { kind: "database"; databasePath: string }
  | { kind: "root"; rootPath: string };

export function closeAuthProfileReadDatabase(databasePath: string): void {
  if (isArtifactPreservingStateRead("agent", databasePath)) {
    return;
  }
  const pathname = path.resolve(databasePath);
  const entry = authProfileReadDatabases.get(pathname);
  if (!entry) {
    return;
  }
  clearNodeSqliteKyselyCacheForDatabase(entry.db);
  if (entry.db.isOpen) {
    entry.db.close();
  }
  clearTimeout(entry.idleTimer);
  entry.idleTimer = undefined;
  // Failed closes remain owned so scoped disposal can retain the root and retry.
  authProfileReadDatabases.delete(pathname);
  if (authProfileReadDatabases.size === 0) {
    unregisterReadHandleExitClose?.();
    unregisterReadHandleExitClose = null;
  }
}

/** Internal lifecycle close for scoped or all process-local pooled auth-profile readers. */
export function closeAuthProfileReadPool(scope?: AuthProfileReadPoolCloseScope): void {
  if (scope?.kind === "database") {
    closeAuthProfileReadDatabase(scope.databasePath);
    return;
  }
  for (const pathname of authProfileReadDatabases.keys()) {
    if (scope?.kind !== "root" || isPathInside(scope.rootPath, pathname)) {
      closeAuthProfileReadDatabase(pathname);
    }
  }
}

registerAgentDatabaseReaderCloser((candidates, retainedPaths) => {
  for (const pathname of authProfileReadDatabases.keys()) {
    if (
      !retainedPaths?.has(pathname) &&
      candidates.some((candidate) => matchesAgentDatabaseReadCandidatePath(candidate, pathname))
    ) {
      closeAuthProfileReadDatabase(pathname);
    }
  }
});

function armReadHandleIdleClose(pathname: string, entry: AuthProfileReadHandle): void {
  if (entry.idleTimer) {
    entry.idleTimer.refresh();
    return;
  }
  const timer = runInDetachedAsyncContext(() =>
    setTimeout(() => {
      if (authProfileReadDatabases.get(pathname) !== entry || entry.idleTimer !== timer) {
        return;
      }
      try {
        closeAuthProfileReadDatabase(pathname);
      } catch (error) {
        // Retain native custody and retry at the same bounded idle interval.
        timer.refresh();
        process.emitWarning(`Failed to close idle auth profile reader: ${String(error)}`, {
          type: "AuthProfileReadPoolError",
        });
      }
    }, AUTH_PROFILE_READ_IDLE_MS),
  );
  timer.unref();
  entry.idleTimer = timer;
}

export function isMissingDatabasePath(pathname: string): boolean {
  try {
    fs.statSync(pathname);
    return false;
  } catch (error) {
    return hasErrnoCode(error, "ENOENT");
  }
}

export function acquireAuthProfileReadDatabase(
  pathname: string,
  openReadOnlyDatabase: AuthProfileReadDatabaseOpener,
  schema?: SqliteAuthSchema,
  expectedIdentity?: string,
):
  | { status: "missing" }
  | { status: "unreadable" }
  | { status: "readable"; db: DatabaseSync; pooled: boolean } {
  const resolvedPath = path.resolve(pathname);
  if (isDeletedAgentDatabasePath(resolvedPath)) {
    return { status: "missing" };
  }
  // A custodied source may open immutable while its custodian writes it during the same
  // maintenance, so its reader closes after each read instead of staying pooled.
  const inspection =
    isArtifactPreservingStateRead("agent", resolvedPath) ||
    maintenanceOwnerHasSourceCustody(getOpenClawDatabaseMaintenanceScope(), resolvedPath);
  const cached = inspection ? undefined : authProfileReadDatabases.get(resolvedPath);
  if (
    cached?.ready &&
    cached.db.isOpen &&
    (expectedIdentity === undefined || cached.identity === expectedIdentity)
  ) {
    if (schema && schema.userVersion !== cached.schemaVersion) {
      try {
        admitSqliteSchema(cached.db);
        cached.schemaVersion = assertSupportedAgentSchemaVersion(
          cached.db,
          resolvedPath,
          schema.userVersion,
        );
      } catch (error) {
        if (isSqliteLockError(error)) {
          throw error;
        }
        closeAuthProfileReadDatabase(resolvedPath);
        return { status: "unreadable" };
      }
    }
    authProfileReadDatabases.delete(resolvedPath);
    authProfileReadDatabases.set(resolvedPath, cached);
    armReadHandleIdleClose(resolvedPath, cached);
    return { status: "readable", db: cached.db, pooled: true };
  }
  if (cached) {
    closeAuthProfileReadDatabase(resolvedPath);
  }
  // A failed candidate close must be retried before another handle is opened.
  // This bounds custody to the pool plus one unadmitted candidate.
  for (const [pendingPath, entry] of inspection ? [] : authProfileReadDatabases) {
    if (!entry.ready) {
      closeAuthProfileReadDatabase(pendingPath);
    }
  }
  let db: DatabaseSync;
  try {
    db = openReadOnlyDatabase(resolvedPath, {
      timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
    });
  } catch (error) {
    if (isSqliteLockError(error)) {
      throw error;
    }
    return isMissingDatabasePath(resolvedPath) ? { status: "missing" } : { status: "unreadable" };
  }
  // The worker validates identity before transferring rows; native open also binds its own file.
  const candidate: AuthProfileReadHandle = { db, identity: expectedIdentity, ready: false };
  if (!inspection) {
    authProfileReadDatabases.set(resolvedPath, candidate);
    unregisterReadHandleExitClose ??= registerProcessExitCleanup(closeAuthProfileReadPool);
    armReadHandleIdleClose(resolvedPath, candidate);
  }
  const closeCandidate = () =>
    inspection ? db.close() : closeAuthProfileReadDatabase(resolvedPath);
  let readable = false;
  try {
    enableNodeSqliteKyselyStatementCache(db);
    admitSqliteSchema(db);
    candidate.schemaVersion = assertSupportedAgentSchemaVersion(
      db,
      resolvedPath,
      schema?.userVersion,
    );
    readable = true;
  } catch (error) {
    if (isSqliteLockError(error)) {
      closeCandidate();
      throw error;
    }
    // Invalid readers are disposed below, where native close failures propagate.
  }
  if (!readable) {
    closeCandidate();
    return { status: "unreadable" };
  }
  if (inspection) {
    return { status: "readable", db, pooled: false };
  }
  try {
    while (authProfileReadDatabases.size > AUTH_PROFILE_READ_HANDLE_CAP) {
      const oldestPath = authProfileReadDatabases.keys().next().value;
      if (oldestPath === undefined) {
        break;
      }
      closeAuthProfileReadDatabase(oldestPath);
    }
  } catch (error) {
    try {
      closeCandidate();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Unable to close auth profile readers", {
        cause: closeError,
      });
    }
    throw error;
  }
  candidate.ready = true;
  return { status: "readable", db, pooled: true };
}
