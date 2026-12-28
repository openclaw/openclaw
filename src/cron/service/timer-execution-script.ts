import { isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { normalizeCronCompletionText } from "../completion-status.js";
import { resolveScheduledRequester } from "../execution-context.js";
import { cronOperatorSourceRefusal } from "../operator-source-error.js";
import type { ScheduledOccurrence } from "../scheduled-occurrence.js";
import { cronScriptFailureMetadata } from "../script-failure.js";
import type { CronStoredJob } from "../types.js";
import { abortErrorMessage, cronAbortErrorClassification } from "./execution-errors.js";
import type { CronServiceState } from "./state.js";
import type { ExecuteJobCoreOptions } from "./timer-execution-timeout.js";
import { wake } from "./wake.js";

export async function executeScriptCronJob(
  state: CronServiceState,
  job: CronStoredJob,
  occurrence: ScheduledOccurrence,
  abortSignal: AbortSignal | undefined,
  assertCurrent: () => void,
  options?: ExecuteJobCoreOptions,
) {
  if (state.deps.cronConfig?.triggers?.enabled === false) {
    return {
      status: "error" as const,
      error:
        "cron script payload execution is disabled because the operator set cron.triggers.enabled: false; remove it or set it to true to allow unattended scripts",
    };
  }
  if (!state.deps.runScriptJob) {
    return {
      status: "error" as const,
      error: "cron script payload executor is unavailable",
      ...cronScriptFailureMetadata("payload", "runtime_unavailable"),
    };
  }
  const expectedTarget = await state.deps.captureSessionEventTarget?.(job);
  abortSignal?.throwIfAborted();
  await options?.assertRunCurrent?.();
  const result = await state.deps
    .runScriptJob({
      occurrence,
      deliveryAttemptFence: options?.deliveryAttemptFence ?? null,
      job,
      streamBatch: options?.streamBatch,
      abortSignal,
      executionIdentity: options?.executionIdentity,
    })
    .catch((error: unknown) => cronOperatorSourceRefusal(error, job));
  if (!isCronActiveJobMarkerCurrent(options?.activeJobMarker)) {
    return {
      status: "error" as const,
      error: "Gateway restarting.",
      errorClassification: { kind: "aborted" as const },
    };
  }
  if (abortSignal?.aborted) {
    return {
      status: "error" as const,
      error: abortErrorMessage(abortSignal),
      errorClassification: cronAbortErrorClassification(abortSignal),
    };
  }
  if (options?.assertRunCurrent) {
    await options.assertRunCurrent();
    if (options.activeJobMarker?.cancellation?.kind === "requested") {
      return {
        status: "error" as const,
        error: options.activeJobMarker.cancellation.reason,
        errorClassification: { kind: "aborted" as const },
      };
    }
    if (!isCronActiveJobMarkerCurrent(options.activeJobMarker)) {
      return {
        status: "error" as const,
        error: "Gateway restarting.",
        errorClassification: { kind: "aborted" as const },
      };
    }
    if (abortSignal?.aborted) {
      return {
        status: "error" as const,
        error: abortErrorMessage(abortSignal),
        errorClassification: cronAbortErrorClassification(abortSignal),
      };
    }
  }
  if (result.status !== "ok") {
    return result;
  }
  if (result.nextCheck && !job.pacing) {
    return {
      status: "error" as const,
      error: "cron script payload returned nextCheck, but this job has no pacing bounds",
      ...cronScriptFailureMetadata("payload", "invalid_input"),
    };
  }

  const notify = result.notify?.trim() ? result.notify : undefined;
  if ((job.sessionTarget === "main" && notify) || result.wake) {
    await options?.assertRunCurrent?.();
    abortSignal?.throwIfAborted();
    options?.deliveryAttemptFence?.assertCurrent();
    if (!expectedTarget) {
      return {
        status: "error" as const,
        error:
          "Script follow-up has no original requester or session target; inspect its result and request a fresh follow-up",
      };
    }
    if (job.sessionTarget === "main" && notify && !result.wake) {
      if (!state.deps.postScriptNotice) {
        return { status: "error" as const, error: "Script notification delivery is unavailable" };
      }
      await state.deps.postScriptNotice(notify, expectedTarget, assertCurrent);
    }
    if (result.wake) {
      if (
        resolveScheduledRequester(job).kind === "unknown" &&
        job.scheduledToolPolicy?.mode !== "trusted"
      ) {
        return {
          status: "error" as const,
          error:
            "This automation has no saved sign-in for a follow-up. Recreate it from an authenticated request.",
        };
      }
      const wakeResult = await wake(state, {
        mode: result.wake,
        text: notify ?? `script job ${job.name} completed`,
        agentId: expectedTarget.agentId,
        sessionKey: job.sessionKey,
        expectedTarget,
        commitGuard: assertCurrent,
      });
      if (!wakeResult.ok) {
        return { status: "error" as const, error: wakeResult.reason ?? "Wake was refused" };
      }
    }
  }
  const normalizedNotify = normalizeCronCompletionText(notify);
  const normalizedResultSummary = normalizeCronCompletionText(result.result?.summary);
  return {
    status: "ok" as const,
    ...(notify ? { summary: notify } : {}),
    result: result.result,
    checks: result.checks,
    delivered: result.delivered,
    hasFinalOutput:
      result.deliverySuppressionReason === undefined &&
      result.result?.outcome !== "no_change" &&
      (result.delivered === true ||
        normalizedNotify !== undefined ||
        normalizedResultSummary !== undefined),
    deliveryAttempted: result.deliveryAttempted,
    deliveryError: result.deliveryError,
    deliverySuppressionReason: result.deliverySuppressionReason,
    deliveryState: result.deliveryState,
    delivery: result.delivery,
    diagnostics: result.diagnostics,
    nextCheck: result.nextCheck,
    scriptStateChanged: result.stateChanged === true,
    ...(result.stateChanged === true ? { scriptState: result.state } : {}),
  };
}
