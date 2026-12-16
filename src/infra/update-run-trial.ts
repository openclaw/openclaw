import { redactSensitiveText } from "../logging/redact.js";
import type { Trial } from "../update/store.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "./update-run-write.async.js";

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
  const downtimeMs =
    typeof outcome.downtimeMs === "number" &&
    Number.isSafeInteger(outcome.downtimeMs) &&
    outcome.downtimeMs >= 0
      ? outcome.downtimeMs
      : undefined;
  const restartedAtMs = downtimeMs === undefined ? undefined : outcome.at - downtimeMs;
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
  if (restartedAtMs !== undefined) {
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
