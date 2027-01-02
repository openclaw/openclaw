import { existsSync } from "node:fs";
import path from "node:path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { getSqliteRuntimeCapabilities } from "../infra/bun-sqlite-library.js";
import {
  getDatabaseEngineSelection,
  withDatabaseEngineSelection,
} from "../infra/database-engine/context.js";
import { isPostgresWriterOperation } from "../infra/database-engine/writer-operation.js";
import { enableNodeSqliteKyselyStatementCache } from "../infra/kysely-sync-cache-state.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runPostgresReadSnapshotSync } from "../infra/postgres-sync/transaction.js";
import { registerProcessExitCleanup } from "../infra/process-exit-cleanup.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import {
  resolveSqliteDatabaseFilePath,
  retainSqliteDatabaseAdmissionForPath,
} from "../infra/sqlite-database-admission.js";
import { isSqliteCorruptionError } from "../infra/sqlite-error-diagnostics.js";
import { SQLITE_IDLE_HANDLE_TTL_MS } from "../infra/sqlite-handle-lifecycle.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import {
  createSqliteLifecycleAggregateError,
  SqliteCoordinatorError,
  throwSqliteLifecycleErrors,
} from "../infra/sqlite-lifecycle-errors.js";
import { retainSnapshotTempDirectory } from "../infra/sqlite-readonly-location-cleanup.js";
import type { PreparedSqliteReadOnlyLocation } from "../infra/sqlite-readonly-location.types.js";
import { runSqliteReadOperationSync } from "../infra/sqlite-schema-facts.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { acquireSqliteSnapshotReadToken } from "../infra/sqlite-snapshot-staging.js";
import { assertTransactionUsable, runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import type { SqliteSchemaErrorContext } from "../infra/sqlite-user-version.js";
import { createSqliteWalReclamationResult } from "../infra/sqlite-wal-reclamation.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  observeOpenClawDatabaseMaintenanceResource,
} from "./openclaw-state-db-async-lifecycle.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import {
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  OPENCLAW_STATE_SCHEMA_VERSION,
  type OpenClawStateDatabaseOptions,
  type OpenClawStateDatabase,
  type OpenClawStateSchemaReadAdmission,
} from "./openclaw-state-db-contract.js";
import {
  assertStateFileSnapshotAllowed,
  isStatePostgres,
  openExistingStatePostgresConnection,
} from "./openclaw-state-db-engine.js";
import { assertExistingOpenClawStateRuntimeSchema } from "./openclaw-state-db-existing-schema.js";
import { openTrackedStateDatabaseResult } from "./openclaw-state-db-handle.js";
import {
  invalidateOpenClawStateRuntimeIntegrity,
  type OpenClawStateIntegrityPolicy,
} from "./openclaw-state-db-integrity-admission.js";
import { assertOpenClawStateDatabaseForMaintenance } from "./openclaw-state-db-maintenance.js";
import { assertStateReadSchemaForPolicy } from "./openclaw-state-db-read-schema.js";
import { isExistingOpenClawStateSchema } from "./openclaw-state-db-schema-policy.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
  type StateSchemaContentVersionRowReader,
} from "./openclaw-state-db-schema-version.js";
import { resolveDatabasePath } from "./openclaw-state-db.paths.js";
import { hasAdmittedMaintenanceLiveAuthorityReads } from "./openclaw-state-maintenance-context.js";
import { withPostgresSchemaAdmissionRetry } from "./openclaw-state-postgres-admission.js";
import { postgresStateReadSnapshot } from "./openclaw-state-postgres-snapshot-context.js";
import type { OpenClawStateReadOnlyDatabase } from "./openclaw-state-read.types.js";

export type OpenClawStateReadConnection = {
  database: { db: EngineConnection; path: string };
  snapshotSource?: {
    retain(): {
      location: string;
      cleanupRoot?: string;
      release(): Promise<void>;
    };
  };
  close: (retain?: boolean) => boolean;
};

type StateReadSource =
  | string
  | PreparedSqliteReadOnlyLocation
  | { location: string; connection: OpenClawStateReadConnection };

type RetainedReader = {
  connection: OpenClawStateReadConnection;
  identity: DatabasePathIdentity;
  quarantineAdmission?: ReturnType<typeof retainSqliteDatabaseAdmissionForPath>;
  retiring: boolean;
  borrowed: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};
const retainedReaders = new Map<string, RetainedReader>();
const corruptedReaders = new WeakSet<EngineConnection>();
let unregisterExitClose: (() => void) | undefined;

function retireReader(reader: RetainedReader): void {
  if (retainedReaders.get(reader.identity.key) !== reader) {
    return;
  }
  clearTimeout(reader.idleTimer);
  reader.idleTimer = undefined;
  reader.retiring = true;
  reader.connection.close();
  reader.quarantineAdmission?.release();
  retainedReaders.delete(reader.identity.key);
  if (!retainedReaders.size) {
    unregisterExitClose?.();
    unregisterExitClose = undefined;
  }
}

function scheduleReaderRetirement(reader: RetainedReader): void {
  if (
    !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources ||
    retainedReaders.get(reader.identity.key) !== reader
  ) {
    return;
  }
  reader.idleTimer ??= runInDetachedAsyncContext(() =>
    setTimeout(() => {
      try {
        retireReader(reader);
      } catch (error) {
        process.emitWarning(`Idle shared-state reader cleanup failed: ${String(error)}`);
        scheduleReaderRetirement(reader);
      }
    }, SQLITE_IDLE_HANDLE_TTL_MS).unref(),
  );
  reader.idleTimer.refresh();
}

function closeMatchingStateReaders(matches: (reader: RetainedReader) => boolean): void {
  const errors: unknown[] = [];
  for (const reader of retainedReaders.values()) {
    if (matches(reader)) {
      try {
        retireReader(reader);
      } catch (error) {
        errors.push(error);
      }
    }
  }
  throwSqliteLifecycleErrors(errors, "Retained shared-state reader cleanup failed.");
}

export function closeRetainedOpenClawStateReadConnections(identity?: string): void {
  closeMatchingStateReaders((reader) => identity === undefined || reader.identity.key === identity);
}

export function closeIdleOpenClawStateReadConnections(): void {
  closeMatchingStateReaders((reader) => !reader.borrowed);
}

function borrowStateReadConnection(
  pathname: string,
  expectedIdentity?: string,
  quarantineStorePath?: string,
): OpenClawStateSettledRead<OpenClawStateReadConnection> {
  if (isStatePostgres()) {
    return openStateReadConnectionResult(pathname, pathname, expectedIdentity, undefined, true);
  }
  isExistingOpenClawStateSchema(pathname);
  const identity = readDatabasePathIdentitySync(pathname);
  if (expectedIdentity !== undefined) {
    assertExistingDatabaseIdentity(pathname, expectedIdentity);
  }
  for (const previous of retainedReaders.values()) {
    if (
      previous.identity.canonicalPath === identity.canonicalPath &&
      previous.identity.key !== identity.key
    ) {
      retireReader(previous);
    }
  }
  if (!identity.key.startsWith("file:")) {
    return openStateReadConnectionResult(pathname, pathname, expectedIdentity);
  }
  let reader = retainedReaders.get(identity.key);
  if (reader?.retiring || (reader && !reader.connection.database.db.isOpen)) {
    retireReader(reader);
    reader = undefined;
  }
  if (reader?.borrowed) {
    return openStateReadConnectionResult(pathname, pathname, identity.key);
  }
  if (!reader) {
    const opening = openStateReadConnectionResult(pathname, pathname, identity.key);
    if (opening.status === "unavailable") {
      return opening;
    }
    reader = { connection: opening.value, identity, retiring: false, borrowed: false };
    retainedReaders.set(identity.key, reader);
    unregisterExitClose ??= registerProcessExitCleanup(closeRetainedOpenClawStateReadConnections);
  }
  const retained = reader;
  if (
    retained.quarantineAdmission?.location !== quarantineStorePath ||
    !retained.quarantineAdmission?.isCurrent()
  ) {
    retained.quarantineAdmission?.release();
    retained.quarantineAdmission = undefined;
    try {
      retained.quarantineAdmission = quarantineStorePath
        ? retainSqliteDatabaseAdmissionForPath(quarantineStorePath)
        : undefined;
    } catch {}
  }
  observeOpenClawDatabaseMaintenanceResource(retained);
  retained.borrowed = true;
  return {
    status: "available",
    value: {
      database: { db: retained.connection.database.db, path: pathname },
      close(keep) {
        retained.borrowed = false;
        if (
          keep &&
          retained.connection.database.db.isOpen &&
          !retained.connection.database.db.isTransaction
        ) {
          scheduleReaderRetirement(retained);
        } else {
          retireReader(retained);
        }
        return true;
      },
    },
  };
}

class SnapshotCleanupIncompleteError extends Error {}

export type OpenClawStateSettledRead<T> =
  | { status: "available"; value: T }
  | { status: "unavailable"; error: unknown };

export function assertStateReadSchema(
  database: EngineConnection,
  pathname: string,
  integrityPolicy?: OpenClawStateIntegrityPolicy,
  context: SqliteSchemaErrorContext = "runtime",
): void {
  assertStateReadSchemaForPolicy(
    database,
    pathname,
    isExistingOpenClawStateSchema(pathname, database),
    integrityPolicy,
    undefined,
    context,
  );
}

export function withOpenClawStateReadOnlyLocation<T>(
  operation: (database: OpenClawStateReadOnlyDatabase) => T,
  pathname: string,
  source: StateReadSource,
  openStateSchemaReadAdmission?: OpenClawStateSchemaReadAdmission,
  expectedIdentity?: string,
  snapshotRoot?: string,
  retainConnection = false,
  readContentVersionRow?: StateSchemaContentVersionRowReader,
  quarantineStorePath?: string,
): T {
  const result = readOpenClawStateReadOnlyLocation(
    operation,
    pathname,
    source,
    openStateSchemaReadAdmission,
    expectedIdentity,
    snapshotRoot,
    retainConnection,
    readContentVersionRow,
    quarantineStorePath,
  );
  if (result.status === "unavailable") {
    throw result.error;
  }
  return result.value;
}

export function readOpenClawStateReadOnlyLocation<T>(
  operation: (database: OpenClawStateReadOnlyDatabase) => T,
  pathname: string,
  source: StateReadSource,
  openStateSchemaReadAdmission?: OpenClawStateSchemaReadAdmission,
  expectedIdentity?: string,
  snapshotRoot?: string,
  retainConnection = false,
  readContentVersionRow?: StateSchemaContentVersionRowReader,
  quarantineStorePath?: string,
): OpenClawStateSettledRead<T> {
  const retained =
    typeof source !== "string" && "connection" in source ? source.connection : undefined;
  const ownedSource =
    typeof source !== "string" && "connection" in source ? source.location : source;
  const opening = retained
    ? ({ status: "available", value: retained } as const)
    : retainConnection && ownedSource === pathname && !snapshotRoot
      ? borrowStateReadConnection(pathname, expectedIdentity, quarantineStorePath)
      : openStateReadConnectionResult(pathname, ownedSource, expectedIdentity, snapshotRoot, true);
  if (opening.status === "unavailable") {
    return opening;
  }
  const opened = opening.value;
  const errors: unknown[] = [];
  let closeAdmission: (() => void) | undefined;
  let result!: OpenClawStateSettledRead<T>;
  try {
    if (openStateSchemaReadAdmission && !isPostgresSqlConnection(opened.database.db)) {
      closeAdmission = openStateSchemaReadAdmission(opened.database.db);
    }
    const existingSchema = isExistingOpenClawStateSchema(pathname, opened.database.db);
    const context = openStateSchemaReadAdmission ? "doctor-maintenance" : "runtime";
    try {
      let operationStarted = false;
      const snapshot = postgresStateReadSnapshot.getStore();
      const [snapshotId, instance] =
        snapshot?.path === pathname ? snapshot.snapshot.split("@") : [];
      const read = () =>
        runSqliteReadOperationSync(opened.database.db, () => {
          admitStateSchemaFacts(opened.database.db, pathname, context);
          assertStateReadSchemaForPolicy(
            opened.database.db,
            pathname,
            existingSchema,
            undefined,
            readContentVersionRow,
            context,
          );
          operationStarted = true;
          const value = operation(opened.database);
          if (ownedSource === pathname && isPromiseLike(value)) {
            throw new SqliteCoordinatorError("SQLite source read must remain synchronous");
          }
          return value;
        });
      const readTransaction = () =>
        isPostgresSqlConnection(opened.database.db)
          ? runPostgresReadSnapshotSync(
              opened.database.db,
              () => {
                if (snapshotId) {
                  // sqlite-allow-raw: PostgreSQL imports the retained worker's MVCC snapshot before any read.
                  opened.database.db.exec(
                    `SET TRANSACTION SNAPSHOT '${snapshotId.replaceAll("'", "''")}'`,
                  );
                }
                return read();
              },
              instance?.startsWith("writer:")
                ? { writerInstance: instance.slice("writer:".length) }
                : { readerInstance: instance },
            )
          : retained && ownedSource === pathname
            ? runSqliteReadSnapshotSync(opened.database.db, read)
            : read();
      const value = withPostgresSchemaAdmissionRetry(
        opened.database.db,
        readTransaction,
        () => !operationStarted && snapshot?.path !== pathname,
      );
      result = { status: "available", value };
    } catch (error) {
      if (!isPostgresSqlConnection(opened.database.db) && isSqliteCorruptionError(error)) {
        invalidateOpenClawStateRuntimeIntegrity(opened.database.db);
        corruptedReaders.add(opened.database.db);
      }
      result = { status: "unavailable", error };
    }
    assertTransactionUsable(opened.database.db);
  } catch (error) {
    errors.push(error);
  }
  try {
    closeAdmission?.();
  } catch (error) {
    errors.push(error);
  }
  try {
    const allowDeferredSnapshotCleanup =
      typeof source !== "string" &&
      errors.length === 0 &&
      result?.status === "available" &&
      !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources;
    if (
      !retained &&
      !opened.close(
        errors.length === 0 &&
          result?.status === "available" &&
          !corruptedReaders.has(opened.database.db),
      ) &&
      !allowDeferredSnapshotCleanup
    ) {
      throw new SnapshotCleanupIncompleteError("Shared-state snapshot cleanup is incomplete.");
    }
  } catch (error) {
    errors.push(error);
  }
  if (errors.length) {
    if (result?.status === "unavailable" && !errors.includes(result.error)) {
      errors.unshift(result.error);
    }
    throwSqliteLifecycleErrors(errors, "Shared-state read and reader cleanup failed.");
  }
  return result;
}

export function openOpenClawStateReadOnlyLocation(
  pathname: string,
  source: string | PreparedSqliteReadOnlyLocation,
) {
  const connection = openOpenClawStateReadConnection(pathname, source);
  try {
    runSqliteReadOperationSync(connection.database.db, () => {
      admitStateSchemaFacts(connection.database.db, pathname);
      assertStateReadSchema(connection.database.db, pathname);
    });
  } catch (error) {
    try {
      connection.close();
    } catch (cleanupError) {
      throwSqliteLifecycleErrors(
        [error, cleanupError],
        "Shared-state reader admission and cleanup failed.",
      );
    }
    throw error;
  }
  return connection;
}

export function openOpenClawStateReadConnection(
  pathname: string,
  source: string | PreparedSqliteReadOnlyLocation,
  expectedIdentity?: string,
  snapshotRoot?: string,
): OpenClawStateReadConnection {
  const result = openStateReadConnectionResult(pathname, source, expectedIdentity, snapshotRoot);
  if (result.status === "unavailable") {
    throw result.error;
  }
  return result.value;
}

function openStateReadConnectionResult(
  pathname: string,
  source: string | PreparedSqliteReadOnlyLocation,
  expectedIdentity?: string,
  snapshotRoot?: string,
  checkSchemaPolicy = false,
): OpenClawStateSettledRead<OpenClawStateReadConnection> {
  const snapshot = typeof source === "string" ? undefined : source;
  const location = typeof source === "string" ? source : source.location;
  const physicalLocation = resolveSqliteDatabaseFilePath(location);
  const options = { readOnly: true, timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS };
  let releaseToken: (() => void) | undefined;
  const cleanupFailedOpen = (error: unknown) => {
    const errors = [error];
    try {
      releaseToken?.();
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    try {
      if (snapshot && !snapshot.cleanup()) {
        errors.push(
          new SnapshotCleanupIncompleteError("Shared-state snapshot cleanup is incomplete."),
        );
      }
    } catch (cleanupError) {
      errors.push(cleanupError);
    }
    if (errors.length > 1) {
      throw createSqliteLifecycleAggregateError(
        errors,
        "Shared-state reader open and cleanup failed.",
        error,
      );
    }
  };
  let native: ReturnType<typeof openTrackedStateDatabaseResult>;
  try {
    if (isStatePostgres()) {
      if (source !== pathname || snapshotRoot) {
        assertStateFileSnapshotAllowed();
      }
      if (checkSchemaPolicy) {
        isExistingOpenClawStateSchema(pathname);
      }
      const selection = getDatabaseEngineSelection();
      const input = selection?.postgres;
      const inspect = () => openExistingStatePostgresConnection(pathname, expectedIdentity);
      const postgres =
        selection &&
        input?.reader &&
        input.ownership === "installation" &&
        !input.ownerLock &&
        isPostgresWriterOperation()
          ? withDatabaseEngineSelection(
              { ...selection, postgres: { ...input, readOnly: true } },
              inspect,
            )
          : inspect();
      if (postgres) {
        return { status: "available", value: postgres };
      }
    }
    if (expectedIdentity !== undefined) {
      assertExistingDatabaseIdentity(physicalLocation, expectedIdentity);
    }
    releaseToken = snapshotRoot ? acquireSqliteSnapshotReadToken(snapshotRoot) : undefined;
    if (checkSchemaPolicy) {
      isExistingOpenClawStateSchema(pathname);
    }
    if (location === pathname) {
      native = openTrackedStateDatabaseResult(pathname, options);
    } else {
      try {
        native = { status: "available", database: openNodeSqliteDatabase(location, options) };
      } catch (error) {
        native = { status: "unavailable", error };
      }
    }
  } catch (error) {
    cleanupFailedOpen(error);
    throw error;
  }
  if (native.status === "unavailable") {
    cleanupFailedOpen(native.error);
    return native;
  }
  const db = native.database;
  let closed = false;
  let closing = false;
  let snapshotReaders = 0;
  const database = {
    db,
    path: pathname,
    afterClose: (): undefined => {
      releaseToken?.();
      if (snapshot && snapshotReaders === 0 && !snapshot.cleanup()) {
        throw new SnapshotCleanupIncompleteError("Shared-state snapshot cleanup is incomplete.");
      }
      return undefined;
    },
  };
  const connection: OpenClawStateReadConnection = {
    database: { db, path: pathname },
    snapshotSource: snapshot
      ? {
          retain() {
            if (closing || closed) {
              throw new Error("Shared-state snapshot source is closing or closed");
            }
            const release = retainSnapshotTempDirectory(
              snapshot.cleanupRoot ?? path.dirname(snapshot.location),
            );
            snapshotReaders++;
            let released = false;
            return {
              location: snapshot.location,
              cleanupRoot: snapshot.cleanupRoot,
              async release() {
                if (!released) {
                  released = true;
                  release();
                  snapshotReaders--;
                }
                if (closed && snapshotReaders === 0 && !(await snapshot.cleanupAsync())) {
                  throw new SnapshotCleanupIncompleteError(
                    "Shared-state snapshot cleanup is incomplete.",
                  );
                }
              },
            };
          },
        }
      : undefined,
    close() {
      if (closed) {
        return false;
      }
      closing = true;
      const errors = openClawStateDatabaseCache.closeOpenClawStateDatabaseHandle(database);
      if (errors.length === 1 && errors[0] instanceof SnapshotCleanupIncompleteError) {
        return false;
      }
      throwSqliteLifecycleErrors(errors, "Shared-state reader cleanup failed.");
      closed = true;
      return true;
    },
  };
  try {
    enableNodeSqliteKyselyStatementCache(db);
    if (expectedIdentity !== undefined) {
      assertExistingDatabaseIdentity(physicalLocation, expectedIdentity);
    }
  } catch (error) {
    try {
      if (!connection.close()) {
        throw new SnapshotCleanupIncompleteError("Shared-state snapshot cleanup is incomplete.");
      }
    } catch (cleanupError) {
      throw createSqliteLifecycleAggregateError(
        [error, cleanupError],
        "Shared-state reader identity and cleanup failed.",
        error,
      );
    }
    throw error;
  }
  return { status: "available", value: connection };
}

export function readOnlyStateDatabase(
  database: Pick<OpenClawStateDatabase, "db" | "path">,
  close: () => boolean,
): OpenClawStateDatabase {
  return {
    ...database,
    walMaintenance: {
      checkpoint: () => false,
      stop: async () => {},
      reclaimFreePages: createSqliteWalReclamationResult,
      close,
    },
  };
}

export async function openExistingOpenClawStateDatabaseReadOnly(
  options: OpenClawStateDatabaseOptions & {
    requireCanonicalSchema?: boolean;
    integrityCheck?: "quick" | "full";
  } = {},
): Promise<OpenClawStateDatabase | undefined> {
  const pathname = resolveDatabasePath(options);
  isExistingOpenClawStateSchema(pathname);
  if (!existsSync(pathname)) {
    return undefined;
  }
  openClawStateDatabaseCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(
    pathname,
    options.env ?? process.env,
  );
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  const prepared =
    isStatePostgres() ||
    (maintenance && hasAdmittedMaintenanceLiveAuthorityReads(maintenance, pathname))
      ? pathname
      : await prepareSqliteReadOnlyLocation(pathname);
  const connection = openOpenClawStateReadConnection(pathname, prepared);
  const { db } = connection.database;
  try {
    if (isPostgresSqlConnection(db)) {
      assertSupportedStateSchemaVersion(db, pathname);
    } else if (isExistingOpenClawStateSchema(pathname, db) || options.requireCanonicalSchema) {
      assertExistingOpenClawStateRuntimeSchema(db, pathname);
    } else {
      assertSupportedStateSchemaVersion(db, pathname);
      if (options.integrityCheck) {
        assertSqliteIntegrity(db, pathname, { check: options.integrityCheck });
      }
      if (readStateSchemaContentVersion(db) >= OPENCLAW_STATE_SCHEMA_VERSION) {
        assertOpenClawStateDatabaseForMaintenance(db, { pathname });
      }
    }
  } catch (error) {
    try {
      connection.close();
    } catch {}
    throw error;
  }
  return readOnlyStateDatabase(connection.database, connection.close);
}
