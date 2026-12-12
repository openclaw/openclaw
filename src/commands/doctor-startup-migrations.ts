import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { classifyDreamingCronJob } from "../cron/retired-dreaming.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { readCronStoreSelectionForDoctor } from "./doctor/cron/default-store-selection.js";
import { hasLegacyCronStoreRepairWork } from "./doctor/cron/legacy-repair-plan.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "./doctor/cron/legacy-repair.js";
import { inspectCronJobsForDoctor, repairCronJobsForDoctor } from "./doctor/cron/store-repair.js";

type DoctorStartupMigrationResult = { changes: string[]; warnings: string[] };
export type DoctorStartupMigration = {
  id: string;
  pending: "work" | "none" | "undecidable";
  databasePaths: readonly string[];
  fileTargets?: readonly { path: string; engine: "file" }[];
  apply: () => Promise<DoctorStartupMigrationResult>;
};

/** Prepare the existing Doctor data owners; the caller owns backup and rollback. */
export async function planDoctorStartupMigrations(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<readonly DoctorStartupMigration[]> {
  const { cfg, env } = params;
  if (resolveStateDir(env) !== resolveStateDir(process.env)) {
    return ["cron-payloads"].map((id): DoctorStartupMigration => ({
      id,
      pending: "undecidable",
      databasePaths: [],
      apply: async () => ({
        changes: [],
        warnings: [`${id}: run openclaw doctor --fix in the selected state environment.`],
      }),
    }));
  }
  const databasePath = resolveOpenClawStateSqlitePath(env);
  const selection = await readCronStoreSelectionForDoctor(cfg, env);
  const storePath = selection.status === "ready" ? selection.storePath : undefined;
  const payloadWarning = selection.status !== "ready" ? selection.message : undefined;
  const state = payloadWarning
    ? null
    : await loadLegacyCronRepairState({ cfg, env, storePath, readOnly: true });
  const payloadPending = payloadWarning
    ? "undecidable"
    : state &&
        (await hasLegacyCronStoreRepairWork({ cfg, state, recoverQuarantinedScheduleJobs: true }))
      ? "work"
      : "none";
  const inventory = await inspectCronJobsForDoctor({ env });
  const retired = inventory.jobs.filter((job) => {
    const kind = job.definition && classifyDreamingCronJob(job.definition);
    return kind && kind !== "ambiguous";
  });
  return [
    {
      id: "retired-dreaming-jobs",
      pending: retired.length ? "work" : "none",
      databasePaths: retired.length ? [databasePath] : [],
      apply: async () => {
        const maintenance = getOpenClawDatabaseMaintenanceScope();
        if (!maintenance?.ownsSchemaMaintenance) {
          throw new Error("Dreaming retirement requires Doctor maintenance.");
        }
        const assertCurrent = () => maintenance.assertDatabaseAccess(databasePath);
        const result = await repairCronJobsForDoctor(
          { env },
          { assertCurrent, assertOwnedInTransaction: assertCurrent },
          inventory,
          retired.map((job) => ({ job, definition: null })),
        );
        return {
          changes: result.changed
            ? [`Retired ${result.changed} Dreaming-owned jobs. Backup: ${result.backupPath}.`]
            : [],
          warnings: result.warnings ?? [],
        };
      },
    },
    {
      id: "cron-payloads",
      pending: payloadPending,
      databasePaths: payloadPending === "work" ? [databasePath] : [],
      fileTargets: state?.legacyQuarantine
        ? [{ path: state.legacyQuarantine.path, engine: "file" }]
        : [],
      apply: async () => {
        if (payloadWarning) {
          return { changes: [], warnings: [`cron-payloads: ${payloadWarning}`] };
        }
        const current = await loadLegacyCronRepairState({
          cfg,
          env,
          storePath,
          readOnly: true,
        });
        return current
          ? applyLegacyCronStoreRepair({
              cfg,
              state: current,
              recoverQuarantinedScheduleJobs: true,
            })
          : { changes: [], warnings: [] };
      },
    },
  ];
}
