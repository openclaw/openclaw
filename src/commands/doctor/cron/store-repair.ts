import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { tryResolveCronJobEffectiveAgentId } from "../../../cron/agent-id.js";
import { noteCronJobsStoreCommit } from "../../../cron/store.js";
import {
  resolveCronStoreKeyInDatabase,
  type CronStoreSelection,
} from "../../../cron/store/paths.js";
import {
  inspectCronJobsReadOnly,
  readCronJobOwnerRowsReadOnly,
} from "../../../cron/store/read-only.js";
import {
  deleteCronJobRowInDatabase,
  loadCronRows,
  resolveCronJobGrantDefinitionGenerationFloor,
  rowToCronJob,
  upsertCronJobRow,
} from "../../../cron/store/row-codec.js";
import { getCronStoreKysely } from "../../../cron/store/schema.js";
import { engineGreatest } from "../../../infra/database-engine/scalar.js";
import { executeSqliteQuerySync } from "../../../infra/kysely-sync.js";
import type { EngineConnection } from "../../../infra/sql-connection.js";
import { deferSqlitePostCommitPublication } from "../../../infra/sqlite-post-commit.js";
import type { PluginDoctorRepairAuthority } from "../../../infra/state-migrations.types.js";
import type {
  PluginDoctorCronChange,
  PluginDoctorCronInventory,
  PluginDoctorCronJob,
} from "../../../plugins/doctor-contract-module.js";
import { normalizeAgentId } from "../../../routing/session-key.js";
import {
  capturePostgresBackup,
  fingerprintPostgresBackup,
} from "../../../snapshot/database-backup.js";
import {
  readCronDefaultStoreKeyInDatabase,
  readCronStorePartitionInventoryInDatabase,
  selectCronDefaultStoreIdentityInDatabase,
} from "../../../state/openclaw-state-db-cron-identity-migration.js";
import { stateEngineInput } from "../../../state/openclaw-state-db-engine-input.js";
import { isStatePostgres } from "../../../state/openclaw-state-db-engine.js";
import { withMaintenanceOpenClawStateDatabaseReadOnly } from "../../../state/openclaw-state-db-readonly-reuse.js";
import {
  withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync,
  withExistingOpenClawStateDatabaseReadOnly,
} from "../../../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../../state/openclaw-state-db.paths.js";
import { inspectCronOwnerRowsForDoctor, inspectCronRowsForDoctor } from "./store-inventory.js";

type DoctorCronScope = { env: NodeJS.ProcessEnv };

export async function inspectCronJobOwnersForDoctor(scope: DoctorCronScope, storePath: string) {
  if (isStatePostgres()) {
    return await readCronJobOwnerRowsReadOnly(storePath, scope.env);
  }
  return (
    (await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db }) =>
        inspectCronOwnerRowsForDoctor(db, resolveCronStoreKeyInDatabase(db, storePath, scope.env)),
      scope,
    )) ?? []
  );
}

export function resolveStoredCronJobOwner(job: Record<string, unknown> | undefined) {
  return tryResolveCronJobEffectiveAgentId({
    agentId: normalizeOptionalString(job?.agentId),
    sessionKey: normalizeOptionalString(job?.sessionKey),
  });
}

export async function repairLegacyCronJobOwnersForDoctor(
  scope: DoctorCronScope,
  authority: PluginDoctorRepairAuthority,
  storePath: string,
  legacyDefaultAgentId: string,
): Promise<{ changed: number; backupPath?: string; warnings?: string[] }> {
  authority.assertCurrent();
  const rows = await inspectCronJobOwnersForDoctor(scope, storePath);
  authority.assertCurrent();
  const legacyAgentId = normalizeAgentId(legacyDefaultAgentId);
  const changes: Array<{ jobId: string; agentId: string; definition: string }> = [];
  for (const row of rows) {
    const job = safeParseJsonRecord(row.job_json);
    if (resolveStoredCronJobOwner(job)) {
      continue;
    }
    if (!job) {
      throw new Error(
        `Cannot verify ownership of malformed cron job ${row.job_id}; repair its stored definition before retiring the legacy owner.`,
      );
    }
    const agentId = normalizeOptionalString(row.agent_id) ?? legacyAgentId;
    changes.push({ jobId: row.job_id, agentId, definition: JSON.stringify({ ...job, agentId }) });
  }
  if (changes.length === 0) {
    return { changed: 0 };
  }
  const backup = await commitCronDoctorRepair(scope, authority, {
    plan: ["owners", storePath, rows, changes],
    assertRowsUnchanged(db) {
      const storeKey = resolveCronStoreKeyInDatabase(db, storePath, scope.env);
      if (!isDeepStrictEqual(inspectCronOwnerRowsForDoctor(db, storeKey), rows)) {
        throw new Error(
          "Cron ownership changed during Doctor repair; inspect again before retrying.",
        );
      }
    },
    write(db) {
      const storeKey = resolveCronStoreKeyInDatabase(db, storePath, scope.env);
      for (const change of changes) {
        const retainedGenerationFloor = resolveCronJobGrantDefinitionGenerationFloor(
          db,
          change.jobId,
        );
        executeSqliteQuerySync(
          db,
          getCronStoreKysely(db)
            .updateTable("cron_jobs")
            .set((eb) => ({
              agent_id: change.agentId,
              job_json: change.definition,
              grant_definition_revision: null,
              grant_definition_generation: engineGreatest(db, [
                eb(eb.fn.coalesce("grant_definition_generation", eb.val(0)), "+", 1),
                eb.val(retainedGenerationFloor),
              ]),
              grant_definition_updated_at: null,
            }))
            .where("store_key", "=", storeKey)
            .where("job_id", "=", change.jobId),
        );
      }
      deferSqlitePostCommitPublication(db, () => noteCronJobsStoreCommit(storeKey));
    },
  });
  return { changed: changes.length, ...backup };
}

export async function repairCronDefaultStoreSelectionForDoctor(
  scope: DoctorCronScope,
  authority: PluginDoctorRepairAuthority,
  selection: Extract<CronStoreSelection, { status: "unresolved" }>,
  storeKey: string,
): Promise<{ backupPath?: string; warnings: string[] }> {
  return await commitCronDoctorRepair(scope, authority, {
    plan: ["default-store", selection, storeKey],
    assertRowsUnchanged(db) {
      if (
        readCronDefaultStoreKeyInDatabase(db) !== undefined ||
        !isDeepStrictEqual(readCronStorePartitionInventoryInDatabase(db), selection.partitions)
      ) {
        throw new Error("Cron partitions changed during selection; rerun openclaw doctor --fix.");
      }
    },
    write(db) {
      selectCronDefaultStoreIdentityInDatabase(db, storeKey);
    },
  });
}

export async function inspectCronJobsForDoctor(
  scope: DoctorCronScope,
): Promise<PluginDoctorCronInventory> {
  const databasePath = resolveOpenClawStateSqlitePath(scope.env);
  if (!existsSync(databasePath)) {
    return { jobs: [] };
  }
  const reused = withMaintenanceOpenClawStateDatabaseReadOnly(
    ({ db }) => inspectCronRowsForDoctor(db),
    databasePath,
  );
  return {
    jobs: reused.reused ? reused.value : await inspectCronJobsReadOnly(scope.env),
  };
}

function definitionEvidence(jobs: readonly PluginDoctorCronJob[]) {
  return jobs.map(({ storeKey, id, sortOrder, definitionJson }) => ({
    storeKey,
    id,
    sortOrder,
    definitionJson,
  }));
}

export async function repairCronJobsForDoctor(
  scope: DoctorCronScope,
  authority: PluginDoctorRepairAuthority,
  inspected: PluginDoctorCronInventory,
  requested: readonly PluginDoctorCronChange[],
): Promise<{ changed: number; backupPath?: string; warnings?: string[] }> {
  authority.assertCurrent();
  const inventory = structuredClone(inspected);
  const changes = structuredClone(requested).filter(
    (change) =>
      change.definition === null || !isDeepStrictEqual(change.job.definition, change.definition),
  );
  if (changes.length === 0) {
    return { changed: 0 };
  }
  const seen = new Set<string>();
  for (const change of changes) {
    const key = JSON.stringify([change.job.storeKey, change.job.id]);
    if (seen.has(key) || !inventory.jobs.some((job) => isDeepStrictEqual(job, change.job))) {
      throw new Error("Cron Doctor repair requires distinct inspected rows.");
    }
    if (change.definition && change.definition.id !== change.job.id) {
      throw new Error("Cron Doctor repair must preserve job IDs.");
    }
    seen.add(key);
  }
  const expected = definitionEvidence(inventory.jobs);
  const backup = await commitCronDoctorRepair(scope, authority, {
    plan: ["jobs", expected, changes],
    assertRowsUnchanged(db) {
      if (!isDeepStrictEqual(definitionEvidence(inspectCronRowsForDoctor(db)), expected)) {
        throw new Error(
          "Cron definitions changed during Doctor repair; inspect again before retrying.",
        );
      }
    },
    write(db) {
      for (const { job, definition } of changes) {
        if (!definition) {
          deleteCronJobRowInDatabase(db, job.storeKey, job.id);
          continue;
        }
        const row = loadCronRows(db, job.storeKey, new Set([job.id]))[0];
        const replacement = row && rowToCronJob(row, definition);
        if (!replacement) {
          throw new Error(`Cron Doctor repair cannot persist job ${job.id}.`);
        }
        upsertCronJobRow(db, job.storeKey, replacement, job.sortOrder, {
          preserveRuntimeState: true,
        });
      }
      for (const storeKey of new Set(changes.map(({ job }) => job.storeKey))) {
        deferSqlitePostCommitPublication(db, () => noteCronJobsStoreCommit(storeKey));
      }
    },
  });
  return { changed: changes.length, ...backup };
}

export async function backupCronStoreForDoctor(
  scope: DoctorCronScope,
  repair: {
    plan: readonly unknown[];
    assertCurrent: () => void;
    assertRowsUnchanged: (db: EngineConnection) => void;
  },
): Promise<{ backupPath?: string; warnings: string[]; manifestPath?: string }> {
  repair.assertCurrent();
  const sourcePath = resolveOpenClawStateSqlitePath(scope.env);
  const input = stateEngineInput();
  if (input) {
    const assertSource = () => {
      repair.assertCurrent();
      const present = withExistingOpenClawStateDatabaseReadOnly(({ db }) => {
        repair.assertRowsUnchanged(db);
        return true;
      }, scope);
      if (!present) {
        throw new Error("Cron state disappeared before the PostgreSQL repair backup.");
      }
    };
    assertSource();
    const backupPath = `${sourcePath}.doctor-cron-${Date.now()}-${randomUUID()}.bak`;
    const config = { database: { engine: "postgres" as const, postgres: input } };
    const before = await fingerprintPostgresBackup(sourcePath, config);
    repair.assertCurrent();
    await capturePostgresBackup({
      sourcePath,
      directory: backupPath,
      profile: "exact",
      config,
      assertCurrent: repair.assertCurrent,
    });
    repair.assertCurrent();
    const after = await fingerprintPostgresBackup(sourcePath, config);
    repair.assertCurrent();
    if (before !== after) {
      throw new Error(`PostgreSQL changed during the cron repair backup: ${backupPath}`);
    }
    assertSource();
    return { backupPath, warnings: [] };
  }
  const { getDoctorMigrationFullBackup } =
    await import("../../../infra/update-doctor-migration-attribution.js");
  const existing = getDoctorMigrationFullBackup(sourcePath);
  if (existing) {
    const { withSqliteReadOnlyInspection } =
      await import("../../../infra/sqlite-maintenance-inspection.js");
    repair.assertCurrent();
    const matches = await withSqliteReadOnlyInspection(existing.path, (db) => {
      try {
        repair.assertRowsUnchanged(db);
        return true;
      } catch {
        return false;
      }
    });
    repair.assertCurrent();
    if (matches) {
      return { backupPath: existing.path, warnings: [] };
    }
  }
  const { backupDoctorSqliteDatabases } = await import("../../doctor-migration-backup.js");
  const backup = await backupDoctorSqliteDatabases({
    env: scope.env,
    databasePaths: [sourcePath],
    pendingDatabasePaths: [sourcePath],
    authority: { assertCurrent: repair.assertCurrent },
    repair: {
      key: createHash("sha256")
        .update(JSON.stringify(["cron", repair.plan]))
        .digest("hex"),
      validate: repair.assertRowsUnchanged,
    },
    requireSnapshots: true,
    backupReason: "pre-cron-repair-backup",
  });
  const backupPath = backup.snapshots?.[0]?.path;
  if (!backupPath) {
    throw new Error("Cron Doctor repair requires a verified shared database backup.");
  }
  return {
    backupPath,
    warnings: backup.warnings,
    ...(backup.manifestPath ? { manifestPath: backup.manifestPath } : {}),
  };
}

export async function completeCronRepairBackup(
  scope: DoctorCronScope,
  backup: { backupPath?: string; manifestPath?: string },
): Promise<string[]> {
  if (!backup.backupPath || !backup.manifestPath) {
    return [];
  }
  try {
    const { completeDoctorMigrationRepairBackup } =
      await import("../../doctor-migration-backup-artifacts.js");
    const { getAgentDatabaseStartupAdmission } =
      await import("../../../state/agent-database-startup.js");
    const { activeGitReleaseLauncherPrefix } = await import("../../../infra/git-release-paths.js");
    const launcherPrefix = activeGitReleaseLauncherPrefix();
    const { getAdmittedUpdateRunId } =
      await import("../../../infra/update-doctor-migration-attribution.js");
    let admittedUpdateRunId: string | undefined = getAdmittedUpdateRunId();
    if (
      !admittedUpdateRunId &&
      (getAgentDatabaseStartupAdmission()?.updateCanary || launcherPrefix)
    ) {
      const { readTrial, resolvePrefix } = await import("../../../update/store.js");
      const trial = await readTrial(launcherPrefix ?? resolvePrefix(scope.env)).catch(() => null);
      admittedUpdateRunId = trial?.phase === "trial" ? trial.runId : undefined;
    }
    completeDoctorMigrationRepairBackup(scope.env, {
      manifestPath: backup.manifestPath,
      archivePath: backup.backupPath,
      admittedUpdateRunId,
    });
    return [];
  } catch (error) {
    return [`Migration backup remains protected; completion registration failed: ${String(error)}`];
  }
}

async function commitCronDoctorRepair(
  scope: DoctorCronScope,
  authority: PluginDoctorRepairAuthority,
  repair: {
    plan: readonly unknown[];
    assertRowsUnchanged: (db: EngineConnection) => void;
    write: (db: EngineConnection) => void;
  },
): Promise<{ backupPath?: string; warnings: string[] }> {
  const backup = await backupCronStoreForDoctor(scope, {
    plan: repair.plan,
    assertCurrent: () => authority.assertCurrent(),
    assertRowsUnchanged: repair.assertRowsUnchanged,
  });
  try {
    authority.assertCurrent();
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        authority.assertOwnedInTransaction(db);
        repair.assertRowsUnchanged(db);
        repair.write(db);
      },
      { env: scope.env },
      { operationLabel: "cron.doctor-repair" },
    );
  } catch (error) {
    throw new Error(
      `Cron Doctor repair failed${backup.backupPath ? `; verified backup retained at ${backup.backupPath}` : ""}: ${String(error)}`,
      { cause: error },
    );
  }
  return {
    backupPath: backup.backupPath,
    warnings: [...backup.warnings, ...(await completeCronRepairBackup(scope, backup))],
  };
}
