import { statSync, type BigIntStats } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import {
  bindFreshClientCredentialStore,
  prepareClientCredentialMigration,
  prepareClientCredentialMigrationCustody,
} from "../infra/client-credential-migration.js";
import { isNativeClientCredentialBootstrap } from "../infra/client-credential-native-bootstrap.js";
import type { ClientCredentialCustody } from "../infra/client-credential-store.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { openEngineStore } from "../infra/database-engine/open.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../infra/gateway-state-owner-record.js";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import { enableNodeSqliteKyselyStatementCache } from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import {
  runWithSqliteBusyTimeout,
  setSqliteBusyTimeout,
  type SqliteLockFailureReporting,
} from "../infra/sqlite-busy-timeout.js";
import { quarantineOrphanedSqliteSidecars } from "../infra/sqlite-files.js";
import { isTerminalSqliteIntegrityError } from "../infra/sqlite-integrity.js";
import { createSqliteLifecycleAggregateError } from "../infra/sqlite-lifecycle-errors.js";
import { requireNodeSqlite } from "../infra/sqlite-native-runtime.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { installSqliteRowWatch } from "../infra/sqlite-row-watch.js";
import { getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { isSqliteSchemaVersionError } from "../infra/sqlite-user-version.js";
import { prepareSqliteDatabaseDirectory } from "../infra/sqlite-wal-filesystem.js";
import { createSqliteWalReclamationResult } from "../infra/sqlite-wal-reclamation.js";
import {
  configureSqliteConnectionPragmas,
  configureSqlitePreSchemaPragmas,
  type SqliteWalMaintenance,
} from "../infra/sqlite-wal.js";
import { readDatabaseIdentityBirthtime } from "../infra/sqlite-worker-identity.js";
import {
  captureSqliteWorkerWalMaintenanceSuspension,
  getSqliteWorkerExistingDatabaseIdentity,
} from "../infra/sqlite-worker-state-context.js";
import {
  withStateDatabaseSchemaMaintenance,
  withStateDatabaseSchemaMaintenanceAsync,
} from "../infra/state-database-maintenance.js";
import {
  runUpdateSqliteMigration,
  runUpdateSqliteMigrationAsync,
} from "../infra/update-doctor-migration-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { STATE_SQLITE_LAYOUT_VERSION } from "./openclaw-schema-versions.js";
import { getStateRuntimeSchemaAdmission } from "./openclaw-state-db-admission.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
  type OpenClawStateDatabase,
} from "./openclaw-state-db-contract.js";
import {
  CRON_DEFAULT_STORE_IDENTITY_SCHEMA_VERSION,
  migrateCronDefaultStoreIdentity,
  resolveCronIdentityMigrationDefaultStoreKey,
} from "./openclaw-state-db-cron-identity-migration.js";
import { stateEngineInput } from "./openclaw-state-db-engine-input.js";
import {
  admitStatePostgres,
  inspectStateSqlite,
  stateEngineSchema,
} from "./openclaw-state-db-engine.js";
import { openTrackedStateDatabase } from "./openclaw-state-db-handle.js";
import {
  prepareStateDatabaseInitialization,
  type StateDatabaseInitialization,
} from "./openclaw-state-db-initialization.js";
import { assertStateDatabaseIntegrityOnce } from "./openclaw-state-db-integrity-admission.js";
import { ensureOpenClawStatePermissions } from "./openclaw-state-db-permissions.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import { assertOpenClawStateWriteAllowed } from "./openclaw-state-ownership.js";
import { advanceStateSchemaContentVersion } from "./openclaw-state-schema-publication.js";

const stateDbLog = createSubsystemLogger("state/db");

function assertStateDatabaseIntegrityBeforeMutation(
  database: DatabaseSync,
  pathname: string,
): void {
  if (getStateRuntimeSchemaAdmission(database)) {
    return;
  }
  const contentVersion = readStateSchemaContentVersion(database);
  if (contentVersion >= STATE_SQLITE_LAYOUT_VERSION) {
    return;
  }
  const migrationPending =
    (contentVersion === 0 && inspectStateSqlite(database).hasExistingData) ||
    (contentVersion > 0 && contentVersion < STATE_SQLITE_LAYOUT_VERSION);
  if (migrationPending) {
    stateDbLog.info("state database schema migration pending; verifying integrity first", {
      fromVersion: contentVersion,
      path: pathname,
      toVersion: OPENCLAW_STATE_SCHEMA_VERSION,
    });
  }
  // Older content is verified before the migration owner can mutate it.
  assertStateDatabaseIntegrityOnce(database, pathname);
}

type UnpublishedStateDatabaseOptions = {
  pathname: string;
  env: NodeJS.ProcessEnv;
  busyTimeoutMs: number;
  lockFailureReporting: SqliteLockFailureReporting;
  ensureSchema: (
    database: DatabaseSync,
    initialization: StateDatabaseInitialization,
    credentialCustody?: ClientCredentialCustody | null,
  ) => void;
  recordOpenFailure: (pathname: string, error: Error) => void;
  existingSchema?: boolean;
  initializationAgentPaths?: readonly string[];
  clientCredentialMigrationFromVersion?: number;
};

export function openUnpublishedStateDatabase(
  params: UnpublishedStateDatabaseOptions,
): OpenClawStateDatabase {
  return runStateOpenSteps(openUnpublishedStateDatabaseSteps(params));
}

type StateOpenStep = { run(): void; runAsync(): Promise<void> };
type StateOpenSteps = Generator<StateOpenStep, OpenClawStateDatabase, void>;

export function runStateOpenSteps<Input>(
  operation: Generator<{ run(): Input }, OpenClawStateDatabase, Input>,
): OpenClawStateDatabase {
  let step = operation.next();
  while (!step.done) {
    try {
      step = operation.next(step.value.run());
    } catch (error) {
      step = operation.throw(error);
    }
  }
  return step.value;
}

/** Doctor retains this unpublished handle while generation observations run in children. */
export async function openUnpublishedStateDatabaseAsync(
  params: UnpublishedStateDatabaseOptions,
): Promise<OpenClawStateDatabase> {
  return runStateOpenStepsAsync(openUnpublishedStateDatabaseSteps(params));
}

export async function runStateOpenStepsAsync<Input>(
  operation: Generator<{ runAsync(): Promise<Input> }, OpenClawStateDatabase, Input>,
): Promise<OpenClawStateDatabase> {
  resolveSqliteInspectionSignal(getAsyncWorkSignal())?.throwIfAborted();
  let step = withEngineStoreAdmission(() => operation.next());
  while (!step.done) {
    try {
      const value = await step.value.runAsync();
      step = withEngineStoreAdmission(() => operation.next(value));
    } catch (error) {
      step = withEngineStoreAdmission(() => operation.throw(error));
    }
  }
  return step.value;
}

function* openUnpublishedStateDatabaseSteps(
  params: UnpublishedStateDatabaseOptions,
  schemaOwned = false,
): StateOpenSteps {
  const existingIdentity = getSqliteWorkerExistingDatabaseIdentity(params.pathname);
  const original =
    params.existingSchema || existingIdentity
      ? statSync(params.pathname, { bigint: true })
      : statSync(params.pathname, { bigint: true, throwIfNoEntry: false });
  if (
    existingIdentity &&
    (!original || `file:${original.dev}:${original.ino}` !== existingIdentity)
  ) {
    throw new Error("SQLite database file identity changed before existing-only open");
  }
  if (!original && !schemaOwned) {
    let opened: OpenClawStateDatabase | undefined;
    const options = { databasePath: params.pathname, busyTimeoutMs: params.busyTimeoutMs };
    try {
      yield {
        run() {
          withStateDatabaseSchemaMaintenance(options, () => {
            opened = runStateOpenSteps(openUnpublishedStateDatabaseSteps(params, true));
          });
        },
        async runAsync() {
          await withStateDatabaseSchemaMaintenanceAsync(options, async () => {
            opened = await runStateOpenStepsAsync(openUnpublishedStateDatabaseSteps(params, true));
          });
        },
      };
      if (!opened) {
        throw new Error("Shared-state acquisition did not return its native handle.");
      }
      return opened;
    } catch (error) {
      const errors = opened
        ? openClawStateDatabaseCache.closeUnpublishedOpenClawStateDatabaseHandle(opened)
        : [];
      if (errors.length > 0) {
        throw createSqliteLifecycleAggregateError(
          [error, ...errors],
          `Fresh shared-state acquisition and cleanup failed for ${params.pathname}.`,
          error,
        );
      }
      throw error;
    }
  }
  if (original && !original.isFile()) {
    throw new Error(`Existing shared-state database must be a regular file: ${params.pathname}`);
  }
  const initialization = prepareStateDatabaseInitialization(
    params.pathname,
    params.env,
    params.initializationAgentPaths,
  );
  if (!original) {
    quarantineOrphanedSqliteSidecars(params.pathname);
    ensureOpenClawStatePermissions(params.pathname, params.env, { createDirectory: true });
    prepareSqliteDatabaseDirectory(params.pathname);
  }
  return yield* openNativeStateDatabase(params, initialization, original);
}

function* openNativeStateDatabase(
  params: UnpublishedStateDatabaseOptions,
  initialization: StateDatabaseInitialization,
  original: BigIntStats | undefined,
): StateOpenSteps {
  const { busyTimeoutMs, lockFailureReporting } = params;
  const assertSameFile = () => {
    if (original) {
      const current = statSync(params.pathname, { bigint: true });
      if (
        !current.isFile() ||
        current.dev !== original.dev ||
        current.ino !== original.ino ||
        readDatabaseIdentityBirthtime(current) !== readDatabaseIdentityBirthtime(original)
      ) {
        throw new Error(`Existing shared-state database generation changed: ${params.pathname}`);
      }
    }
  };
  // Observing an existing generation never authorizes recreating it after a reset.
  const db = openTrackedStateDatabase(params.pathname, {
    existingOnly: original !== undefined,
    expectedIdentity: original ? `file:${original.dev}:${original.ino}` : undefined,
  });
  let walMaintenance: SqliteWalMaintenance | undefined;
  let selected: EngineConnection = db;
  let sqlite: OpenClawStateDatabase | undefined;
  try {
    assertSameFile();
    enableNodeSqliteKyselyStatementCache(db);
    setSqliteBusyTimeout(db, busyTimeoutMs);
    const engine = stateEngineInput();
    let credentialCustody: ClientCredentialCustody | null | undefined;
    const initializeSqliteSchema = () => {
      params.ensureSchema(db, initialization, credentialCustody);
      ensureOpenClawStatePermissions(params.pathname, params.env);
      assertSameFile();
    };
    const openSelected = (prepareJournalOnly = false) => {
      if (sqlite) {
        runWithSqliteBusyTimeout(db, busyTimeoutMs, initializeSqliteSchema, {
          lockFailureReporting,
        });
        return db;
      }
      admitStateSchemaFacts(db, params.pathname);
      if (engine && isNativeClientCredentialBootstrap(db)) {
        throw new Error(
          "Native credential bootstrap cannot become a PostgreSQL anchor. Start the Gateway once on SQLite and run openclaw doctor --fix, then use openclaw database port before selecting PostgreSQL.",
        );
      }
      return openEngineStore({
        anchor: db,
        schema: stateEngineSchema,
        input: engine,
        existingOnly: params.existingSchema,
        inspectSqlite: () => inspectStateSqlite(db),
        prepareAnchor: () => {},
        onFreshAnchor: (anchor) =>
          bindFreshClientCredentialStore(anchor, {
            path: params.pathname,
            env: params.env,
            custody: credentialCustody,
          }),
        admitPostgres: (database, fresh) => {
          admitStatePostgres(database, fresh);
          if (fresh) {
            migrateCronDefaultStoreIdentity(database, {
              previousVersion: 0,
              legacyDefaultStoreKey: resolveCronIdentityMigrationDefaultStoreKey(params.env),
              fresh: true,
            });
            bindFreshClientCredentialStore(database, {
              path: params.pathname,
              env: params.env,
              custody: credentialCustody,
            });
          }
        },
        beforeMigrate: (database, fromVersion, sourceTables) => {
          prepareClientCredentialMigration(database, {
            path: params.pathname,
            env: params.env,
            fromVersion,
            custody: credentialCustody,
          });
          if (fromVersion === CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION - 1) {
            advanceStateSchemaContentVersion(database, {
              fromVersion,
              toVersion: CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
            });
          }
          if (fromVersion === CRON_DEFAULT_STORE_IDENTITY_SCHEMA_VERSION - 1) {
            migrateCronDefaultStoreIdentity(database, {
              previousVersion: fromVersion,
              legacyDefaultStoreKey: resolveCronIdentityMigrationDefaultStoreKey(params.env),
              sourceTables,
            });
          }
        },
        closeOnFailure: (connection, error) => {
          selected = connection;
          throw error;
        },
        openSqlite: () => {
          assertOpenClawStateWriteAllowed({
            database: db,
            databasePath: params.pathname,
            env: params.env,
          });
          if (params.existingSchema) {
            assertSameFile();
            params.ensureSchema(db, initialization, credentialCustody);
            assertSameFile();
            sqlite = {
              db,
              path: params.pathname,
              walMaintenance: {
                checkpoint: () => false,
                stop: async () => {},
                close: () => true,
                reclaimFreePages: createSqliteWalReclamationResult,
              },
            };
            return;
          }
          ensureOpenClawStatePermissions(params.pathname, params.env);
          const maintenance = runWithSqliteBusyTimeout(
            db,
            busyTimeoutMs,
            () => {
              assertSupportedStateSchemaVersion(db, params.pathname);
              assertStateDatabaseIntegrityBeforeMutation(db, params.pathname);
              configureSqlitePreSchemaPragmas(db, { busyTimeoutMs });
              walMaintenance = configureSqliteConnectionPragmas(db, {
                busyTimeoutMs,
                databaseLabel: "openclaw-state",
                databasePath: params.pathname,
                onCheckpointError: (error) =>
                  stateDbLog.warn("Shared-state WAL maintenance failed", {
                    error: formatErrorMessage(error),
                    path: params.pathname,
                    checkpoint: walMaintenance?.health,
                  }),
                runMaintenance: (operation) => {
                  try {
                    assertStateDatabaseAccessAllowed(params.pathname);
                  } catch (error) {
                    if (
                      !(error instanceof StateDatabaseAdmissionPendingError) &&
                      !(error instanceof StateDatabaseOfflineMaintenanceError)
                    ) {
                      throw error;
                    }
                    // Another process's offline maintenance refuses this pass; the next tick retries.
                    stateDbLog.debug(
                      "Shared-state WAL maintenance deferred during offline maintenance",
                      {
                        path: params.pathname,
                      },
                    );
                    return false;
                  }
                  return operation();
                },
                isScheduledMaintenanceSuspended: captureSqliteWorkerWalMaintenanceSuspension(),
                foreignKeys: true,
                synchronous: "NORMAL",
              });
              if (!prepareJournalOnly) {
                initializeSqliteSchema();
              }
              return walMaintenance;
            },
            { lockFailureReporting },
          );
          sqlite = { db, path: params.pathname, walMaintenance: maintenance };
        },
      });
    };
    // A writer that first enters WAL under EXCLUSIVE uses a private WAL index
    // and cannot release that lock while it stays open for the lease worker.
    const beforeExclusive = params.existingSchema
      ? undefined
      : () => {
          assertSameFile();
          openSelected(true);
        };
    yield {
      run() {
        selected = engine
          ? openSelected()
          : runUpdateSqliteMigration(db, params.pathname, openSelected, {
              beforeExclusive,
              created: original === undefined,
            });
      },
      async runAsync() {
        let fromVersion = params.clientCredentialMigrationFromVersion;
        if (fromVersion === undefined) {
          if (engine && inspectStateSqlite(db).hasEngineAnchor) {
            const read = await executeExistingOpenClawStateRead(
              { path: params.pathname, env: params.env },
              {
                type: "stateBootstrap.inspect",
                input: {
                  pathname: params.pathname,
                  supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
                  purpose: "maintenance",
                  scope: "state",
                },
              },
              { signal: resolveSqliteInspectionSignal(getAsyncWorkSignal()), current: true },
            );
            if (
              !read ||
              read.inspection.schemas.indeterminate.length > 0 ||
              read.inspection.schemas.incompatible.length > 0
            ) {
              throw new Error(
                "Cannot prepare PostgreSQL credentials without its supported state schema. Restore the matching state schema and anchor before retrying Doctor.",
              );
            }
            fromVersion =
              read.inspection.schemas.pendingMigrations?.[0]?.foundVersion ??
              OPENCLAW_STATE_SCHEMA_VERSION;
          } else {
            fromVersion = engine || !original ? 0 : readStateSchemaContentVersion(db);
          }
        }
        const custody = await prepareClientCredentialMigrationCustody({
          path: params.pathname,
          env: params.env,
          fromVersion,
        });
        credentialCustody = custody ?? null;
        try {
          if (engine) {
            const open = () => {
              // Retain a successful connection before its postimage observation can fail.
              selected = withEngineStoreAdmission(openSelected);
              return selected;
            };
            selected = custody
              ? await runUpdateSqliteMigrationAsync(custody.database, custody.path, open, {
                  created: custody.created,
                  retainExclusive: true,
                })
              : open();
          } else {
            selected = await runUpdateSqliteMigrationAsync(
              db,
              params.pathname,
              () => {
                assertSameFile();
                return openSelected();
              },
              {
                beforeExclusive,
                created: original === undefined,
                companions: custody
                  ? [{ database: custody.database, path: custody.path, created: custody.created }]
                  : [],
              },
            );
          }
        } finally {
          credentialCustody = undefined;
          custody?.close();
        }
      },
    };
    if (sqlite) {
      installSqliteRowWatch(db, requireNodeSqlite(), getAdmittedSqliteSchemaFacts);
      return sqlite;
    }
    assertOpenClawStateWriteAllowed({
      database: selected,
      databasePath: params.pathname,
      env: params.env,
    });
    return {
      db: selected,
      path: params.pathname,
      walMaintenance: {
        checkpoint: () => false,
        stop: async () => {},
        close: () => true,
        reclaimFreePages: createSqliteWalReclamationResult,
      },
    };
  } catch (error) {
    // Acquisition owns the native handle until every setup and hardening step returns.
    const errors = openClawStateDatabaseCache.closeUnpublishedOpenClawStateDatabaseHandle({
      db: selected,
      path: params.pathname,
      walMaintenance,
    });
    if (
      error instanceof Error &&
      (isSqliteSchemaVersionError(error) || isTerminalSqliteIntegrityError(error))
    ) {
      params.recordOpenFailure(params.pathname, error);
    }
    if (errors.length > 0) {
      throw createSqliteLifecycleAggregateError(
        [error, ...errors],
        `OpenClaw state database acquisition and cleanup failed for ${params.pathname}.`,
        error,
      );
    }
    throw error;
  }
}
