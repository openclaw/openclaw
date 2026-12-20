import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { readCronStoreSelectionForDoctor } from "./doctor/cron/default-store-selection.js";
import { hasLegacyCronStoreRepairWork } from "./doctor/cron/legacy-repair-plan.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "./doctor/cron/legacy-repair.js";

type DoctorStartupMigrationResult = { changes: string[]; warnings: string[] };
export type DoctorStartupMigration = {
  id: string;
  pending: "work" | "none" | "undecidable";
  databasePaths: readonly string[];
  fileTargets?: readonly { path: string; engine: "file" }[];
  prepareBackup?: () => Promise<DoctorStartupMigrationResult>;
  apply: () => Promise<DoctorStartupMigrationResult>;
};

export async function planDoctorStartupMigrations(params: {
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<readonly DoctorStartupMigration[]> {
  const { cfg, env } = params;
  if (resolveStateDir(env) !== resolveStateDir(process.env)) {
    return ["cron-payloads", "session-legacy-worker-prompts"].map((id): DoctorStartupMigration => ({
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
  const failedMigration = (id: string, error: unknown): DoctorStartupMigration => ({
    id,
    pending: "work",
    databasePaths: [],
    apply: async () => {
      throw error;
    },
  });
  let memory: DoctorStartupMigration | undefined;
  try {
    const { planRetiredMemoryStartup } = await import("./doctor-retired-memory.js");
    memory = await planRetiredMemoryStartup(cfg, env);
  } catch (error) {
    memory = failedMigration("retired-memory-state", error);
  }
  let workerPrompts: DoctorStartupMigration;
  try {
    const { planLegacyWorkerPrompts } = await import("./doctor-session-legacy-worker-prompts.js");
    workerPrompts = await planLegacyWorkerPrompts(params);
  } catch (error) {
    workerPrompts = failedMigration("session-legacy-worker-prompts", error);
  }
  const workspace = memory;
  let deferred: DoctorStartupMigration | undefined;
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
        if (!current) {
          return { changes: [], warnings: [] };
        }
        let backup: DoctorStartupMigrationResult | undefined;
        try {
          backup = await workspace?.prepareBackup?.();
        } catch (error) {
          deferred = failedMigration("retired-memory-state", error);
        }
        const result = await applyLegacyCronStoreRepair({
          cfg,
          state: current,
          recoverQuarantinedScheduleJobs: true,
        });
        return {
          changes: [...(backup?.changes ?? []), ...result.changes],
          warnings: result.warnings,
        };
      },
    },
    ...(workspace ? [{ ...workspace, apply: () => (deferred ?? workspace).apply() }] : []),
    workerPrompts,
  ];
}
