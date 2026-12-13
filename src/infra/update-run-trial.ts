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

/** A saved trial proves its historical outcome; only readiness supplies live verification. */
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
    // Preparation can finish history before this Gateway reaches readiness.
    // Preserve that outcome while recording the serving process's own observation.
    if (record && verification) {
      return recordUpdateRunVerificationAsync(trial.runId, verification, { env });
    }
    return record;
  }
  const outcome = trial.outcome;
  const succeeded = outcome.status === "succeeded";
  // The trial file is read from disk; a malformed mark must not refuse the outcome.
  const downtimeMs =
    typeof outcome.downtimeMs === "number" &&
    Number.isSafeInteger(outcome.downtimeMs) &&
    outcome.downtimeMs >= 0
      ? outcome.downtimeMs
      : undefined;
  // The launcher restarted the Gateway for this trial, whatever its outcome. Its marks place
  // the restart from the old Gateway's exit to the new one's ready; settlement can come later.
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
    // Live readiness remains valid if preparation finishes the row during this call.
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
      // The launcher rolled back a release that did not start in time; automatic updates pause on it.
      ...(!succeeded ? { diagnostics: { failure: { step: "activated-gateway-startup" } } } : {}),
    },
    { env },
  );
}
