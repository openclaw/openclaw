import { resolveNativeSharedAuthStorePath } from "../agents/auth-profiles/path-resolve.native.js";
import { resolveAuthProfileDatabasePath } from "../agents/auth-profiles/sqlite.js";
import { resolveStateDir } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { cronInferenceMigrationPayload } from "../cron/inference-binding.js";
import { normalizeCronJobCreate } from "../cron/normalize.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { listAuthProfileRepairCandidates } from "./doctor-auth-legacy-paths.js";
import { readCronStoreSelectionForDoctor } from "./doctor/cron/default-store-selection.js";
import { maybeRepairCronInferenceBindings } from "./doctor/cron/inference-binding-migration.js";
import { hasLegacyCronStoreRepairWork } from "./doctor/cron/legacy-repair-plan.js";
import {
  applyLegacyCronStoreRepair,
  loadLegacyCronRepairState,
} from "./doctor/cron/legacy-repair.js";
import { inspectCronJobsForDoctor } from "./doctor/cron/store-repair.js";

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
    return ["cron-payloads", "cron-inference-bindings"].map((id): DoctorStartupMigration => ({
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
  // Payload recovery can make previously quarantined jobs eligible for binding.
  const inferencePending =
    payloadPending === "work" ||
    inventory.jobs.some(({ definition, invalidReason }) => {
      if (
        !definition ||
        invalidReason ||
        definition.inferenceBinding !== undefined ||
        definition.runtimeAuthority !== undefined ||
        definition.runtimeAuthorityRecoveryRequired
      ) {
        return false;
      }
      try {
        const job = normalizeCronJobCreate(definition);
        return job && cronInferenceMigrationPayload(job);
      } catch {
        // Keep the repair owner's per-job warning for malformed legacy input.
        return true;
      }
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
      id: "cron-inference-bindings",
      pending: inferencePending ? "work" : "none",
      databasePaths: inferencePending
        ? [
            ...new Set([
              databasePath,
              resolveNativeSharedAuthStorePath(env),
              ...listAuthProfileRepairCandidates(cfg, env).flatMap(({ agentDir }) =>
                agentDir ? [resolveAuthProfileDatabasePath(agentDir)] : [],
              ),
            ]),
          ]
        : [],
      apply: () => maybeRepairCronInferenceBindings({ cfg, env, shouldRepair: true }),
    },
  ];
}
