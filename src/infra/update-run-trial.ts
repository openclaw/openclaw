import { attachSharedWorkspaceProgressReporter } from "../agents/sandbox/shared-workspace-progress.js";
import { wakeUpdateRunWatcher } from "../gateway/update-run-watcher.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  formatSandboxWorkspacePreparation,
  SANDBOX_WORKSPACE_PREPARATION_NOTICE,
  SANDBOX_WORKSPACE_PREPARATION_STEP,
  type SandboxWorkspacePreparation,
} from "../shared/sandbox-workspace-preparation.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.types.js";
import { readTrial, resolvePrefix, type Trial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { retryAsync } from "./retry.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import { UPDATE_RESTART_WAIT_STEP, type UpdateRunRecord } from "./update-run-record.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "./update-run-write.async.js";

export async function recordUpdateRestartFence(
  explicitRunId: string | undefined,
  fenceAtMs: number,
): Promise<void> {
  let runId = explicitRunId;
  if (runId === undefined) {
    const trial = await readTrial().catch(() => null);
    if (trial?.phase !== "pending" || !trial.runId || trial.createdAt > fenceAtMs) {
      return;
    }
    runId = trial.runId;
  }
  await recordUpdateRunStepAsync(runId, {
    step: UPDATE_RESTART_WAIT_STEP,
    status: "completed",
    endedAtMs: Math.round(fenceAtMs),
  }).catch(() => undefined);
}

export async function settleTrialHistory(
  trial: Trial | null,
  verification?: UpdateRunRecord["verification"],
  env = process.env,
): Promise<UpdateRunRecord | undefined> {
  if (!trial?.outcome) {
    return undefined;
  }
  const record = await getUpdateRunAsync(trial.runId, { env });
  if (record && verification?.coreReady && trial.outcome.status === "succeeded") {
    try {
      const context = captureOpenClawStateWorkerContext({ env });
      const captured = { ...trial, reported: trial.reported && record.verification.coreReady };
      attachSharedWorkspaceProgressReporter(context, (hasWork) =>
        createSandboxWorkspaceUpdateReporter(context, captured, hasWork),
      );
    } catch (error) {
      createSubsystemLogger("gateway/update-run").warn(
        `Could not attach sandbox workspace progress: ${String(error)}`,
      );
    }
  }
  if (record?.status !== "running") {
    if (record && verification) {
      return recordUpdateRunVerificationAsync(trial.runId, verification, { env });
    }
    return record;
  }
  const outcome = trial.outcome;
  const succeeded = outcome.status === "succeeded";
  // Older Gateways record no restart fence; fall back to the launcher's measurement.
  const fenceAtMs = record.steps.find((step) => step.step === UPDATE_RESTART_WAIT_STEP)?.endedAtMs;
  const downtimeMs =
    typeof outcome.downtimeMs === "number" &&
    Number.isSafeInteger(outcome.downtimeMs) &&
    outcome.downtimeMs >= 0
      ? outcome.downtimeMs
      : undefined;
  const restartedAtMs =
    fenceAtMs !== undefined && fenceAtMs <= outcome.at
      ? fenceAtMs
      : downtimeMs === undefined
        ? undefined
        : outcome.at - downtimeMs;
  await recordUpdateRunPhaseAsync(
    trial.runId,
    "restarting",
    {
      step: {
        step: "restarting",
        status: "completed",
        startedAtMs: restartedAtMs,
        endedAtMs: outcome.at,
      },
    },
    { env },
  );
  if (restartedAtMs !== undefined && (fenceAtMs === undefined || record.phase === "activating")) {
    await recordUpdateRunStepAsync(
      trial.runId,
      { step: "activating", status: "completed", endedAtMs: restartedAtMs },
      { env },
    );
  }
  if (!succeeded && outcome.stderrTail) {
    const stderrTail = redactSensitiveText(outcome.stderrTail, { mode: "tools" });
    await recordUpdateRunStepAsync(
      trial.runId,
      {
        step: "diagnostic:startup",
        status: "completed",
        detail: stderrTail,
        stderrTail,
      },
      { env },
    );
  }
  await recordUpdateRunVerificationAsync(
    trial.runId,
    {
      ...verification,
      ...(!succeeded
        ? {
            rollbackOutcome: {
              status: "succeeded" as const,
              reason: outcome.reason ?? "new build failed to start",
            },
          }
        : {}),
    },
    { env, ...(!verification ? { onlyIfRunning: true as const } : {}) },
  );
  return finishUpdateRunAsync(
    trial.runId,
    {
      status: succeeded ? "succeeded" : "failed",
      confirmedAtMs: succeeded ? outcome.at : undefined,
      after: succeeded
        ? {
            version: verification?.runningVersion ?? trial.version,
            buildId: verification?.runningBuildId ?? outcome.buildId ?? trial.buildId,
          }
        : undefined,
      reason: succeeded
        ? undefined
        : [
            outcome.reason ?? "The new version did not start",
            verification?.runningVersion
              ? `v${verification.runningVersion} is still running`
              : "the previous release was restored",
          ].join("; "),
      ...(succeeded && downtimeMs !== undefined ? { downtimeMs } : {}),
      ...(!succeeded ? { diagnostics: { failure: { step: "activated-gateway-startup" } } } : {}),
    },
    { env },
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
