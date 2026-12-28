import { existsSync } from "node:fs";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { formatErrorMessage } from "../infra/errors.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { revokeSqliteDatabaseAdmissions } from "../infra/sqlite-database-admission.js";
import { runSqliteIntegrityOperationSync } from "../infra/sqlite-integrity.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  hasUpdateDoctorMigrationCapture,
  runUpdateSqliteMigrationAsync,
} from "../infra/update-doctor-migration-context.js";
import { createUpdateDoctorDatabaseWriteCapture } from "../infra/update-doctor-result.js";
import { agentEngineInput, openAgentEngineStore } from "../state/openclaw-agent-db-engine.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { readExistingAgentSchemaMeta } from "../state/openclaw-agent-db-metadata.js";
import {
  listOpenClawRegisteredAgentDatabases,
  registerOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { assertExistingAgentSchemaOwner } from "../state/openclaw-agent-db-schema-read.js";
import {
  ensureOpenClawAgentDatabaseSchemaSteps,
  ensureOpenClawAgentSchema,
} from "../state/openclaw-agent-db-schema.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-schema-versions.js";
import { repairDoctorStateSchemaAsync } from "../state/openclaw-state-db-doctor-repair.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import {
  openOpenClawStateDatabaseForDoctor,
  prepareOpenClawStateDatabaseSchema,
} from "../state/openclaw-state-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-maintenance-context.js";
import { completeDoctorMigrationBackups } from "./doctor-migration-backup-artifacts.js";
import { backupDoctorMigrationDatabases } from "./doctor-migration-backup.js";

async function prepareSharedStateForAgentMaintenance(
  params: Parameters<typeof prepareDoctorDatabaseMigrations>[0],
  changes: string[],
) {
  if (isStatePostgres()) {
    return;
  }
  const prepared = await prepareOpenClawStateDatabaseSchema(
    { env: params.env, integrityCheck: params.check },
    "doctor-preparation",
  );
  if (prepared.warnings.length > 0) {
    throw new Error(prepared.warnings.join("\n"), { cause: prepared.failure });
  }
  changes.push(...prepared.changes);
  await openOpenClawStateDatabaseForDoctor({ env: params.env });
}

async function prepareUpdateAgentAdditiveSchemas(
  params: Parameters<typeof prepareDoctorDatabaseMigrations>[0],
  changes: string[],
) {
  const targets = params.agentDatabaseTargets;
  if (!hasUpdateDoctorMigrationCapture() || agentEngineInput() || !targets?.length) {
    return;
  }
  await prepareSharedStateForAgentMaintenance(params, changes);
  await withAgentDatabaseMaintenanceLease(
    { env: params.env, processBound: true },
    async (lease) => {
      for (const target of targets) {
        lease.assertOwned();
        const database = openNodeSqliteDatabase(target.path);
        try {
          await runUpdateSqliteMigrationAsync(database, target.path, () => {
            lease.assertOwned();
            return ensureOpenClawAgentSchema(database, target.agentId, target.path);
          });
        } finally {
          database.close();
        }
      }
    },
  );
}

function isCurrentAgentStore(agentId: string, pathname: string): boolean {
  const database = openNodeSqliteDatabase(pathname, { readOnly: true });
  try {
    if (agentEngineInput()) {
      const engine = openAgentEngineStore(database, agentId, pathname, "inspect");
      if (engine !== database) {
        try {
          const meta = readExistingAgentSchemaMeta(engine);
          assertExistingAgentSchemaOwner(meta, agentId, pathname);
          return meta?.schemaVersion === OPENCLAW_AGENT_SCHEMA_VERSION && meta.agentId === agentId;
        } finally {
          engine.close();
        }
      }
    }
    const meta = readExistingAgentSchemaMeta(database);
    assertExistingAgentSchemaOwner(meta, agentId, pathname);
    return (
      database.prepare("PRAGMA user_version").get()?.user_version ===
        OPENCLAW_AGENT_SCHEMA_VERSION &&
      meta?.schemaVersion === OPENCLAW_AGENT_SCHEMA_VERSION &&
      meta.agentId === agentId
    );
  } finally {
    database.close();
  }
}

function refreshStaleAgentDatabaseRegistrations(env: NodeJS.ProcessEnv, warnings: string[]): void {
  if (!getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance) {
    return;
  }
  for (const row of listOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  })) {
    if (row.schemaVersion >= OPENCLAW_AGENT_SCHEMA_VERSION || !existsSync(row.path)) {
      continue;
    }
    try {
      if (isCurrentAgentStore(row.agentId, row.path)) {
        registerOpenClawAgentDatabase({ agentId: row.agentId, path: row.path, env });
      }
    } catch (error) {
      warnings.push(
        `Could not check registered agent database ${row.path}: ${formatErrorMessage(error)}`,
      );
    }
  }
}

export async function prepareDoctorDatabaseMigrations(
  params: Omit<Parameters<typeof backupDoctorMigrationDatabases>[0], "versionMigrationsOnly">,
) {
  const result = await backupDoctorMigrationDatabases({ ...params, versionMigrationsOnly: true });
  const migrations = result.versionMigrations;
  if (!migrations?.length) {
    await prepareUpdateAgentAdditiveSchemas(params, result.changes);
    refreshStaleAgentDatabaseRegistrations(params.env, result.warnings);
    return result;
  }
  const capture = result.postgresGenerations
    ? createUpdateDoctorDatabaseWriteCapture(result.postgresGenerations, {
        env: params.env,
        signal: resolveSqliteInspectionSignal() ?? new AbortController().signal,
        assertCurrent() {
          const maintenance = getOpenClawDatabaseMaintenanceScope();
          if (!maintenance?.ownsSchemaMaintenance) {
            throw new Error("PostgreSQL version migration lost schema maintenance custody.");
          }
          maintenance.assertAdmission();
        },
        warn: (message) => result.warnings.push(message),
      })
    : undefined;
  const runMigration = <T>(operation: () => T): T =>
    capture ? capture.run(operation) : operation();
  for (const migration of migrations.filter((entry) => entry.kind === "state")) {
    if (isStatePostgres()) {
      await runMigration(() =>
        openOpenClawStateDatabaseForDoctor({
          path: migration.path,
          env: params.env,
          clientCredentialMigrationFromVersion: migration.foundVersion,
        }),
      );
      result.changes.push(
        `Upgraded PostgreSQL state schema: v${migration.foundVersion} -> v${migration.supportedVersion}.`,
      );
      continue;
    }
    const migrated = await repairDoctorStateSchemaAsync(
      {
        path: migration.path,
        env: params.env,
        integrityCheck: params.check,
      },
      "version",
    );
    if (migrated.warnings.length > 0) {
      throw new Error(migrated.warnings.join("\n"), { cause: migrated.failure });
    }
    result.changes.push(...migrated.changes);
  }
  const agentMigrations = migrations.filter((entry) => entry.kind === "agent");
  if (agentMigrations.length > 0) {
    await prepareSharedStateForAgentMaintenance(params, result.changes);
    await withAgentDatabaseMaintenanceLease(
      {
        env: params.env,
        processBound: true,
        schemaPolicy: isStatePostgres() ? "existing" : undefined,
      },
      async (lease) => {
        for (const migration of agentMigrations) {
          const target = params.agentDatabaseTargets?.find(({ path }) => path === migration.path);
          if (!target) {
            throw new Error(`Missing discovered agent migration target: ${migration.path}`);
          }
          const database = openNodeSqliteDatabase(target.path);
          try {
            if (agentEngineInput()) {
              lease.assertOwned();
              runMigration(() =>
                withEngineStoreAdmission(() => {
                  const engine = openAgentEngineStore(database, target.agentId, target.path, true);
                  if (engine !== database) {
                    engine.close();
                  }
                }),
              );
            } else {
              await runUpdateSqliteMigrationAsync(database, target.path, () => {
                lease.assertOwned();
                try {
                  return runSqliteIntegrityOperationSync(
                    ensureOpenClawAgentDatabaseSchemaSteps(database, {
                      agentId: target.agentId,
                      path: target.path,
                      env: params.env,
                      versionMigrationOnly: true,
                      integrityCheck: params.check,
                      onMigrationWarning: (warning) => result.warnings.push(warning),
                    }),
                  );
                } catch (error) {
                  revokeSqliteDatabaseAdmissions(database);
                  throw error;
                }
              });
            }
          } finally {
            database.close();
          }
          if (
            agentEngineInput() &&
            listOpenClawRegisteredAgentDatabases({
              env: params.env,
              includeIncompatibleSchemaVersions: true,
            }).some((row) => row.agentId === target.agentId && row.path === target.path)
          ) {
            registerOpenClawAgentDatabase({
              agentId: target.agentId,
              path: target.path,
              env: params.env,
              schemaVersion: migration.supportedVersion,
            });
          }
          result.changes.push(
            `Upgraded agent database schema in ${target.path}: v${migration.foundVersion} -> v${migration.supportedVersion}.`,
          );
        }
      },
    );
  }
  try {
    completeDoctorMigrationBackups(params.env, params.databasePaths, true);
  } catch (error) {
    result.warnings.push(
      `Could not mark committed schema migration backups complete: ${formatErrorMessage(error)}`,
    );
  }
  await prepareUpdateAgentAdditiveSchemas(params, result.changes);
  refreshStaleAgentDatabaseRegistrations(params.env, result.warnings);
  return result;
}
