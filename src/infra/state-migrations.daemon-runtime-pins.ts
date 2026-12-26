import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { formatRecoveryCommand } from "../cli/command-format.js";
import { resolveStateDir } from "../config/paths.js";
import { resolveDaemonRuntimePinStorePath } from "../daemon/runtime-pin-paths.js";
import {
  completeUnshippedDaemonRuntimePinMigrationAsync,
  daemonRuntimePinMigrationSourcesMatch,
  type DaemonRuntimePinDatabase,
  readDaemonRuntimePinMigrationReceipt,
  withDaemonRuntimePinStore,
  withPreparedDaemonRuntimePinStore,
} from "../daemon/runtime-pin-store.js";
import { deleteConfigMachineState } from "../state/config-machine-state-write.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { withExistingOpenClawStateDatabaseCurrentReadOnly } from "../state/openclaw-state-db-readonly.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { isContainerEnvironment } from "./container-environment.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "./kysely-sync.js";
import { isPostgresSqlConnection } from "./sql-connection.js";
import { isSqliteCorruptionError } from "./sqlite-error-diagnostics.js";
import { getAdmittedSqliteSchemaFacts } from "./sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "./sqlite-transaction.js";
import { withLegacyMigrationStateLock } from "./state-migrations.lock.js";
import type { MigrationMessages } from "./state-migrations.types.js";
import { runUpdateSqliteMigrationAsync } from "./update-doctor-migration-context.js";

function writeDaemonRuntimePinMigrationReceipt(
  db: DatabaseSync,
  sourceState: string,
  phase: "copied" | "complete",
): void {
  const result = db
    .prepare(`
      INSERT INTO daemon_runtime_pin_migration VALUES (1, ?, ?, ?)
      ON CONFLICT(version) DO UPDATE SET source_state=excluded.source_state,
        phase=excluded.phase, updated_at=excluded.updated_at
      WHERE daemon_runtime_pin_migration.phase != 'copied'
        OR daemon_runtime_pin_migration.source_state = excluded.source_state
    `)
    .run(sourceState, phase, Date.now());
  if (result.changes === 0) {
    throw new Error(
      "Runtime pin migration source changed; both stores were retained. Restore the original source and run openclaw doctor.",
    );
  }
}

type LegacyPinRow = DaemonRuntimePinDatabase["daemon_runtime_pins"];

function assertNoPinConflict(target: DatabaseSync, rows: readonly LegacyPinRow[]): void {
  const existing = executeSqliteQuerySync(
    target,
    getNodeSqliteKysely<DaemonRuntimePinDatabase>(target)
      .selectFrom("daemon_runtime_pins")
      .selectAll(),
  ).rows;
  for (const saved of existing) {
    const row = rows.find((candidate) => candidate.state_key === saved.state_key);
    if (row && (saved.value_json !== row.value_json || saved.updated_at_ms !== row.updated_at_ms)) {
      throw new Error(
        `Daemon runtime pin migration conflict for ${row.state_key}; both stores were retained. Back up and reconcile the stores with OpenClaw stopped, then run openclaw doctor --fix.`,
      );
    }
  }
}

export function initializeFreshDaemonRuntimePinMigration(env: NodeJS.ProcessEnv): void {
  if (isStatePostgres()) {
    return;
  }
  if (readDaemonRuntimePinMigrationReceipt(env)) {
    return;
  }
  const legacyPin = withExistingOpenClawStateDatabaseCurrentReadOnly(
    ({ db }) => {
      if (getAdmittedSqliteSchemaFacts(db)?.tables.has("config_machine_state") === false) {
        return undefined;
      }
      return executeSqliteQueryTakeFirstSync(
        db,
        getNodeSqliteKysely<Pick<DB, "config_machine_state">>(db)
          .selectFrom("config_machine_state")
          .select("state_key")
          .where("state_key", "like", "daemon-runtime-pin:%")
          .limit(1),
      );
    },
    { env, allowNativeRead: true },
  );
  if (legacyPin) {
    return;
  }
  withDaemonRuntimePinStore(env, true, (db) =>
    db
      .prepare(`INSERT INTO daemon_runtime_pin_migration VALUES (1, ?, 'complete', ?)
        ON CONFLICT(version) DO NOTHING`)
      .run(resolveOpenClawStateSqlitePath(env), Date.now()),
  );
}

export function copyDaemonRuntimePins(env: NodeJS.ProcessEnv): void {
  const sourceState = resolveOpenClawStateSqlitePath(env);
  const rows =
    withExistingOpenClawStateDatabaseCurrentReadOnly(
      ({ db }) =>
        getAdmittedSqliteSchemaFacts(db)?.tables.has("config_machine_state") === false
          ? []
          : executeSqliteQuerySync(
              db,
              getNodeSqliteKysely<Pick<DB, "config_machine_state">>(db)
                .selectFrom("config_machine_state")
                .select(["state_key", "value_json", "updated_at_ms"])
                .where("state_key", "like", "daemon-runtime-pin:%"),
            ).rows,
      { env, allowNativeRead: true },
    ) ?? [];
  withDaemonRuntimePinStore(env, true, (db) => {
    assertNoPinConflict(db, rows);
    if (rows.length > 0) {
      executeSqliteQuerySync(
        db,
        getNodeSqliteKysely<DaemonRuntimePinDatabase>(db)
          .insertInto("daemon_runtime_pins")
          .values(rows)
          .onConflict((conflict) => conflict.column("state_key").doNothing()),
      );
    }
    writeDaemonRuntimePinMigrationReceipt(db, sourceState, rows.length > 0 ? "copied" : "complete");
  });
}

function daemonRuntimePinMigrationComplete(stateEnv: NodeJS.ProcessEnv, sourceState: string) {
  const previous = readDaemonRuntimePinMigrationReceipt(stateEnv);
  return (
    previous?.phase === "complete" &&
    daemonRuntimePinMigrationSourcesMatch(previous.source_state, sourceState)
  );
}

export function hasDaemonRuntimePinMigrationWork(env: NodeJS.ProcessEnv): boolean {
  if (isStatePostgres()) {
    throw new Error("PostgreSQL runtime pin receipts are completed by their store owner.");
  }
  return !daemonRuntimePinMigrationComplete(env, resolveOpenClawStateSqlitePath(env));
}

function damagedServiceStore(env: NodeJS.ProcessEnv, error: unknown): MigrationMessages {
  const profile = { OPENCLAW_PROFILE: env.OPENCLAW_PROFILE };
  const retry = formatRecoveryCommand("openclaw doctor --fix", profile);
  const inContainer = Boolean(env.OPENCLAW_CONTAINER_HINT?.trim()) || isContainerEnvironment();
  const warning = [
    "Service database damaged. Stop the Gateway and other processes using this profile. Preserve the files offline and prefer a verified backup.",
    `Failed migrating daemon runtime pins: ${String(error)}. Service database: ${resolveDaemonRuntimePinStorePath(env)}.`,
    "`--session-sqlite recover` does not repair it. Before restoring or rebuilding, move the database and any -wal, -shm and -journal files together to a safe location.",
    "On Linux and macOS, restore the service database under the same user account that runs Doctor and the Gateway, and set its mode to 0600; otherwise the next run fails with `Runtime pin store owner is unsafe`.",
    "Only rebuild if no service is registered and losing runtime pins and intentional launchd stop state is acceptable.",
    inContainer
      ? `Keep the Gateway container stopped. Run \`${retry}\` inside a separate repair container with the same image and mounts, and the same user and original environment as the Gateway. Preserve the variables that select state, including \`OPENCLAW_STATE_DIR\`, \`OPENCLAW_CONFIG_PATH\`, \`OPENCLAW_PROFILE\`, and \`HOME\`, and confirm Doctor opens the Service database path shown above before changing files. If shared state is PostgreSQL, attach the repair container to the Gateway's original container network and confirm the database is reachable before moving files.`
      : `After restoring a verified backup or setting the damaged files aside, run \`${retry}\` using the original state and config selection (including \`OPENCLAW_STATE_DIR\` and \`OPENCLAW_CONFIG_PATH\` when set). On macOS, an older backup may predate an intentional LaunchAgent disable. If the service must stay disabled, after restoring the backup run \`${formatRecoveryCommand("openclaw gateway stop --disable", profile)}\` in an interactive shell or add \`--force\` in a non-interactive shell; continue with \`${retry}\` only after that command succeeds.`,
  ].join(" ");
  return { changes: [], warnings: [warning] };
}

class DamagedPinStoreError extends Error {}

function runPinStoreTransaction(db: DatabaseSync, write: () => void) {
  try {
    runSqliteImmediateTransactionSync(db, write);
  } catch (error) {
    if (isSqliteCorruptionError(error)) {
      // Propagate through the enclosing source transaction so it rolls back too.
      throw new DamagedPinStoreError(String(error), { cause: error });
    }
    throw error;
  }
}

async function withLockedPinStore(
  env: NodeJS.ProcessEnv,
  sourceState: string,
  migrate: (
    target: { database: DatabaseSync; path: string; created: boolean },
    copied: boolean,
  ) => Promise<MigrationMessages>,
): Promise<MigrationMessages> {
  let prepared = false;
  try {
    const receipt = readDaemonRuntimePinMigrationReceipt(env);
    const phase =
      receipt && daemonRuntimePinMigrationSourcesMatch(receipt.source_state, sourceState)
        ? receipt.phase
        : undefined;
    if (phase === "complete") {
      return { changes: [], warnings: [] };
    }
    return await withPreparedDaemonRuntimePinStore(env, (target) => {
      prepared = true;
      return migrate(target, phase === "copied");
    });
  } catch (error) {
    // After preparation the callback also accesses openclaw.sqlite. Only attribute
    // errors from the target transactions to the service store.
    if (error instanceof DamagedPinStoreError) {
      return damagedServiceStore(env, error.cause);
    }
    if (!prepared && isSqliteCorruptionError(error)) {
      return damagedServiceStore(env, error);
    }
    throw error;
  }
}

export async function migrateDaemonRuntimePins(env: NodeJS.ProcessEnv): Promise<MigrationMessages> {
  // PostgreSQL profiles also keep their runtime pin receipt in the local service store.
  try {
    if (await completeUnshippedDaemonRuntimePinMigrationAsync(env)) {
      return { changes: [], warnings: [] };
    }
  } catch (error) {
    if (!isSqliteCorruptionError(error)) {
      throw error;
    }
    return damagedServiceStore(env, error);
  }
  const sourceState = resolveOpenClawStateSqlitePath(env);
  try {
    if (daemonRuntimePinMigrationComplete(env, sourceState)) {
      return { changes: [], warnings: [] };
    }
  } catch (error) {
    return isSqliteCorruptionError(error)
      ? damagedServiceStore(env, error)
      : { changes: [], warnings: [`Failed migrating daemon runtime pins: ${String(error)}`] };
  }
  return await withLegacyMigrationStateLock({
    env,
    stateDir: resolveStateDir(env),
    label: "daemon runtime pins",
    releaseLabel: "Daemon runtime pin",
    errorLabel: "Failed migrating daemon runtime pins",
    retryGuidance:
      "Stop the Gateway and other state owners for this profile, run `openclaw doctor --fix` against the same state/config, then restart the Gateway.",
    run: (lockedEnv) =>
      withLockedPinStore(lockedEnv, sourceState, async (target, copied) => {
        const sourceHandle = fs.existsSync(sourceState)
          ? openOpenClawStateDatabase({ env: lockedEnv })
          : undefined;
        const sourceDatabase = sourceHandle?.db ?? target.database;
        if (isPostgresSqlConnection(sourceDatabase)) {
          throw new Error("Daemon runtime pin migration requires its native SQLite source.");
        }
        const moved = await runUpdateSqliteMigrationAsync(
          sourceDatabase,
          sourceHandle?.path ?? target.path,
          () => {
            const movedRows = !fs.existsSync(sourceState)
              ? 0
              : runOpenClawStateWriteTransaction(
                  (database) => {
                    const source = database.db;
                    const sourceDb = getNodeSqliteKysely<Pick<DB, "config_machine_state">>(source);
                    const rows = executeSqliteQuerySync(
                      source,
                      sourceDb
                        .selectFrom("config_machine_state")
                        .select(["state_key", "value_json", "updated_at_ms"])
                        .where("state_key", "like", "daemon-runtime-pin:%"),
                    ).rows;
                    if (rows.length === 0) {
                      return 0;
                    }
                    runPinStoreTransaction(target.database, () => {
                      writeDaemonRuntimePinMigrationReceipt(target.database, sourceState, "copied");
                      if (!copied) {
                        assertNoPinConflict(target.database, rows);
                      }
                      const targetDb = getNodeSqliteKysely<DaemonRuntimePinDatabase>(
                        target.database,
                      );
                      executeSqliteQuerySync(
                        target.database,
                        targetDb
                          .insertInto("daemon_runtime_pins")
                          .values(rows)
                          .onConflict((conflict) => conflict.column("state_key").doNothing()),
                      );
                    });
                    for (const row of rows) {
                      deleteConfigMachineState(row.state_key, { env: lockedEnv, database });
                    }
                    return rows.length;
                  },
                  { env: lockedEnv },
                  { operationLabel: "state-migration.daemon-runtime-pins" },
                );
            runPinStoreTransaction(target.database, () =>
              writeDaemonRuntimePinMigrationReceipt(target.database, sourceState, "complete"),
            );
            return movedRows;
          },
          sourceHandle ? { companions: [target] } : { retainExclusive: true },
        );
        return {
          changes:
            moved > 0 ? [`Moved ${moved} daemon runtime pin(s) to local service intent.`] : [],
          warnings: [],
        };
      }),
  });
}
