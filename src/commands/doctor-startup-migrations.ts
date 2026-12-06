import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { readCronStoreSelectionForDoctor } from "./doctor/cron/default-store-selection.js";
import { planDreamingCronRetirement } from "./doctor/cron/dreaming-retirement.js";
import { hasLegacyCronStoreRepairWork } from "./doctor/cron/legacy-repair-plan.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "./doctor/cron/legacy-repair.js";

type DoctorStartupMigrationResult = { changes: string[]; warnings: string[] };
export type DoctorStartupMigration = {
  id: string;
  pending: "work" | "none" | "undecidable";
  requiredBeforeServing?: true;
  databasePaths: readonly string[];
  fileTargets?: readonly { path: string; engine: "file" }[];
  apply: () => Promise<DoctorStartupMigrationResult>;
};

export async function planRequiredDreamingStartupMigration(
  env: NodeJS.ProcessEnv,
): Promise<DoctorStartupMigration | undefined> {
  const id = "dreaming-retirement";
  try {
    const plan = await planDreamingCronRetirement(env);
    return plan
      ? {
          id,
          pending: "work",
          requiredBeforeServing: true,
          databasePaths: [plan.databasePath],
          apply: () => plan.apply(),
        }
      : undefined;
  } catch (error) {
    return {
      id,
      pending: "work",
      requiredBeforeServing: true,
      databasePaths: [],
      apply: async () => {
        throw error;
      },
    };
  }
}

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
  return [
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
