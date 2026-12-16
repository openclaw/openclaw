import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { repairSessionLegacyWorkerPrompts } from "./doctor-session-legacy-worker-prompts.js";
import { listDoctorSessionTranscriptTargets } from "./doctor-session-transcript-scan.js";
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
  const transcriptTargets = listDoctorSessionTranscriptTargets({ cfg, env });
  const workerPrompts = await repairSessionLegacyWorkerPrompts({
    cfg,
    env,
    targets: transcriptTargets,
    shouldRepair: false,
  });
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
    {
      id: "session-legacy-worker-prompts",
      pending: workerPrompts.failed ? "work" : workerPrompts.pending,
      databasePaths:
        workerPrompts.pending === "none"
          ? []
          : transcriptTargets.map((target) => target.sqlitePath),
      apply: async () => {
        const result = await repairSessionLegacyWorkerPrompts({
          cfg,
          env,
          targets: transcriptTargets,
          shouldRepair: true,
        });
        if (result.failed) {
          throw new Error([...result.changes, ...result.warnings].join("\n"));
        }
        return result;
      },
    },
  ];
}
