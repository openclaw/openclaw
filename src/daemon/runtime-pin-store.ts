import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { resolveStateDir } from "../config/paths.js";
import { openRootFileSync } from "../infra/boundary-file-read.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { DatabaseEngineId } from "../infra/database-engine/types.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "../infra/node-sqlite.js";
import { preparePrivateStoreFileSync } from "../infra/private-store-file.js";
import {
  getSqliteDatabaseAdmission,
  publishSqliteDatabaseAdmission,
  type SqliteDatabaseAdmissionKey,
} from "../infra/sqlite-database-admission.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { assertSqliteSchemaContains } from "../infra/sqlite-schema-contract.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion, writeSqliteUserVersion } from "../infra/sqlite-user-version.js";
import {
  runUpdateSqliteMigration,
  runUpdateSqliteMigrationAsync,
} from "../infra/update-doctor-migration-context.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  DAEMON_RUNTIME_PIN_SCHEMA_SQL,
  LAUNCHD_OPERATOR_DISABLE_SCHEMA_SQL,
} from "./runtime-pin-schema.js";

export const DAEMON_RUNTIME_PIN_SCHEMA_VERSION = 1;
export type DaemonRuntimePinDatabase = {
  daemon_runtime_pins: { state_key: string; value_json: string; updated_at_ms: number };
  daemon_runtime_pin_migration: {
    version: number;
    source_state: string;
    phase: "copied" | "complete";
    updated_at: number;
  };
};
const schemaAdmission: SqliteDatabaseAdmissionKey<true> = {
  name: "daemon.runtime-pins.schema-v1",
  schemaDependent: true,
  read: (value) => (value === true ? true : undefined),
};

export function resolveDaemonRuntimePinStorePath(env: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "control", "services.sqlite");
}

function openDaemonRuntimePinDatabase(pathname: string, writable: boolean) {
  const directory = path.dirname(pathname);
  const parent = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (parent && (!parent.isDirectory() || (process.getuid && parent.uid !== process.getuid()))) {
    throw new Error("Runtime pin store directory is unsafe.");
  }
  if (!parent && !writable) {
    return undefined;
  }
  let created = false;
  if (writable) {
    created = preparePrivateStoreFileSync(pathname, Boolean(parent));
  }
  const opened = openRootFileSync({
    absolutePath: pathname,
    rootPath: directory,
    boundaryLabel: "runtime pin store",
    rejectSymlinks: true,
  });
  if (!opened.ok) {
    if (hasErrnoCode(opened.error, "ENOENT") && !writable) {
      return undefined;
    }
    throw new Error("Runtime pin store cannot be safely opened.", { cause: opened.error });
  }
  try {
    const stat = fs.fstatSync(opened.fd);
    if (
      (process.getuid && stat.uid !== process.getuid()) ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    ) {
      throw new Error("Runtime pin store owner is unsafe.");
    }
    const db = openNodeSqliteDatabase(
      writable ? resolveExistingSqliteFileUri(pathname) : pathname,
      {
        readOnly: !writable,
        timeout: 5000,
      },
    );
    return {
      database: db,
      path: pathname,
      created,
      [Symbol.dispose]() {
        try {
          db.close();
        } finally {
          fs.closeSync(opened.fd);
        }
      },
    };
  } catch (error) {
    fs.closeSync(opened.fd);
    throw error;
  }
}

function withDaemonRuntimePinDatabase<T>(
  pathname: string,
  writable: boolean,
  operation: (db: DatabaseSync) => T,
): T | undefined {
  using owner = openDaemonRuntimePinDatabase(pathname, writable);
  return owner
    ? writable
      ? runUpdateSqliteMigration(owner.database, owner.path, () => operation(owner.database), {
          created: owner.created,
        })
      : operation(owner.database)
    : undefined;
}

export function withDaemonRuntimePinStore<T>(
  env: NodeJS.ProcessEnv,
  writable: boolean,
  operation: (db: DatabaseSync) => T,
): T | undefined {
  return withDaemonServiceStore(resolveDaemonRuntimePinStorePath(env), writable, operation);
}

function withDaemonServiceStore<T>(
  pathname: string,
  writable: boolean,
  operation: (db: DatabaseSync) => T,
): T | undefined {
  return withDaemonRuntimePinDatabase(pathname, writable, (db) =>
    admitDaemonRuntimePinStore(db, writable, operation),
  );
}

export type LaunchAgentOperatorDisableCommand = {
  pathname: string;
  serviceTarget: string;
  action: "read" | "record" | "clear";
};

/** Shares the service store's private open, schema admission and update migration custody. */
export function applyLaunchAgentOperatorDisable({
  pathname,
  serviceTarget,
  action,
}: LaunchAgentOperatorDisableCommand): boolean {
  type OperatorDisableDatabase = { launchd_operator_disables: { service_target: string } };
  if (action !== "record") {
    const held = withDaemonServiceStore(pathname, false, (db) => {
      // Existing v1 stores acquire this table on the first explicit disable.
      if (
        !db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'launchd_operator_disables'",
          )
          .get()
      ) {
        return false;
      }
      return Boolean(
        executeSqliteQueryTakeFirstSync(
          db,
          getNodeSqliteKysely<OperatorDisableDatabase>(db)
            .selectFrom("launchd_operator_disables")
            .select("service_target")
            .where("service_target", "=", serviceTarget),
        ),
      );
    });
    if (action === "read" || !held) {
      return held ?? false;
    }
  }
  withDaemonServiceStore(pathname, true, (db) => {
    const store = getNodeSqliteKysely<OperatorDisableDatabase>(db);
    if (action === "record") {
      db.exec(LAUNCHD_OPERATOR_DISABLE_SCHEMA_SQL);
      executeSqliteQuerySync(
        db,
        store
          .insertInto("launchd_operator_disables")
          .values({ service_target: serviceTarget })
          .onConflict((conflict) => conflict.column("service_target").doNothing()),
      );
    } else {
      executeSqliteQuerySync(
        db,
        store.deleteFrom("launchd_operator_disables").where("service_target", "=", serviceTarget),
      );
    }
  });
  return action === "record";
}

/** Doctor prepares the target before its shared-source transaction and retains the same handle. */
export async function withPreparedDaemonRuntimePinStore<T>(
  env: NodeJS.ProcessEnv,
  operation: (owner: { database: DatabaseSync; path: string; created: boolean }) => Promise<T>,
): Promise<T> {
  resolveSqliteInspectionSignal(getAsyncWorkSignal())?.throwIfAborted();
  using owner = openDaemonRuntimePinDatabase(resolveDaemonRuntimePinStorePath(env), true);
  if (!owner) {
    throw new Error("Runtime pin store cannot be prepared.");
  }
  await runUpdateSqliteMigrationAsync(
    owner.database,
    owner.path,
    () => admitDaemonRuntimePinStore(owner.database, true, () => undefined),
    { created: owner.created, retainExclusive: true },
  );
  return await operation(owner);
}

function admitDaemonRuntimePinStore<T>(
  db: DatabaseSync,
  writable: boolean,
  operation: (db: DatabaseSync) => T,
): T | undefined {
  if (!getSqliteDatabaseAdmission(db, schemaAdmission)) {
    const version = readSqliteUserVersion(db);
    if (
      version === 0 &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()
    ) {
      if (!writable) {
        return undefined;
      }
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL");
      return runSqliteImmediateTransactionSync(db, () => {
        db.exec(DAEMON_RUNTIME_PIN_SCHEMA_SQL);
        writeSqliteUserVersion(db, DAEMON_RUNTIME_PIN_SCHEMA_VERSION);
        publishSqliteDatabaseAdmission(db, schemaAdmission, true);
        return operation(db);
      });
    } else if (version !== DAEMON_RUNTIME_PIN_SCHEMA_VERSION) {
      throw new Error(
        `Runtime pin store has unsupported schema version ${String(version)}. Use a compatible OpenClaw version.`,
      );
    }
    assertSqliteSchemaContains(db, "Runtime pin store", DAEMON_RUNTIME_PIN_SCHEMA_SQL);
    assertSqliteIntegrity(db, "Runtime pin store");
    publishSqliteDatabaseAdmission(db, schemaAdmission, true);
  }
  return writable ? runSqliteImmediateTransactionSync(db, () => operation(db)) : operation(db);
}

/** A different spelling can reuse a completed receipt only for the same existing source. */
export function daemonRuntimePinMigrationSourcesMatch(recorded: string, current: string): boolean {
  if (recorded === current) {
    return true;
  }
  try {
    return fs.realpathSync.native(recorded) === fs.realpathSync.native(current);
  } catch {
    return false;
  }
}

/** The versioned receipt is independent of pin-data admission until a pin is used. */
export function readDaemonRuntimePinMigrationReceipt(env: NodeJS.ProcessEnv) {
  return withDaemonRuntimePinDatabase(resolveDaemonRuntimePinStorePath(env), false, (db) => {
    try {
      return executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<DaemonRuntimePinDatabase>(db)
          .selectFrom("daemon_runtime_pin_migration")
          .select(["source_state", "phase"])
          .where("version", "=", 1),
      );
    } catch (error) {
      // A crash before schema creation leaves an empty file; normal migration admits it.
      if (
        error instanceof Error &&
        /no such table: daemon_runtime_pin_migration/u.test(error.message)
      ) {
        return undefined;
      }
      throw error;
    }
  });
}

export function readDaemonRuntimePinValue(db: DatabaseSync, key: string): unknown {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    getNodeSqliteKysely<DaemonRuntimePinDatabase>(db)
      .selectFrom("daemon_runtime_pins")
      .select("value_json")
      .where("state_key", "=", key),
  );
  return row ? JSON.parse(row.value_json) : undefined;
}

const unshippedMigrations = new Set<string>();

function pendingUnshippedRuntimePinMigration(
  env: NodeJS.ProcessEnv,
  stateEngine: DatabaseEngineId = getDatabaseEngineInput("state") ? "postgres" : "sqlite",
): false | string | undefined {
  if (stateEngine !== "postgres") {
    return false;
  }
  const pathname = resolveDaemonRuntimePinStorePath(env);
  if (!unshippedMigrations.has(pathname)) {
    const receipt = readDaemonRuntimePinMigrationReceipt(env);
    if (receipt?.phase === "complete" && receipt.source_state === "none/unshipped") {
      unshippedMigrations.add(pathname);
    } else {
      return pathname;
    }
  }
  return undefined;
}

function completeUnshippedReceipt(db: DatabaseSync): void {
  db.prepare(`INSERT INTO daemon_runtime_pin_migration VALUES (1, 'none/unshipped', 'complete', ?)
    ON CONFLICT(version) DO UPDATE SET source_state='none/unshipped', phase='complete', updated_at=excluded.updated_at`).run(
    Date.now(),
  );
}

export function completeUnshippedDaemonRuntimePinMigration(
  env: NodeJS.ProcessEnv,
  stateEngine?: DatabaseEngineId,
): boolean {
  const pending = pendingUnshippedRuntimePinMigration(env, stateEngine);
  if (pending === false) {
    return false;
  }
  if (pending !== undefined) {
    withDaemonRuntimePinStore(env, true, completeUnshippedReceipt);
    unshippedMigrations.add(pending);
  }
  return true;
}

export async function completeUnshippedDaemonRuntimePinMigrationAsync(
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const pending = pendingUnshippedRuntimePinMigration(env);
  if (pending === false) {
    return false;
  }
  if (pending !== undefined) {
    await withPreparedDaemonRuntimePinStore(env, (owner) =>
      runUpdateSqliteMigrationAsync(
        owner.database,
        owner.path,
        () =>
          runSqliteImmediateTransactionSync(owner.database, () =>
            completeUnshippedReceipt(owner.database),
          ),
        { retainExclusive: true },
      ),
    );
    unshippedMigrations.add(pending);
  }
  return true;
}
