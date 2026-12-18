import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import {
  formatSandboxWorkspacePreparation,
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  SANDBOX_WORKSPACE_PREPARATION_STEP,
  type SandboxWorkspacePreparation,
} from "../shared/sandbox-workspace-preparation.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { readTrial, resolvePrefix } from "./store.js";

export async function createSandboxWorkspaceUpdateReporter(context: OpenClawStateWorkerContext) {
  const trial = await readTrial(resolvePrefix(context.environment));
  if (
    !trial ||
    !["trial", "committed"].includes(trial.phase) ||
    trial.version !== VERSION ||
    (trial.buildId && trial.buildId !== resolveRuntimeServiceBuildId())
  ) {
    return undefined;
  }
  const options = { context, env: context.environment, path: context.admission.databasePath };
  const run = await getUpdateRunAsync(trial.runId, options);
  if (!run) {
    return undefined;
  }
  const previous = run.steps.find((step) => step.step === SANDBOX_WORKSPACE_PREPARATION_STEP);
  if (previous?.status === "completed" || (trial.reported && !previous)) {
    return undefined;
  }
  let startedAtMs = previous?.startedAtMs;
  let finished = false;
  return async (status: SandboxWorkspacePreparation) => {
    if (finished || (!startedAtMs && status.state === "completed")) {
      return;
    }
    startedAtMs ??= Date.now();
    await recordUpdateRunStepAsync(
      trial.runId,
      {
        step: SANDBOX_WORKSPACE_PREPARATION_STEP,
        status:
          status.state === "completed"
            ? "completed"
            : status.state === "pending"
              ? "pending"
              : "in_progress",
        startedAtMs,
        ...(status.state === "completed" ? { endedAtMs: Date.now() } : {}),
        detail: `${SANDBOX_WORKSPACE_PREPARATION_NOTICE}\n${formatSandboxWorkspacePreparation(status)}`,
      },
      options,
    );
    finished = status.state === "completed";
    wakeUpdateRunWatcher(trial.runId);
  };
}
