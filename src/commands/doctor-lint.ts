import { resolveStateDir } from "../config/paths.js";
import { resolveUpdateRehearsalRoot } from "../infra/update-rehearsal-paths.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { inspectPendingHistoricalUpgradePlanHold } from "../state/state-upgrade-replay.js";
import type { DoctorLintCliOptions } from "./doctor-lint-options.js";

export async function runDoctorLintCli(
  runtime: RuntimeEnv,
  opts: DoctorLintCliOptions,
): Promise<number> {
  const historicalHold = inspectPendingHistoricalUpgradePlanHold(resolveStateDir(process.env));
  if (historicalHold) {
    throw new Error(historicalHold);
  }
  const { preparePostgresPoolForUpdate } = await import("../infra/postgres-sync/pool.js");
  await preparePostgresPoolForUpdate("openclaw doctor --fix");
  if (runtime === defaultRuntime && opts.json && resolveUpdateRehearsalRoot(process.env)) {
    const { hasCliProcessScope } = await import("../cli/runtime-cleanup-scope.js");
    if (hasCliProcessScope()) {
      const { runUpdateDoctorLintProcess } = await import("./doctor-lint-process.js");
      const { resolveDoctorUpdateBudget } = await import("../flows/doctor-update-budget.js");
      const budget = await resolveDoctorUpdateBudget({ cfg: {}, env: process.env });
      return runUpdateDoctorLintProcess(opts, budget);
    }
  }
  const { runDoctorLintCliInProcess } = await import("./doctor-lint-runner.js");
  return runDoctorLintCliInProcess(runtime, opts);
}
