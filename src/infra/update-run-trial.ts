import { redactSensitiveText } from "../logging/redact.js";
import { LAUNCHER_NODE_UNAVAILABLE } from "../shared/update-outcome.js";
import { acquireUpdateLock, readTrial, removeTrial, type Trial } from "../update/store.js";
import { formatErrorMessage } from "./errors.js";
import { getUpdateRunAsync } from "./update-run-reader.js";
import { UPDATE_RESTART_WAIT_STEP, type UpdateRunRecord } from "./update-run-record.js";
import {
  finishUpdateRunAsync,
  recordUpdateRunPhaseAsync,
  recordUpdateRunStepAsync,
  recordUpdateRunVerificationAsync,
} from "./update-run-write.async.js";

export async function settleRefusedUpdateRestart(code: string | undefined, run?: UpdateRunRecord) {
  if (code !== LAUNCHER_NODE_UNAVAILABLE.reason) {
    throw new Error("The Gateway refused to restart into the prepared release.");
  }
  const { reason, message } = LAUNCHER_NODE_UNAVAILABLE;
  if (run?.status !== "running") {
    // Plugin-only maintenance already finished. Report the restart separately from its receipt.
    const nextAction =
      "Plugin changes were saved. The Gateway launcher can no longer run Node.js. Restart the Gateway with the current Node.js.";
    if (!run) {
      throw new Error(nextAction);
    }
    return { ...run, origin: { ...run.origin, nextAction } };
  }
  // The Gateway may also have lost its state workers. The preparing CLI still has a working Node.
  const { runId } = run;
  let release: (() => Promise<void>) | undefined;
  let disarming = false;
  try {
    const lock = await acquireUpdateLock({ runId, deadlineMs: 10_000 });
    if (!lock.acquired) {
      throw new Error("Another update holds the lock.");
    }
    release = lock.release;
    const assertPending = async () => {
      const trial = await readTrial();
      if (trial?.phase !== "pending" || trial.runId !== runId) {
        throw new Error("The pending update changed.");
      }
    };
    await assertPending();
    // Startup and retry both merge interrupted outcomes. Clear staged fields before disarming.
    // Leave the SHA unknown until either cancellation or activation is confirmed.
    await recordUpdateRunPhaseAsync(runId, "activating", {
      after: { version: null, buildId: null, ...run.before, sha: null },
    });
    // The launcher can start a trial while the CLI waits for SQLite.
    await assertPending();
    disarming = true;
    await removeTrial();
    return await finishUpdateRunAsync(runId, {
      status: "failed",
      reason,
      nextAction: message,
      after: run.before,
    });
  } catch (error) {
    if (disarming && (await readTrial()) === null) {
      // With no trial left, Gateway startup needs the dead CLI's lock to settle an interrupted run.
      release = undefined;
      throw new Error(
        `The Gateway stayed online. Restart the Gateway with the current Node.js, then check \`openclaw update status\` before retrying. ${formatErrorMessage(error)}`,
        { cause: error },
      );
    }
    throw new Error(
      `The Gateway stayed online. A prepared update may still activate on restart. Check \`openclaw update status\` before restarting with the current Node.js. ${formatErrorMessage(error)}`,
      { cause: error },
    );
  } finally {
    await release?.();
  }
}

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
  if (record?.status !== "running") {
    if (record && verification) {
      return recordUpdateRunVerificationAsync(trial.runId, verification, { env });
    }
    return record;
  }
  const outcome = trial.outcome;
  const succeeded = outcome.status === "succeeded";
  // A retained Git trial can still commit after a refusal cleared the staged SHA.
  const gitSha = record.target.kind === "git" ? record.target.sha : undefined;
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
      after: succeeded
        ? {
            version: verification?.runningVersion ?? trial.version,
            buildId: verification?.runningBuildId ?? outcome.buildId ?? trial.buildId,
            ...(gitSha && record.after.sha === null ? { sha: gitSha } : {}),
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
