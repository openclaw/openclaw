import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { resolveNativeSharedAuthStorePath } from "../agents/auth-profiles/path-resolve.native.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import {
  closeAuthProfileReadPool,
  resolveAuthProfileDatabasePath,
} from "../agents/auth-profiles/sqlite.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cronInferenceMigrationPayload } from "../cron/inference-binding.js";
import { normalizeCronJobCreate } from "../cron/normalize.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import {
  createScopedMigrationSnapshot,
  restoreScopedMigrationSnapshot,
} from "../infra/sqlite-migration-scoped-snapshot.js";
import type { PluginDoctorCronChange } from "../plugins/doctor-contract-module.js";
import { agentEngineInput } from "../state/openclaw-agent-db-engine.js";
import { closeOpenClawAgentDatabaseByPathAsync } from "../state/openclaw-agent-db.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { stateEngineInput } from "../state/openclaw-state-db-engine-input.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { listAuthProfileRepairCandidates } from "./doctor-auth-legacy-paths.js";
import { doctorMigrationBackupPath } from "./doctor-migration-backup-names.js";
import { maybeRepairCronInferenceBindings } from "./doctor/cron/inference-binding-migration.js";
import { normalizeStoredCronJobs } from "./doctor/cron/store-migration.js";
import { inspectCronJobsForDoctor, repairCronJobsForDoctor } from "./doctor/cron/store-repair.js";

export type DoctorStartupMigrationResult = { changes: string[]; warnings: string[] };

export type DoctorStartupMigration = {
  id: string;
  pending: "work" | "none" | "undecidable";
  databasePaths: readonly string[];
  apply: () => Promise<DoctorStartupMigrationResult>;
};

/**
 * Prepare every data owner before startup publishes its restore manifest. Config and
 * heartbeat cutover remain with the include-aware automatic config repair owner.
 * This list never loads full Doctor, converges packages, or runs health checks.
 */
export async function planDoctorStartupMigrations(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<readonly DoctorStartupMigration[]> {
  const { cfg, env } = params;
  const databasePath = resolveOpenClawStateSqlitePath(env);
  const inventory = await inspectCronJobsForDoctor({ env });
  const payloadChanges: PluginDoctorCronChange[] = [];
  const payloadDescriptions: string[] = [];
  const payloadWarnings: string[] = [];
  let inferencePending = false;
  for (const job of inventory.jobs) {
    if (
      !job.definition ||
      job.invalidReason === "invalid-state-json" ||
      job.invalidReason === "declaration-key-mismatch"
    ) {
      payloadWarnings.push(
        `cron-payloads: automation ${job.id} has an invalid stored definition or state; run openclaw doctor --fix.`,
      );
      continue;
    }
    const definition = structuredClone(job.definition);
    // Normalization also serves the legacy file importer, which includes runtime
    // state. Do not add that projection to a canonical stored definition.
    const hadState = Object.hasOwn(definition, "state");
    const normalized = normalizeStoredCronJobs([definition]);
    if (!hadState) {
      delete definition.state;
    }
    if (
      definition.id !== job.id ||
      normalized.removedJobs.length > 0 ||
      normalized.unsupportedDeliveryModeJobs.length > 0 ||
      normalized.unsupportedLegacyTriggerScriptJobs.length > 0 ||
      normalized.invalidScheduledToolPolicyJobs.length > 0 ||
      normalized.legacyScheduledToolPolicyJobs.length > 0
    ) {
      // Startup must not choose a delivery/tool policy or quarantine an invalid row.
      payloadWarnings.push(
        `cron-payloads: automation ${job.id} migration needs your choice; run openclaw doctor --fix.`,
      );
      continue;
    }
    if (!isDeepStrictEqual(definition, job.definition)) {
      for (const id of normalized.pausedUnprovenHumanOwnerJobs) {
        payloadDescriptions.push(
          `Paused automation ${id}: its legacy creator does not identify a human owner.`,
        );
      }
      payloadChanges.push({ job, definition });
    }
    if (
      definition.inferenceBinding === undefined &&
      definition.runtimeAuthority === undefined &&
      !definition.runtimeAuthorityRecoveryRequired
    ) {
      const candidate = normalizeCronJobCreate(definition);
      inferencePending ||=
        candidate !== null && cronInferenceMigrationPayload(candidate) !== undefined;
    }
  }
  const payloadPending =
    payloadChanges.length > 0 ? "work" : payloadWarnings.length > 0 ? "undecidable" : "none";
  // Capturing an inference authorization can enroll its credential lifetime in
  // either the shared or agent-local auth store before the cron transaction.
  const inferencePaths = inferencePending
    ? [
        ...new Set([
          databasePath,
          resolveNativeSharedAuthStorePath(env),
          ...listAuthProfileRepairCandidates(cfg, env).flatMap(({ agentDir }) =>
            agentDir ? [resolveAuthProfileDatabasePath(agentDir)] : [],
          ),
        ]),
      ]
    : [];
  return [
    {
      id: "cron-payloads",
      pending: payloadPending,
      databasePaths: payloadPending === "work" ? [databasePath] : [],
      apply: async () => {
        if (payloadChanges.length === 0) {
          return { changes: [], warnings: payloadWarnings };
        }
        const maintenance = getOpenClawDatabaseMaintenanceScope();
        if (!maintenance?.ownsSchemaMaintenance) {
          throw new Error("Startup cron migration requires exclusive maintenance ownership");
        }
        const assertCurrent = () => maintenance.assertDatabaseAccess(databasePath);
        const result = await repairCronJobsForDoctor(
          { env },
          { assertCurrent, assertOwnedInTransaction: assertCurrent },
          inventory,
          payloadChanges,
        );
        return {
          changes:
            result.changed > 0
              ? [
                  `Migrated ${result.changed} stored automation definition(s).`,
                  ...payloadDescriptions,
                ]
              : [],
          warnings: [...payloadWarnings, ...(result.warnings ?? [])],
        };
      },
    },
    {
      id: "cron-inference-bindings",
      pending: inferencePending ? "work" : "none",
      databasePaths: inferencePaths,
      // Account selection is deliberately deferred to the existing offline owner:
      // planning reads definitions only, never catalogs, credentials, or the network.
      apply: async () => {
        if (!inferencePending) {
          return { changes: [], warnings: [] };
        }
        const maintenance = getOpenClawDatabaseMaintenanceScope();
        if (!maintenance?.ownsSchemaMaintenance) {
          throw new Error("Startup inference migration requires exclusive maintenance ownership");
        }
        if (stateEngineInput() || agentEngineInput()) {
          // PostgreSQL keeps the existing inference owner's transaction/backup
          // behavior. A scoped SQLite archive cannot restore server namespaces.
          const result = await maybeRepairCronInferenceBindings({ cfg, env, shouldRepair: true });
          return {
            changes: result.changes,
            warnings: result.warnings.map((warning) => `cron-inference-bindings: ${warning}`),
          };
        }
        const preimages: Array<{ sourcePath: string; backupPath: string | null }> = [];
        // These fresh scopes are captured AFTER the payload owner. Restoring the
        // trial's full image here would incorrectly undo that earlier success.
        for (const sourcePath of inferencePaths) {
          maintenance.assertDatabaseAccess(sourcePath);
          if (!existsSync(sourcePath)) {
            preimages.push({ sourcePath, backupPath: null });
            continue;
          }
          const backup = await createScopedMigrationSnapshot({
            sourcePath,
            targetPath: doctorMigrationBackupPath(sourcePath, randomUUID(), "scoped"),
            tables:
              sourcePath === databasePath
                ? [
                    "cron_jobs",
                    "config_machine_state",
                    "operator_approval_standing_grants",
                    // First-use enrollment may create an agent database.
                    "agent_databases",
                  ]
                : ["auth_profile_store"],
            beforePublish: () => maintenance.assertDatabaseAccess(sourcePath),
          });
          preimages.push({ sourcePath, backupPath: backup.path });
        }
        let failure: unknown;
        try {
          return await maybeRepairCronInferenceBindings({ cfg, env, shouldRepair: true });
        } catch (error) {
          failure = error;
        }
        const failures = [failure];
        const warnings = [`cron-inference-bindings: ${formatErrorMessage(failure)}`];
        closeAuthProfileReadPool();
        try {
          await closeOpenClawStateDatabaseAsync();
        } catch (error) {
          failures.push(error);
          warnings.push(
            `cron-inference-bindings: could not close shared state: ${formatErrorMessage(error)}`,
          );
        }
        for (const { sourcePath, backupPath } of preimages.reverse()) {
          try {
            maintenance.assertDatabaseAccess(sourcePath);
            await closeOpenClawAgentDatabaseByPathAsync(sourcePath);
            if (backupPath) {
              restoreScopedMigrationSnapshot({
                sourcePath,
                backupPath,
                assertCurrent: () => maintenance.assertDatabaseAccess(sourcePath),
              });
            } else {
              for (const filePath of resolveSqliteDatabaseFilePaths(sourcePath)) {
                await rm(filePath, { force: true });
              }
            }
          } catch (error) {
            failures.push(error);
            warnings.push(
              `cron-inference-bindings: could not restore ${sourcePath}: ${formatErrorMessage(error)}. Keep its migration backup and run openclaw doctor --fix.`,
            );
          }
        }
        clearRuntimeAuthProfileStoreSnapshots();
        throw new AggregateError(failures, warnings.join("\n"));
      },
    },
  ];
}
