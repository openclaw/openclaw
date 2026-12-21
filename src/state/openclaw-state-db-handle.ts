import type { DatabaseSync } from "node:sqlite";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import {
  clearNodeSqliteKyselyCacheForDatabase,
  registerNodeSqliteDisposeCallback,
} from "../infra/kysely-sync-cache-state.js";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "../infra/node-sqlite.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection, sqlPublicationAnchor } from "../infra/sql-connection.js";
import { setSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { prepareSqliteDatabaseCleanClose } from "../infra/sqlite-database-admission.js";
import { withSqliteNativeOpen } from "../infra/sqlite-error-diagnostics.js";
import { isSqliteWalWorkerMaintained } from "../infra/sqlite-wal-write-admission.js";
import { setSqliteSynchronous } from "../infra/sqlite-wal.js";
import {
  assertExistingDatabaseIdentity,
  readDatabasePathIdentitySync,
  type DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { OpenClawStateDatabase, StateDatabaseHandle } from "./openclaw-state-db-contract.js";

const identities = resolveGlobalSingleton(
  Symbol.for("openclaw.stateNativeIdentities"),
  () => new WeakMap<DatabaseSync, DatabasePathIdentity>(),
);

export function readTrackedStateDatabaseIdentity(database: EngineConnection) {
  return identities.get(sqlPublicationAnchor(database));
}

type StateDatabaseOpenOptions = {
  existingOnly?: boolean;
  expectedIdentity?: string;
  readOnly?: boolean;
  timeout?: number;
  enableForeignKeyConstraints?: false;
  // Omitted keeps SQLite's default (FULL), which rare ledger-style writers rely on.
  synchronous?: "NORMAL";
};

export function openTrackedStateDatabase(
  pathname: string,
  options?: StateDatabaseOpenOptions,
): DatabaseSync {
  const result = openTrackedStateDatabaseResult(pathname, options);
  if (result.status === "unavailable") {
    throw result.error;
  }
  return result.database;
}

export function openTrackedStateDatabaseResult(
  pathname: string,
  options?: StateDatabaseOpenOptions,
): { status: "available"; database: DatabaseSync } | { status: "unavailable"; error: unknown } {
  assertStateDatabaseAccessAllowed(pathname);
  try {
    if (options?.expectedIdentity !== undefined) {
      assertExistingDatabaseIdentity(pathname, options.expectedIdentity);
    }
    const location =
      options?.existingOnly || options?.expectedIdentity !== undefined
        ? resolveExistingSqliteFileUri(pathname)
        : pathname;
    const nativeOptions = options?.readOnly
      ? { readOnly: true, timeout: options.timeout }
      : { enableForeignKeyConstraints: options?.enableForeignKeyConstraints };
    const openingIdentity = readDatabasePathIdentitySync(pathname);
    const database = withSqliteNativeOpen(() => openNodeSqliteDatabase(location, nativeOptions));
    try {
      assertStateDatabaseAccessAllowed(pathname);
      if (!options?.readOnly && options?.synchronous) {
        setSqliteSynchronous(database, options.synchronous);
      }
      if (openingIdentity.key.startsWith("file:")) {
        assertExistingDatabaseIdentity(pathname, openingIdentity.key, openingIdentity.birthtime);
      }
      const identity = openingIdentity.key.startsWith("file:")
        ? openingIdentity
        : readDatabasePathIdentitySync(pathname);
      if (identity.key.startsWith("file:")) {
        identities.set(database, identity);
        const unregister = registerNodeSqliteDisposeCallback(database, () => {
          identities.delete(database);
          unregister();
        });
      }
    } catch (error) {
      database.close();
      throw error;
    }
    return { status: "available", database };
  } catch (error) {
    return { status: "unavailable", error };
  }
}

export function closeTrackedStateDatabase(database: DatabaseSync): void {
  if (database.isOpen) {
    database.close();
  }
}

export function closeStateDatabaseHandle(
  database: StateDatabaseHandle,
  options?: Parameters<OpenClawStateDatabase["walMaintenance"]["close"]>[0],
): { errors: unknown[]; cleanupPending: boolean } {
  const errors: unknown[] = [];
  if (isPostgresSqlConnection(database.db)) {
    for (const connection of [database.db, database.db.anchor]) {
      if (connection === database.db.anchor && database.db.isOpen) {
        break;
      }
      try {
        if (connection.isOpen) {
          connection.close();
        }
      } catch (error) {
        errors.push(error);
      }
    }
    let cleanupPending = database.db.isOpen || database.db.anchor.isOpen;
    if (!cleanupPending) {
      try {
        database.afterClose?.();
      } catch (error) {
        errors.push(error);
        cleanupPending = true;
      }
    }
    return { errors, cleanupPending };
  }
  using seal = prepareSqliteDatabaseCleanClose(database.db);
  const delegated = isSqliteWalWorkerMaintained(database.db);
  const priorCheckpointError = database.walMaintenance?.health?.state === "error";
  let checkpointed = false;
  try {
    if (database.db.isOpen && !delegated) {
      setSqliteBusyTimeout(database.db, 0);
    }
    checkpointed =
      database.walMaintenance?.close(options) === true && options?.checkpointMode !== "PASSIVE";
  } catch (error) {
    errors.push(error);
  }
  try {
    clearNodeSqliteKyselyCacheForDatabase(database.db);
  } catch (error) {
    errors.push(error);
  }
  try {
    closeTrackedStateDatabase(database.db);
  } catch (error) {
    errors.push(error);
  }
  let cleanupPending = false;
  if (!database.db.isOpen) {
    try {
      database.afterClose?.();
    } catch (error) {
      errors.push(error);
      cleanupPending = true;
    }
  }
  if (
    errors.length === 0 &&
    !cleanupPending &&
    options?.checkpointMode !== "PASSIVE" &&
    (checkpointed || (delegated && !priorCheckpointError))
  ) {
    seal.publish();
  }
  return { errors, cleanupPending };
}
