import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import { resolveAggregateSqliteInspectionTimeoutMs } from "./sqlite-readonly-worker.js";
import { readUpdateStateDatabaseSizes } from "./update-candidate-state.sizes.js";
import { UPDATE_RUNNER_TIMEOUT_MS } from "./update-run-timeouts.js";

const FINALIZE_PROCESS_STEP_BUDGET_MULTIPLIER = 6;

export async function resolveUpdateFinalizationTimeoutMs(
  perStepTimeoutMs?: number,
  options: {
    env?: NodeJS.ProcessEnv;
    databases?: readonly { path: string }[];
    pluginCount?: number;
    nodeRunner?: string;
  } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const files = new Set([
    resolveOpenClawStateSqlitePath(env),
    ...(options.databases ?? []).map((database) => database.path),
  ]);
  const stateBudgetMs = resolveAggregateSqliteInspectionTimeoutMs(
    "update activation",
    await readUpdateStateDatabaseSizes([...files], {
      nodeRunner: options.nodeRunner ?? process.execPath,
      sourceEnv: env,
      stagingRoot: resolvePrivateSqliteSnapshotStagingRoot(env),
      timeoutMs: perStepTimeoutMs,
    }),
  );
  return (
    Math.max(
      perStepTimeoutMs ?? resolveTimeoutMs("infra.update-runner", UPDATE_RUNNER_TIMEOUT_MS),
      stateBudgetMs,
    ) *
    (FINALIZE_PROCESS_STEP_BUDGET_MULTIPLIER + (options.pluginCount ?? 0))
  );
}
