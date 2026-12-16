import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import { assertStateDatabaseAccessAllowed } from "../infra/gateway-state-owner.js";
import { clearNodeSqliteKyselyCacheForDatabase } from "../infra/kysely-sync-cache-state.js";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "../infra/node-sqlite.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import {
  prepareSqliteDatabaseCleanClose,
  readSqliteDatabaseIntegrityVerification,
} from "../infra/sqlite-database-admission.js";
import { quarantineOrphanedSqliteSidecars } from "../infra/sqlite-files.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import { readSqliteSchemaCookie } from "../infra/sqlite-schema-contract.js";
import {
  admitSqliteSchema,
  getAdmittedSqliteSchemaFacts,
  refreshAdmittedSqliteSchemaFacts,
} from "../infra/sqlite-schema-facts.js";
import { normalizeSchemaSql } from "../infra/sqlite-schema-sql.js";
import {
  runSqliteDeferredTransactionSync,
  runSqliteImmediateTransactionSync,
} from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { truncateSqliteWal } from "../infra/sqlite-wal-checkpoint.js";
import { configureSqlitePreSchemaPragmas } from "../infra/sqlite-wal.js";
import { withStateDatabaseSchemaMaintenance } from "../infra/state-database-maintenance.js";
import {
  createStateSchemaAdmission,
  getStateRuntimeSchemaAdmission,
  getStateSchemaVersionAdmission,
  publishStateRuntimeSchemaAdmission,
} from "./openclaw-state-db-admission.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import {
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  type OpenClawStateDatabaseOptions,
} from "./openclaw-state-db-contract.js";
import {
  prepareStateDatabaseInitialization,
  type StateDatabaseInitialization,
} from "./openclaw-state-db-initialization.js";
import { assertStateDatabaseIntegrityOnce } from "./openclaw-state-db-integrity-admission.js";
import { ensureOpenClawStatePermissions } from "./openclaw-state-db-permissions.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "./openclaw-state-db-readonly.js";
import { ensureColumn, tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import { assertOpenClawStateSchemaRepairAllowed } from "./openclaw-state-db-schema-policy.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
} from "./openclaw-state-db-schema-version.js";
import { resolveDatabasePath } from "./openclaw-state-db.paths.js";
import { assertOpenClawStateWriteAllowed } from "./openclaw-state-ownership.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { readGeneratedSqliteCatalog } from "./postgres-schema.generated/sqlite-catalogs.js";

const NATIVE_STARTUP_BOOTSTRAP_OBJECTS = new Set([
  "table:device_auth_tokens",
  "index:idx_device_auth_tokens_updated",
  "table:device_identities",
  "index:idx_device_identities_device",
  "table:exec_approvals_config",
  "table:macos_port_guardian_records",
  "index:idx_macos_port_guardian_records_port",
  "table:schema_meta",
  "table:state_leases",
  "index:idx_state_leases_expiry",
  "index:idx_state_leases_owner",
]);

const STARTUP_CHECKPOINT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    meta_key TEXT NOT NULL PRIMARY KEY,
    role TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    agent_id TEXT,
    app_version TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS state_leases (
    scope TEXT NOT NULL,
    lease_key TEXT NOT NULL,
    owner TEXT NOT NULL,
    expires_at INTEGER,
    heartbeat_at INTEGER,
    payload_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, lease_key)
  );
  CREATE INDEX IF NOT EXISTS idx_state_leases_expiry
    ON state_leases(expires_at, scope, lease_key)
    WHERE expires_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_state_leases_owner
    ON state_leases(owner);
`;
const checkpointAdmission = createStateSchemaAdmission("state.startup-checkpoint", (value) =>
  value === true ? true : undefined,
);

export function isUninitializedNativeStartupDatabase(
  db: DatabaseSync,
  physicalUserVersion?: number,
): boolean {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (
    (physicalUserVersion ??
      getStateSchemaVersionAdmission(db)?.userVersion ??
      schema?.userVersion ??
      readSqliteUserVersion(db)) !== 0
  ) {
    return false;
  }
  const objects = schema
    ? [
        ...[...schema.tables].map((name) => ({ type: "table", name })),
        ...[...schema.indexes].map((name) => ({ type: "index", name })),
        ...[...schema.views].map((name) => ({ type: "view", name })),
        ...[...schema.triggers.keys()].map((name) => ({ type: "trigger", name })),
      ].filter(({ name }) => !name.startsWith("sqlite_"))
    : db // sqlite-allow-raw -- Cold checkpoint admission can precede the shared catalog.
        .prepare("SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .all();
  if (
    objects.some(
      ({ type, name }) =>
        typeof type !== "string" ||
        typeof name !== "string" ||
        !NATIVE_STARTUP_BOOTSTRAP_OBJECTS.has(`${type}:${name}`),
    )
  ) {
    return false;
  }
  const tableNames = new Set(
    objects.filter(({ type }) => type === "table").map(({ name }) => name),
  );
  if (
    tableNames.has("schema_meta") &&
    db // sqlite-allow-raw -- An existing metadata row means this is not an unowned fresh bootstrap.
      .prepare("SELECT 1 FROM schema_meta LIMIT 1")
      .get()
  ) {
    return false;
  }
  return !(
    tableNames.has("state_leases") &&
    db // sqlite-allow-raw -- Never initialize across another startup's existing migration lease.
      .prepare("SELECT 1 FROM state_leases LIMIT 1")
      .get()
  );
}

function ensureStartupMigrationCheckpointSchema(
  db: DatabaseSync,
  pathname: string,
  env: NodeJS.ProcessEnv,
): void {
  runSqliteImmediateTransactionSync(
    db,
    () => {
      assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
      assertSupportedStateSchemaVersion(db, pathname);
      db.exec(STARTUP_CHECKPOINT_SCHEMA);
      ensureColumn(db, "schema_meta", "app_version TEXT");
    },
    {
      busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
      databaseLabel: pathname,
      operationLabel: "state.schema.ensure-startup-checkpoint",
    },
  );
}

function hasStartupMigrationCheckpointSchema(db: DatabaseSync): boolean {
  const schema = getAdmittedSqliteSchemaFacts(db);
  if (schema) {
    return (
      schema.tables.has("schema_meta") &&
      schema.tables.has("state_leases") &&
      schema.indexes.has("idx_state_leases_expiry") &&
      schema.indexes.has("idx_state_leases_owner") &&
      tableHasColumn(db, "schema_meta", "app_version")
    );
  }
  const objects = db // sqlite-allow-raw -- Checkpoint open admission distinguishes row access from additive schema repair.
    .prepare(`SELECT type, name FROM sqlite_schema WHERE name IN (
      'schema_meta', 'state_leases', 'idx_state_leases_expiry', 'idx_state_leases_owner'
    )`)
    .all();
  const has = (type: string, name: string) =>
    objects.some((row) => row.type === type && row.name === name);
  return (
    has("table", "schema_meta") &&
    has("table", "state_leases") &&
    has("index", "idx_state_leases_expiry") &&
    has("index", "idx_state_leases_owner") &&
    tableHasColumn(db, "schema_meta", "app_version")
  );
}

function admitStateCatalogForShutdownSeal(db: DatabaseSync, pathname: string): boolean {
  const previous = getAdmittedSqliteSchemaFacts(db);
  if (!previous) {
    return false;
  }
  const cookie = readSqliteSchemaCookie(db);
  if (cookie === previous.schemaVersion) {
    return true;
  }
  const version = getStateSchemaVersionAdmission(db);
  if (
    !version ||
    !getStateRuntimeSchemaAdmission(db)?.startupReady ||
    !readSqliteDatabaseIntegrityVerification(db) ||
    previous.tables.has("update_runs")
  ) {
    return false;
  }
  const ledger = readGeneratedSqliteCatalog(OPENCLAW_STATE_SCHEMA_SQL)?.tables.find(
    ({ name }) => name === "update_runs",
  );
  if (
    !ledger ||
    cookie !== previous.schemaVersion + 1 + ledger.indexes.filter(({ sql }) => sql !== null).length
  ) {
    return false;
  }
  const current = refreshAdmittedSqliteSchemaFacts(db);
  if (
    !current ||
    current.schemaVersion !== cookie ||
    current.userVersion !== previous.userVersion
  ) {
    return false;
  }
  const tables = new Map(current.tableSql);
  const indexes = new Map(current.indexDefinitions);
  const ledgerSql = tables.get(ledger.name);
  if (ledgerSql == null || normalizeSchemaSql(ledgerSql) !== ledger.sql) {
    return false;
  }
  tables.delete(ledger.name);
  for (const { name, sql } of ledger.indexes) {
    const index = indexes.get(name);
    if (index?.table !== ledger.name || normalizeSchemaSql(index.sql) !== sql) {
      return false;
    }
    indexes.delete(name);
  }
  if (
    !isDeepStrictEqual(tables, previous.tableSql) ||
    !isDeepStrictEqual(indexes, previous.indexDefinitions) ||
    !isDeepStrictEqual(current.views, previous.views) ||
    !isDeepStrictEqual(current.triggers, previous.triggers)
  ) {
    return false;
  }
  assertSupportedStateSchemaVersion(db, pathname);
  if (!isDeepStrictEqual(getStateSchemaVersionAdmission(db), version)) {
    return false;
  }
  publishStateRuntimeSchemaAdmission(db, true);
  return true;
}

export function withOpenClawStateStartupCheckpointConnection<T>(
  callback: (db: DatabaseSync) => T,
  options: OpenClawStateDatabaseOptions & { atomic?: boolean; sealOnClose?: boolean },
  initializeCanonicalSchema: (
    db: DatabaseSync,
    pathname: string,
    env: NodeJS.ProcessEnv,
    initialization: StateDatabaseInitialization,
  ) => void,
): T {
  const env = options.env ?? process.env;
  const pathname = resolveDatabasePath(options);
  assertOpenClawStateSchemaRepairAllowed(pathname);
  const open = (schemaOwned: boolean): T => {
    assertStateDatabaseAccessAllowed(pathname);
    const existing = existsSync(pathname);
    if (!existing && !schemaOwned) {
      return withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () => open(true));
    }
    const initialization = prepareStateDatabaseInitialization(
      pathname,
      env,
      options.initializationAgentPaths,
    );
    if (!existing) {
      quarantineOrphanedSqliteSidecars(pathname);
      ensureOpenClawStatePermissions(pathname, env, { createDirectory: true });
    }
    const db = openNodeSqliteDatabase(
      existing ? resolveExistingSqliteFileUri(pathname) : pathname,
      { timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS },
    );
    let ownershipAdmitted = false;
    let result: { value: T } | undefined;
    let seal: ReturnType<typeof prepareSqliteDatabaseCleanClose> | undefined;
    try {
      if (getStateRuntimeSchemaAdmission(db) || checkpointAdmission.get(db)) {
        admitSqliteSchema(db);
      }
      openClawStateDatabaseCache.assertOpenClawStateDatabaseFreshOpenAllowedAtPath(pathname, env);
      assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
      ownershipAdmitted = true;
      ensureOpenClawStatePermissions(pathname, env);
      if (schemaOwned) {
        configureSqlitePreSchemaPragmas(db, {
          busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
        });
      }
      const operate = () => {
        if (getStateRuntimeSchemaAdmission(db) || checkpointAdmission.get(db)) {
          return { value: callback(db) };
        }
        assertStateDatabaseIntegrityOnce(db, pathname);
        const userVersion = assertSupportedStateSchemaVersion(db, pathname);
        const initialize = isUninitializedNativeStartupDatabase(db, userVersion);
        const needsSchema = initialize || !hasStartupMigrationCheckpointSchema(db);
        if (needsSchema && !schemaOwned) {
          return undefined;
        }
        const schemaCookie = options.atomic && needsSchema ? readSqliteSchemaCookie(db) : undefined;
        if (initialize) {
          initializeCanonicalSchema(db, pathname, env, initialization);
        }
        if (needsSchema) {
          ensureStartupMigrationCheckpointSchema(db, pathname, env);
        }
        if (schemaCookie !== undefined && readSqliteSchemaCookie(db) !== schemaCookie) {
          assertSqliteIntegrity(db, pathname);
        }
        admitSqliteSchema(db);
        checkpointAdmission.publish(db, true);
        return { value: callback(db) };
      };
      const restoreForeignKeys =
        options.atomic === true &&
        !getStateRuntimeSchemaAdmission(db) &&
        !checkpointAdmission.get(db) &&
        isUninitializedNativeStartupDatabase(db) &&
        Number(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys) === 1;
      if (restoreForeignKeys) {
        db.exec("PRAGMA foreign_keys = OFF;");
      }
      try {
        result = options.atomic
          ? withSqlitePostCommitPublications(db, () =>
              runSqliteDeferredTransactionSync(db, operate, {
                busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
                databaseLabel: pathname,
                operationLabel: "state.startup-checkpoint.inspect-and-claim",
              }),
            )
          : operate();
      } finally {
        if (restoreForeignKeys && db.isOpen) {
          db.exec("PRAGMA foreign_keys = ON;");
        }
      }
      if (result) {
        try {
          truncateSqliteWal(db, pathname);
          if (!options.sealOnClose || admitStateCatalogForShutdownSeal(db, pathname)) {
            seal = prepareSqliteDatabaseCleanClose(db);
          }
        } catch (error) {
          process.emitWarning(`Shared-state clean-close checkpoint failed: ${String(error)}`);
        }
      }
    } finally {
      using closingSeal = seal;
      db.close();
      closingSeal?.publish();
      if (ownershipAdmitted) {
        ensureOpenClawStatePermissions(pathname, env);
      }
    }
    if (result) {
      return result.value;
    }
    return withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () => open(true));
  };
  return open(false);
}

export function initializeNativeOpenClawStateConnection(
  options: OpenClawStateDatabaseOptions,
  initializeCanonicalSchema: (
    db: DatabaseSync,
    pathname: string,
    env: NodeJS.ProcessEnv,
    initialization: StateDatabaseInitialization,
  ) => void,
): void {
  assertOpenClawStateSchemaRepairAllowed(resolveDatabasePath(options));
  if (
    !withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
      if (isPostgresSqlConnection(db)) {
        requireNativeDatabaseFile("postgres", "repair");
      }
      return isUninitializedNativeStartupDatabase(db);
    }, options)
  ) {
    return;
  }
  const env = options.env ?? process.env;
  const pathname = resolveDatabasePath(options);
  withStateDatabaseSchemaMaintenance({ databasePath: pathname }, () => {
    const initialization = prepareStateDatabaseInitialization(
      pathname,
      env,
      options.initializationAgentPaths,
    );
    const db = openNodeSqliteDatabase(pathname);
    try {
      assertOpenClawStateWriteAllowed({ database: db, databasePath: pathname, env });
      admitStateSchemaFacts(db, pathname);
      if (!isUninitializedNativeStartupDatabase(db)) {
        return;
      }
      assertStateDatabaseIntegrityOnce(db, pathname);
      initializeCanonicalSchema(db, pathname, env, initialization);
    } finally {
      clearNodeSqliteKyselyCacheForDatabase(db);
      db.close();
    }
    ensureOpenClawStatePermissions(pathname, env);
  });
}
