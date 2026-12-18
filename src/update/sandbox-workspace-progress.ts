import { attachSharedWorkspaceProgressReporter } from "../agents/sandbox/shared-workspace-progress.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { retryAsync } from "../infra/retry.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import {
  formatSandboxWorkspacePreparation,
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  SANDBOX_WORKSPACE_PREPARATION_STEP,
  type SandboxWorkspacePreparation,
} from "../shared/sandbox-workspace-preparation.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { readTrial, resolvePrefix, type Trial } from "./store.js";

export function attachSandboxWorkspaceUpdateTrial(trial: Trial) {
  const context = captureOpenClawStateWorkerContext();
  const captured = { ...trial };
  attachSharedWorkspaceProgressReporter(context, (hasWork) =>
    createSandboxWorkspaceUpdateReporter(context, captured, hasWork),
  );
}

export async function createSandboxWorkspaceUpdateReporter(
  context: OpenClawStateWorkerContext,
  captured?: Trial,
  includeCompleted = false,
) {
  const trial = captured ?? (await readTrial(resolvePrefix(context.environment)));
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
    if (finished) {
      return;
    }
    if (!startedAtMs && status.state === "completed" && !includeCompleted) {
      finished = true;
      return;
    }
    startedAtMs ??= Date.now();
    const skipped = new Error("Sandbox workspace preparation history was not recorded");
    await retryAsync(
      async () => {
        const recorded = await recordUpdateRunStepAsync(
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
        if (!recorded) {
          throw skipped;
        }
      },
      {
        attempts: 3,
        minDelayMs: 250,
        maxDelayMs: 1_000,
        jitter: 0,
        shouldRetry: (error) => status.state === "completed" && error === skipped,
      },
    );
    finished = status.state === "completed";
    wakeUpdateRunWatcher(trial.runId);
  };
}
