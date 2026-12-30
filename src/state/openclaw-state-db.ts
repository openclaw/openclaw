import { existsSync } from "node:fs";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import {
  assertStateDatabaseAccessAllowed,
  withStateDatabaseColdAdmission,
} from "../infra/gateway-state-owner.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import {
  normalizeSqliteNonNegativeInteger,
  runWithSqliteBusyTimeout,
  setSqliteBusyTimeout,
  type SqliteLockFailureReporting,
} from "../infra/sqlite-busy-timeout.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import { captureSqliteReaderOwner } from "../infra/sqlite-reader-lifecycle.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  getAdmittedSqliteSchemaFacts,
  invalidateSqliteSchemaFacts,
} from "../infra/sqlite-schema-facts.js";
import {
  openSqliteReadOnlyDatabase,
  prepareArtifactPreservingSqliteRead,
} from "../infra/sqlite-snapshot-source.js";
import { assertTransactionUsable } from "../infra/sqlite-transaction.js";
import {
  StateSchemaMutationConflictError,
  withStateDatabaseSchemaMaintenance,
  withStateDatabaseSchemaMaintenanceAsync,
} from "../infra/state-database-maintenance.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { isArtifactPreservingStateRead } from "./artifact-preserving-state-reads.js";
import {
  getStateSchemaVersionAdmission,
  readPublishedStateSchemaVersion,
} from "./openclaw-state-db-admission.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  observeOpenClawDatabaseMaintenanceResource,
} from "./openclaw-state-db-async-lifecycle.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openClawStateDatabaseCache as stateDbCache,
  recordOpenClawStateDatabaseOpenFailure,
} from "./openclaw-state-db-cache.js";
import {
  OPENCLAW_DATABASE_SCHEMA_DOCS_URL,
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  OPENCLAW_STATE_SCHEMA_VERSION,
  type OpenClawStateDatabase,
  type OpenClawStateDatabaseOptions,
  type StateWriteTransactionOptions,
} from "./openclaw-state-db-contract.js";
import {
  repairDoctorStateSchema,
  repairDoctorStateSchemaAsync,
} from "./openclaw-state-db-doctor-repair.js";
import { openDoctorStateSchemaReadAdmission } from "./openclaw-state-db-doctor-schema.js";
import { assertStateFileSnapshotAllowed, isStatePostgres } from "./openclaw-state-db-engine.js";
import { assertStateDatabaseSchemaAdmission } from "./openclaw-state-db-existing-schema.js";
import { needsOpenClawStateDatabaseSchemaRepair } from "./openclaw-state-db-fast-path.js";
import {
  assertOpenClawStateDatabaseForMaintenance,
  markCurrentStateSchemaVersion,
} from "./openclaw-state-db-maintenance.js";
import {
  openUnpublishedStateDatabase,
  openUnpublishedStateDatabaseAsync,
  runStateOpenSteps,
  runStateOpenStepsAsync,
} from "./openclaw-state-db-open.js";
import { ensureOpenClawStatePermissions } from "./openclaw-state-db-permissions.js";
import { readOnlyStateDatabase } from "./openclaw-state-db-read-connection.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-readonly.js";
import { repairStateSchema, repairStateSchemaAsync } from "./openclaw-state-db-repair.js";
import {
  assertOpenClawStateSchemaRepairAllowed,
  isExistingOpenClawStateSchema,
  recordExistingOpenClawStateSchemaDatabase,
} from "./openclaw-state-db-schema-policy.js";
import { ensureOpenClawStateRuntimeSchema as ensureSchema } from "./openclaw-state-db-schema-runtime.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import {
  initializeNativeOpenClawStateConnection,
  withOpenClawStateStartupCheckpointConnection,
} from "./openclaw-state-db-startup-checkpoint.js";
import { runManagedStateTransaction } from "./openclaw-state-db-transaction.js";
import { resolveDatabasePath } from "./openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowedAtPath } from "./openclaw-state-ownership-preflight.js";
import {
  assertOpenClawStateWriteAllowed,
  isOpenClawStateWriteContentionError,
} from "./openclaw-state-ownership.js";
import { withPostgresSchemaAdmissionRetry } from "./openclaw-state-postgres-admission.js";
import {
  readStateSchemaPublicationBlocker,
  type StateSchemaPublicationBlocker,
} from "./openclaw-state-schema-publication.js";

export { registerOpenClawStateDatabaseLifecycleListener } from "./openclaw-state-db-cache.js";

export { OPENCLAW_DATABASE_SCHEMA_DOCS_URL, OPENCLAW_SQLITE_BUSY_TIMEOUT_MS };
export type {
  OpenClawStateDatabase,
  OpenClawStateDatabaseOptions,
  OpenClawStateDatabaseSchemaMigration,
} from "./openclaw-state-db-contract.js";
export { assertOpenClawStateDatabaseForMaintenance } from "./openclaw-state-db-maintenance.js";
export { ensureOpenClawStatePermissions } from "./openclaw-state-db-permissions.js";
export { detectOpenClawStateDatabaseSchemaMigrations } from "./openclaw-state-db-schema-discovery.js";

const deferredStateDatabases = new WeakSet<EngineConnection>();

type StateSchemaRepairResult = { changes: string[]; warnings: string[]; failure?: unknown };

export function repairOpenClawStateDatabaseSchema(
  options: OpenClawStateDatabaseOptions & {
    versionMigrationOnly?: boolean;
    integrityCheck?: "quick" | "full";
  } = {},
): StateSchemaRepairResult {
  if (isStatePostgres()) {
    openOpenClawStateDatabase(options);
    return { changes: [], warnings: [] };
  }
  return repairDoctorStateSchema(options, options.versionMigrationOnly ? "version" : "doctor");
}

export async function repairOpenClawStateDatabaseIndexesForDoctor(
  options: OpenClawStateDatabaseOptions & { integrityCheck?: "quick" | "full" } = {},
): Promise<StateSchemaRepairResult> {
  if (isStatePostgres()) {
    await openOpenClawStateDatabaseForDoctor(options);
    return { changes: [], warnings: [] };
  }
  return repairDoctorStateSchemaAsync(options, "indexes");
}

export async function repairOpenClawStateDatabaseReadabilityForDoctor(
  options: OpenClawStateDatabaseOptions & { integrityCheck?: "quick" | "full" } = {},
): Promise<StateSchemaRepairResult> {
  if (isStatePostgres()) {
    await openOpenClawStateDatabaseForDoctor(options);
    return { changes: [], warnings: [] };
  }
  return repairDoctorStateSchemaAsync(options, "readability");
}

export async function prepareOpenClawStateDatabaseSchema(
  options: OpenClawStateDatabaseOptions & {
    integrityCheck?: "quick" | "full";
    legacyCronDefaultStoreKey?: string;
  } = {},
  mode: "automatic" | "doctor-preparation" | "doctor" = "automatic",
): Promise<StateSchemaRepairResult> {
  if (isStatePostgres()) {
    await openOpenClawStateDatabaseForDoctor(options);
    return { changes: [], warnings: [] };
  }
  const env = options.env ?? process.env;
  const pathname = resolveDatabasePath(options);
  assertOpenClawStateSchemaRepairAllowed(pathname);
  if (!existsSync(pathname)) {
    return { changes: [], warnings: [] };
  }

  const scope = mode === "automatic" ? "automatic" : "doctor";
  await assertOpenClawStateWriteAllowedAtPath({
    databasePath: pathname,
    env,
    recoverOrphanedSidecars: false,
    ...(scope === "doctor"
      ? { openStateSchemaReadAdmission: openDoctorStateSchemaReadAdmission }
      : {}),
  });
  let repairStarted = false;
  try {
    let needsRepair =
      mode === "doctor" &&
      (
        await (
          await import("./openclaw-state-db-doctor-repair-plan.js")
        ).planOpenClawStateDatabaseDoctorRepair({ env, integrityCheck: options.integrityCheck })
      ).decision !== "none";
    if (mode === "doctor" && !needsRepair) {
      return { changes: [], warnings: [] };
    }
    if (mode === "doctor-preparation") {
      try {
        stateDbCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(pathname, env);
      } catch {
        needsRepair = true;
      }
    }
    if (
      !needsRepair &&
      !(await needsOpenClawStateDatabaseSchemaRepair(pathname, scope, options.integrityCheck))
    ) {
      return { changes: [], warnings: [] };
    }
    repairStarted = true;
    await closeOpenClawStateDatabaseByPathAsync(pathname);
    const repairArgs: Parameters<typeof repairStateSchema> = [
      pathname,
      env,
      scope,
      options.integrityCheck,
      options.legacyCronDefaultStoreKey,
    ];
    return scope === "automatic"
      ? withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () =>
          repairStateSchema(...repairArgs),
        )
      : await withStateDatabaseSchemaMaintenanceAsync({ databasePath: pathname }, () =>
          repairStateSchemaAsync(...repairArgs),
        );
  } finally {
    if (repairStarted) {
      await closeOpenClawStateDatabaseByPathAsync(pathname);
    }
  }
}

export function withOpenClawStateStartupMigrationCheckpointDatabase<T>(
  callback: (db: EngineConnection) => T,
  options: OpenClawStateDatabaseOptions & {
    atomic?: boolean;
    retireOnClose?: boolean;
    singleStatement?: true;
  } = {},
): T {
  assertOpenClawStateSchemaRepairAllowed(resolveDatabasePath(options));
  if (isStatePostgres()) {
    return withEngineStoreAdmission(() => {
      const database = openOpenClawStateDatabase(options);
      try {
        return runOpenClawStateWriteTransaction(({ db }) => callback(db), { ...options, database });
      } finally {
        if (options.retireOnClose) {
          stateDbCache.retireOpenClawStateDatabaseByPath(database.path);
        }
      }
    });
  }
  const database = getOpenClawStateDatabaseIfOpen(options);
  if (database && isPostgresSqlConnection(database.db)) {
    requireNativeDatabaseFile("postgres", "repair");
  }
  if (
    database &&
    getAdmittedSqliteSchemaFacts(database.db)?.userVersion === OPENCLAW_STATE_SCHEMA_VERSION
  ) {
    const result = runOpenClawStateWriteTransaction(
      ({ db }) => {
        if (isPostgresSqlConnection(db)) {
          requireNativeDatabaseFile("postgres", "repair");
        }
        return callback(db);
      },
      { env: options.env, path: database.path },
      {
        operationLabel: "state.startup-checkpoint.write",
        singleStatement: options.singleStatement,
      },
    );
    if (options.retireOnClose) {
      stateDbCache.retireOpenClawStateDatabaseByPath(database.path);
    }
    return result;
  }
  return withOpenClawStateStartupCheckpointConnection(callback, options, ensureSchema);
}

export function initializeNativeOpenClawStateDatabase(
  options: OpenClawStateDatabaseOptions = {},
): void {
  if (isStatePostgres()) {
    requireNativeDatabaseFile("postgres", "repair");
  }
  initializeNativeOpenClawStateConnection(options, (db, pathname, env, initialization) =>
    ensureSchema(
      db,
      pathname,
      env,
      initialization,
      resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
      true,
    ),
  );
}

export { openExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-read-connection.js";

type StateDatabaseOpenStep = {
  run(): OpenClawStateDatabase;
  runAsync(): Promise<OpenClawStateDatabase>;
};

function openOpenClawStateDatabaseWithBusyTimeout(
  ...args: Parameters<typeof openStateDatabaseSteps>
): OpenClawStateDatabase {
  return runStateOpenSteps(openStateDatabaseSteps(...args));
}

type DoctorStateDatabaseOpenOptions = OpenClawStateDatabaseOptions & {
  clientCredentialMigrationFromVersion?: number;
};

export async function openOpenClawStateDatabaseForDoctor(
  options: DoctorStateDatabaseOpenOptions = {},
): Promise<OpenClawStateDatabase> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  await prepareArtifactPreservingSqliteRead(
    options.database?.path ?? resolveDatabasePath(options),
    signal,
  );
  return runStateOpenStepsAsync(openStateDatabaseSteps(options));
}

function* openStateDatabaseSteps(
  options: DoctorStateDatabaseOpenOptions = {},
  busyTimeoutMs = resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
  lockFailureReporting: SqliteLockFailureReporting = "report",
  remainingColdAdmissionTimeout?: () => number,
): Generator<StateDatabaseOpenStep, OpenClawStateDatabase, OpenClawStateDatabase> {
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  const env = options.env ?? process.env;
  const pathname = options.database?.path ?? resolveDatabasePath(options);
  if (isArtifactPreservingStateRead("agent", pathname)) {
    assertStateFileSnapshotAllowed();
    stateDbCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(pathname, env);
    const db = openSqliteReadOnlyDatabase(pathname, { timeout: busyTimeoutMs });
    assertSupportedStateSchemaVersion(db, pathname);
    return readOnlyStateDatabase({ db, path: pathname }, () => {
      db.close();
      return true;
    });
  }
  const existingSchema = !options.database && isExistingOpenClawStateSchema(pathname);
  const cached = options.database ?? stateDbCache.getCachedOpenClawStateDatabase(pathname);
  if (cached && (options.database || cached.db.isOpen)) {
    if (!options.database) {
      stateDbCache.assertOpenClawStateDatabaseOpenAllowed(pathname);
    }
    assertStateDatabaseSchemaAdmission(cached);
    assertOpenClawStateWriteAllowed({
      database: cached.db,
      databasePath: pathname,
      env,
      schemaReady: stateDbCache.isOpenClawStateDatabaseSchemaReady(cached),
    });
    observeOpenClawDatabaseMaintenanceResource(cached.db);
    if (options.database) {
      stateDbCache.touchStateDatabase(cached);
    } else if (!existingSchema && deferredStateDatabases.has(cached.db)) {
      reconcileOpenClawStateSchemaPublication(options);
      if (
        getStateSchemaVersionAdmission(cached.db)?.userVersion === OPENCLAW_STATE_SCHEMA_VERSION
      ) {
        deferredStateDatabases.delete(cached.db);
      }
    }
    return cached;
  }
  let unpublished: OpenClawStateDatabase | undefined;
  try {
    const open = <T>(
      remaining: () => number,
      acquire: (params: Parameters<typeof openUnpublishedStateDatabase>[0]) => T,
    ) => {
      getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
      stateDbCache.assertOpenClawStateDatabaseOpenAllowed(pathname);
      stateDbCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(pathname, env);
      if (cached) {
        stateDbCache.closeStaleCachedOpenClawStateDatabase(cached);
      }
      return acquire({
        pathname,
        env,
        busyTimeoutMs: remaining(),
        lockFailureReporting,
        existingSchema,
        initializationAgentPaths: options.initializationAgentPaths,
        clientCredentialMigrationFromVersion: options.clientCredentialMigrationFromVersion,
        ensureSchema: (database, initialization, credentialCustody) =>
          ensureSchema(
            database,
            pathname,
            env,
            initialization,
            remaining(),
            false,
            undefined,
            credentialCustody,
          ),
        recordOpenFailure: recordOpenClawStateDatabaseOpenFailure,
      });
    };
    const acquire = <T>(read: (params: Parameters<typeof openUnpublishedStateDatabase>[0]) => T) =>
      remainingColdAdmissionTimeout
        ? open(remainingColdAdmissionTimeout, read)
        : withStateDatabaseColdAdmission({ databasePath: pathname, busyTimeoutMs }, (remaining) =>
            open(remaining, read),
          );
    unpublished = yield {
      run() {
        return acquire(openUnpublishedStateDatabase);
      },
      runAsync() {
        return acquire(openUnpublishedStateDatabaseAsync);
      },
    };
    resolveSqliteInspectionSignal(getAsyncWorkSignal())?.throwIfAborted();
    getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
    if (!isPostgresSqlConnection(unpublished.db)) {
      setSqliteBusyTimeout(unpublished.db, busyTimeoutMs);
    }
  } catch (error) {
    if (lockFailureReporting === "report" || !isOpenClawStateWriteContentionError(error)) {
      stateDbCache.recordOpenClawStateDatabaseLifecycleOpenError(pathname, error);
    }
    if (unpublished) {
      const errors = stateDbCache.closeUnpublishedOpenClawStateDatabaseHandle(unpublished);
      if (errors.length > 0) {
        throw createSqliteLifecycleAggregateError(
          [error, ...errors],
          `Fresh OpenClaw state database open failed releasing access and closing its unpublished handle for ${pathname}.`,
          error,
        );
      }
    }
    throw error;
  }
  if (existingSchema) {
    recordExistingOpenClawStateSchemaDatabase(unpublished.db, pathname);
  }
  const database = stateDbCache.publishOpenClawStateDatabase(unpublished, env);
  try {
    if (
      !existingSchema &&
      readPublishedStateSchemaVersion(database.db) < OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      deferredStateDatabases.add(database.db);
      reconcileOpenClawStateSchemaPublication(options);
    }
    return database;
  } catch (error) {
    if (database.db.isOpen && !isPostgresSqlConnection(database.db)) {
      setSqliteBusyTimeout(
        database.db,
        resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
      );
    }
    throw error;
  }
}

export function openOpenClawStateDatabase(
  options: OpenClawStateDatabaseOptions = {},
): OpenClawStateDatabase {
  return openOpenClawStateDatabaseWithBusyTimeout(options);
}

export function reconcileOpenClawStateSchemaPublication(
  options: OpenClawStateDatabaseOptions = {},
): StateSchemaPublicationBlocker | undefined {
  if (isExistingOpenClawStateSchema(options.database?.path ?? resolveDatabasePath(options))) {
    return undefined;
  }
  const pending = withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
    if (
      readPublishedStateSchemaVersion(db) >= OPENCLAW_STATE_SCHEMA_VERSION ||
      readStateSchemaContentVersion(db) < OPENCLAW_STATE_SCHEMA_VERSION
    ) {
      return undefined;
    }
    if (isPostgresSqlConnection(db)) {
      requireNativeDatabaseFile("postgres", "repair");
    }
    return { blocker: readStateSchemaPublicationBlocker(db) };
  }, options);
  if (!pending || pending.blocker) {
    return pending?.blocker;
  }
  const pathname = resolveDatabasePath(options);
  try {
    return withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () =>
      runOpenClawStateWriteTransaction(
        ({ db }) => {
          if (isPostgresSqlConnection(db)) {
            requireNativeDatabaseFile("postgres", "repair");
          }
          const blocker = readStateSchemaPublicationBlocker(db);
          if (blocker) {
            return blocker;
          }
          assertOpenClawStateDatabaseForMaintenance(db, { pathname });
          markCurrentStateSchemaVersion(db);
          return undefined;
        },
        options,
        { operationLabel: "state.schema.publish" },
      ),
    );
  } catch (error) {
    if (error instanceof StateSchemaMutationConflictError) {
      return undefined;
    }
    throw error;
  }
}

export function runWithOpenClawStateBusyTimeout<T>(
  operation: (database: OpenClawStateDatabase) => T,
  options: OpenClawStateDatabaseOptions,
  busyTimeoutMs: number,
): T {
  if (
    isArtifactPreservingStateRead("agent", options.database?.path ?? resolveDatabasePath(options))
  ) {
    return operation(openOpenClawStateDatabaseWithBusyTimeout(options, busyTimeoutMs));
  }
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  const normalizedTimeoutMs = normalizeSqliteNonNegativeInteger(busyTimeoutMs, "busyTimeoutMs");
  const existing = options.database ?? getOpenClawStateDatabaseIfOpen(options);
  if (existing) {
    assertStateDatabaseSchemaAdmission(existing);
    const execute = () => {
      observeOpenClawDatabaseMaintenanceResource(existing.db);
      stateDbCache.touchStateDatabase(existing);
      return operation(existing);
    };
    if (isPostgresSqlConnection(existing.db)) {
      return execute();
    }
    return runWithSqliteBusyTimeout(existing.db, normalizedTimeoutMs, execute, {
      lockFailureReporting: "suppress",
    });
  }
  const opened = openOpenClawStateDatabaseWithBusyTimeout(options, normalizedTimeoutMs, "suppress");
  try {
    if (isPostgresSqlConnection(opened.db)) {
      return operation(opened);
    }
    return runWithSqliteBusyTimeout(opened.db, normalizedTimeoutMs, () => operation(opened), {
      lockFailureReporting: "suppress",
    });
  } finally {
    if (opened.db.isOpen && !isPostgresSqlConnection(opened.db)) {
      setSqliteBusyTimeout(
        opened.db,
        resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
      );
    }
  }
}

export function runOpenClawStateWriteTransaction<T>(
  operation: (database: OpenClawStateDatabase) => T,
  options: OpenClawStateDatabaseOptions = {},
  transactionOptions: StateWriteTransactionOptions = {},
): T {
  if (
    isArtifactPreservingStateRead("agent", options.database?.path ?? resolveDatabasePath(options))
  ) {
    throw new Error("Programming error: shared-state write during artifact-preserving inspection.");
  }
  getOpenClawDatabaseMaintenanceScope()?.assertAdmission();
  const existing = options.database ?? getOpenClawStateDatabaseIfOpen(options);
  if (existing) {
    isExistingOpenClawStateSchema(existing.path, existing.db);
    if (options.database) {
      assertStateDatabaseAccessAllowed(existing.path);
    }
  }
  let database = existing;
  let callbackEntered = false;
  let committed: { database: OpenClawStateDatabase; value: T };
  const execute = (remaining?: () => number) => {
    const acquired =
      database ??
      openOpenClawStateDatabaseWithBusyTimeout(
        options,
        resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
        "report",
        remaining,
      );
    database = acquired;
    const write = () =>
      runManagedStateTransaction(
        acquired.db,
        () => {
          if (isPostgresSqlConnection(acquired.db)) {
            admitStateSchemaFacts(acquired.db, acquired.path);
          }
          assertStateDatabaseSchemaAdmission(acquired);
          if (!options.database) {
            getOpenClawStateDatabaseIfOpen(options);
          }
          assertOpenClawStateWriteAllowed({
            database: acquired.db,
            databasePath: acquired.path,
            env: options.env ?? process.env,
            schemaReady: stateDbCache.isOpenClawStateDatabaseSchemaReady(acquired),
          });
          observeOpenClawDatabaseMaintenanceResource(acquired.db);
          if (options.database) {
            stateDbCache.touchStateDatabase(acquired);
          }
          callbackEntered = true;
          return operation(acquired);
        },
        {
          databaseLabel: acquired.path,
          ...transactionOptions,
          ...(remaining ? { busyTimeoutMs: remaining() } : {}),
          operationLabel:
            transactionOptions.operationLabel ??
            captureSqliteReaderOwner()?.operation ??
            "state.write",
        },
      );
    const value = isPostgresSqlConnection(acquired.db)
      ? withPostgresSchemaAdmissionRetry(acquired.db, write, () => !callbackEntered)
      : write();
    return { database: acquired, value };
  };
  try {
    committed = existing
      ? execute()
      : withStateDatabaseColdAdmission(
          {
            databasePath: resolveDatabasePath(options),
            busyTimeoutMs:
              transactionOptions.busyTimeoutMs ??
              resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
            canRetry() {
              if (
                callbackEntered ||
                (database && (!database.db.isOpen || database.db.isTransaction))
              ) {
                return false;
              }
              if (database) {
                assertTransactionUsable(database.db);
                if (!isPostgresSqlConnection(database.db)) {
                  invalidateSqliteSchemaFacts(database.db);
                }
                stateDbCache.closeOpenClawStateDatabaseByPath(database.path);
                database = undefined;
              }
              return true;
            },
          },
          execute,
        );
  } catch (error) {
    if (database) {
      stateDbCache.evictOpenClawStateDatabaseAfterCorruption(database, error);
    }
    throw error;
  }
  try {
    if (!isExistingOpenClawStateSchema(committed.database.path, committed.database.db)) {
      ensureOpenClawStatePermissions(committed.database.path, options.env ?? process.env);
    }
  } catch {}
  return committed.value;
}

function getOpenClawStateDatabaseIfOpen(
  options: OpenClawStateDatabaseOptions = {},
): OpenClawStateDatabase | undefined {
  const pathname = resolveDatabasePath(options);
  isExistingOpenClawStateSchema(pathname);
  const cached = stateDbCache.getCachedOpenClawStateDatabase(pathname);
  if (cached?.db.isOpen) {
    isExistingOpenClawStateSchema(cached.path, cached.db);
  }
  return cached?.db.isOpen ? cached : undefined;
}

export {
  clearOpenClawStateDatabaseOpenFailure,
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabase,
  closeOpenClawStateDatabaseAsync,
  isOpenClawStateDatabaseOpen,
  closeOpenClawStateDatabaseForTest,
} from "./openclaw-state-db-cache.js";
