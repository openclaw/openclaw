import { getRuntimeConfig } from "../config/io.js";
import {
  captureDeliveryQueueStateContext,
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-state-context.js";
import type { RestartSentinelPayload } from "../infra/restart-sentinel.js";
import {
  automaticRecoveryCleanupWarning,
  canAutomaticallyCleanUpdateRecovery,
  hasSettledAutomaticRecoveryCleanup,
} from "../infra/update-automatic-cleanup-result.js";
import { isPendingControlPlaneUpdateRestartSentinel } from "../infra/update-control-plane-sentinel.js";
import { getUpdateRunAsync as getUpdateRun } from "../infra/update-run-reader.js";
import { projectUpdateRunResultSteps } from "../infra/update-run-step.js";
import {
  finishUpdateRunAsync as finishUpdateRun,
  recordUpdateRunPhaseAsync as recordUpdateRunPhase,
  recordUpdateRunVerificationAsync as recordUpdateRunVerification,
} from "../infra/update-run-write.async.js";
import type { UpdateStepResult } from "../infra/update-step-result.js";
import { getActivePluginRegistry } from "../plugins/runtime.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { resolveRuntimeServiceBuildId, resolveRuntimeServiceVersion } from "../version.js";
import { resolveSessionStoreIdentity } from "./session-store-key.js";
import { hasUpdateChatOrigin } from "./update-run-notice-target.js";

export async function finalizeRestartUpdateRun(
  payload: RestartSentinelPayload,
  pendingExpired = false,
  context: DeliveryQueueStateContext = captureDeliveryQueueStateContext(),
  continuation: { signal?: AbortSignal; assertCurrent?: () => void } = {},
) {
  const options = { env: context.workerContext.environment };
  const updateRunId = payload.stats?.runId;
  let updateRun = updateRunId ? await getUpdateRun(updateRunId, options) : undefined;
  if (updateRun?.status === "running") {
    if (hasUpdateChatOrigin(updateRun) && !updateRun.origin.sessionKey && payload.sessionKey) {
      updateRun = await recordUpdateRunPhase(
        updateRun.runId,
        updateRun.phase,
        {
          origin: {
            sessionKey: payload.sessionKey,
            ...(payload.deliveryContext
              ? {
                  deliveryContext: {
                    ...payload.deliveryContext,
                    threadId: payload.threadId,
                  },
                }
              : {}),
          },
        },
        options,
      );
    }
    if (
      updateRun.status === "running" &&
      (updateRun.phase === "restarting" || updateRun.phase === "verifying")
    ) {
      updateRun = await recordUpdateRunPhase(updateRun.runId, "verifying", {}, options);
    }
    const runningVersion = resolveRuntimeServiceVersion();
    const runningBuildId = resolveRuntimeServiceBuildId();
    const recordedBuildId =
      typeof updateRun.verification.runningBuildId === "string"
        ? updateRun.verification.runningBuildId
        : undefined;
    const restoredVerification =
      updateRun.verification.versionMatch === true &&
      !updateRun.after.version &&
      typeof updateRun.verification.runningVersion === "string" &&
      updateRun.verification.runningVersion === runningVersion &&
      (recordedBuildId === undefined || recordedBuildId === runningBuildId);
    const expectedVersion = restoredVerification
      ? runningVersion
      : (updateRun.after.version ?? updateRun.target.version);
    const expectedBuildId = restoredVerification ? undefined : updateRun.after.buildId;
    const pluginErrors = getActivePluginRegistry()
      ?.diagnostics.filter((entry) => entry.level === "error")
      .map((entry) => entry.message);
    updateRun = await recordUpdateRunVerification(
      updateRun.runId,
      {
        booted: true,
        serviceRunning: true,
        pid: process.pid,
        runningVersion,
        ...(runningBuildId ? { runningBuildId } : {}),
        ...(expectedVersion
          ? {
              versionMatch:
                expectedVersion === runningVersion &&
                (!expectedBuildId || expectedBuildId === runningBuildId),
            }
          : {}),
        ...(pluginErrors ? { pluginErrors } : {}),
        ...(payload.doctorHint ? { doctorHint: payload.doctorHint } : {}),
      },
      { ...options, onlyIfRunning: true },
    );
    if (updateRun.phase === "verifying" && updateRun.status === "running") {
      const sessionKey = updateRun.origin.sessionKey;
      if (sessionKey) {
        const { agentId } = resolveSessionStoreIdentity({ cfg: getRuntimeConfig(), sessionKey });
        await waitForAgentDatabasePreparation(agentId, { ...options, signal: continuation.signal });
        continuation.assertCurrent?.();
      }
      const { createUpdateRunNotifier } = await import("./update-run-notice.runtime.js");
      const notify = await createUpdateRunNotifier(
        updateRun,
        undefined,
        undefined,
        undefined,
        context,
      );
      await notify(updateRun, "verifying");
    }
    const orchestratorOwnsVerification =
      updateRun.status === "running" &&
      (updateRun.trigger === "cli" || Boolean(payload.stats?.handoffId));
    if (
      !orchestratorOwnsVerification &&
      (pendingExpired || !isPendingControlPlaneUpdateRestartSentinel(payload))
    ) {
      if (
        !pendingExpired &&
        payload.status === "ok" &&
        updateRun.verification.versionMatch !== false
      ) {
        const { commitRestartPluginCohort } = await import("./server-restart-plugin-cohort.js");
        await commitRestartPluginCohort(updateRun.runId, {
          env: resolveDeliveryQueueStateEnv(undefined, context),
          signal: continuation.signal,
          assertCurrent: () => {
            continuation.signal?.throwIfAborted();
            continuation.assertCurrent?.();
            context.workerContext.admission.assertCurrent();
          },
        });
      }
      updateRun = await finishUpdateRun(
        updateRun.runId,
        {
          status:
            pendingExpired ||
            payload.status === "error" ||
            updateRun.verification.versionMatch === false
              ? "failed"
              : payload.status === "ok"
                ? "succeeded"
                : "skipped",
          reason:
            pendingExpired || updateRun.verification.versionMatch === false
              ? "restart-unhealthy"
              : (payload.stats?.reason ?? undefined),
          after: {
            version: runningVersion,
            ...(runningBuildId ? { buildId: runningBuildId } : {}),
          },
        },
        options,
      );
    }
  }
  if (
    !pendingExpired &&
    updateRun &&
    canAutomaticallyCleanUpdateRecovery(updateRun) &&
    !hasSettledAutomaticRecoveryCleanup(updateRun)
  ) {
    let cleanup: UpdateStepResult | undefined;
    try {
      const { cleanupGatewayUpdateRecovery } = await import("./update-automatic-cleanup.js");
      cleanup = await cleanupGatewayUpdateRecovery(updateRun.runId, options.env);
    } catch (error) {
      cleanup = automaticRecoveryCleanupWarning(error);
    }
    if (cleanup) {
      updateRun = projectUpdateRunResultSteps(updateRun, [cleanup]);
    }
  }
  return updateRun;
}
