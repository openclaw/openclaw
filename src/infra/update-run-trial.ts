import { redactSensitiveText } from "../logging/redact.js";
import type { Trial } from "../update/store.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import {
  isInvertedUpdateRestartWait,
  UPDATE_RESTART_WAIT_STEP,
  type UpdateRunRecord,
} from "./update-run-record.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "./update-run-write.async.js";

export async function recordUpdateRestartFence(runId: string, fenceAtMs: number): Promise<void> {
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
  if (record?.status !== "running") {
    if (record && verification) {
      return recordUpdateRunVerificationAsync(trial.runId, verification, { env });
    }
    return record;
  }
  const outcome = trial.outcome;
  const succeeded = outcome.status === "succeeded";
  // Older Gateways record no restart fence; fall back to the launcher's measurement.
  const wait = record.steps.find((step) => step.step === UPDATE_RESTART_WAIT_STEP);
  const invertedWait = isInvertedUpdateRestartWait(wait);
  const fenceAtMs = invertedWait ? undefined : wait?.endedAtMs;
  const activationEndedAtMs = invertedWait
    ? record.steps.find((step) => step.step === "activating")?.endedAtMs
    : undefined;
  const downtimeMs =
    typeof outcome.downtimeMs === "number" &&
    Number.isSafeInteger(outcome.downtimeMs) &&
    outcome.downtimeMs >= 0
      ? outcome.downtimeMs
      : undefined;
  const launcherStart = downtimeMs === undefined ? undefined : outcome.at - downtimeMs;
  const measuredStart =
    fenceAtMs !== undefined && fenceAtMs <= outcome.at ? fenceAtMs : launcherStart;
  const restartedAtMs =
    measuredStart === undefined ||
    (activationEndedAtMs !== undefined && activationEndedAtMs > outcome.at)
      ? undefined
      : Math.max(measuredStart, activationEndedAtMs ?? measuredStart);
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
  if (restartedAtMs !== undefined && fenceAtMs === undefined && activationEndedAtMs === undefined) {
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
