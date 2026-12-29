import {
  keepsLearning,
  learningProgress,
  type LearningProgress,
} from "../../agents/knowledge-scribe-scope.js";
import {
  AGENT_RUN_RESTART_ABORT_ERROR_CODE,
  resolveAgentRunAbortLifecycleFields,
  resolveAgentRunErrorLifecycleFields,
} from "../../agents/run-termination.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import {
  bindCronJobAdmittedRun,
  type CronActiveJobMarker,
  isCronActiveJobMarkerCurrent,
} from "../active-jobs.js";
import { resolveAdmittedCronCompletionStatus } from "../completion-status.js";
import { settleLearningReport } from "../conversation-learning.js";
import type { CronCompletionDeliveryFence } from "../delivery-attempt-fence.js";
import { resolveCronDeliveryPlan } from "../delivery-plan.js";
import { toPublicCronJob } from "../public-job.js";
import { resolveCronExecutionRetryHint } from "../retry-hint.js";
import { createCronRunDiagnosticsFromError } from "../run-diagnostics.js";
import type { CronRunReceiptHandle } from "../store/run-receipt.types.js";
import type { CronAgentExecutionStarted, CronJob, CronRunErrorClassification } from "../types.js";
import {
  registerActiveCronTaskRun,
  trackActiveCronTaskRunSettlement,
} from "./active-run-cancellation.js";
import {
  createCronAgentWatchdog,
  CRON_AGENT_SETUP_WATCHDOG_MS,
  settleTimedOutCronRun,
} from "./agent-watchdog.js";
import { createCronCompletionDeliveryFence } from "./delivery-attempt-fence.js";
import {
  abortErrorMessage,
  cronAbortErrorClassification,
  isSetupTimeoutErrorText,
  normalizeCronRunErrorText,
} from "./execution-errors.js";
import type { CronIdleAdmissionSource, CronServiceState } from "./state.js";
import { resolveCronJobTimeoutMs } from "./timeout-policy.js";
import type { CronJobRunResult, ExecuteJobCoreOptions } from "./timer-execution-timeout.js";
import { executeJobCore } from "./timer-execution.js";
import {
  type CronCoreRunOutcome,
  type CronRunProgress,
  resolveInterruptedRunProgress,
  settledRestartSessionId,
  withPrimaryWebhookInterruption,
  withPrimaryWebhookTrace,
} from "./timer-job-runner.interruption.js";
import { resolveDeliveryState } from "./timer-trigger.js";

type CronRunTimeout = { timeoutMs: number; reason: string };
type CronCoreRunOptions = {
  manualRun?: boolean;
  migrationPending?: boolean;
  idleAdmission?: CronIdleAdmissionSource;
  runId?: string;
  activeJobMarker?: CronActiveJobMarker;
  streamBatch?: string;
  streamScheduleKey?: string;
  streamSourceIdentity?: string;
  onConditionFired?: ExecuteJobCoreOptions["onConditionFired"];
  providerRunSlot?: ExecuteJobCoreOptions["providerRunSlot"];
  onProviderAttempt?: (provider: string) => void;
  executionIdentity?: import("./state.js").CronExecutionIdentityAdmission;
} & (
  | { runReceipt: CronRunReceiptHandle; runReceiptContext: OpenClawStateWorkerContext }
  | { runReceipt?: undefined; runReceiptContext?: undefined }
);

async function deliverPrimaryWebhook(
  state: CronServiceState,
  job: CronJob,
  result: CronCoreRunOutcome,
  abortSignal: AbortSignal,
  progress: CronRunProgress,
  assertRunCurrent?: () => Promise<void>,
  activeJobMarker?: CronActiveJobMarker,
  deliveryAttemptFence?: CronCompletionDeliveryFence,
): Promise<CronCoreRunOutcome> {
  const settle = (settledResult: CronCoreRunOutcome) => {
    progress.settledDeliveryResult ??= settledResult;
    return progress.settledDeliveryResult;
  };
  const plan = resolveCronDeliveryPlan(job);
  if (
    plan.mode !== "webhook" ||
    result.triggerEval?.fired === false ||
    (result.status !== "error" && result.executionStarted === false)
  ) {
    return result;
  }
  const undelivered = (error?: string, deliverySuppressionReason?: "empty") =>
    withPrimaryWebhookTrace({
      job,
      result,
      outcome: { status: "not-delivered", error },
      deliverySuppressionReason,
    });
  if (result.status !== "error" && !(typeof result.summary === "string" && result.summary.trim())) {
    return settle(undelivered(undefined, "empty"));
  }
  if (!state.deps.sendCronWebhook) {
    return undelivered("cron webhook delivery is unavailable");
  }

  const interruptionError = () => {
    const reason = abortErrorMessage(abortSignal);
    return abortSignal.reason instanceof Error && abortSignal.reason.name === "TimeoutError"
      ? `cron webhook delivery timed out: ${reason}`
      : `cron webhook delivery cancelled: ${reason}`;
  };
  if (abortSignal.aborted) {
    return withPrimaryWebhookInterruption({
      job,
      result,
      error: interruptionError(),
      errorClassification: cronAbortErrorClassification(abortSignal),
    });
  }

  if (assertRunCurrent) {
    await assertRunCurrent();
    if (activeJobMarker?.cancellation?.kind === "requested") {
      return withPrimaryWebhookInterruption({
        job,
        result,
        error: `cron webhook delivery cancelled: ${activeJobMarker.cancellation.reason}`,
        errorClassification: { kind: "aborted" },
      });
    }
    if (!isCronActiveJobMarkerCurrent(activeJobMarker)) {
      return withPrimaryWebhookInterruption({
        job,
        result,
        error: "Gateway restarting.",
        errorClassification: { kind: "aborted" },
      });
    }
    if (abortSignal.aborted) {
      return withPrimaryWebhookInterruption({
        job,
        result,
        error: interruptionError(),
        errorClassification: cronAbortErrorClassification(abortSignal),
      });
    }
  }

  const startedAt = job.state.runningAtMs;
  const deliveredResult = withPrimaryWebhookTrace({
    job,
    result,
    outcome: { status: "delivered" },
  });
  let webhookAdapterEntered = false;
  try {
    await deliveryAttemptFence?.beforeAttempt();
    deliveryAttemptFence?.assertCurrent();
    webhookAdapterEntered = true;
    const outcome = await state.deps.sendCronWebhook({
      assertCurrent: deliveryAttemptFence?.assertCurrent,
      job,
      abortSignal,
      onDeliveryState: (delivery) => {
        progress.webhookDelivery = delivery;
      },
      event: {
        jobId: job.id,
        action: "finished",
        job: toPublicCronJob(job),
        ...(typeof startedAt === "number" ? { runAtMs: startedAt } : {}),
        ...(typeof startedAt === "number"
          ? { durationMs: Math.max(0, state.deps.nowMs() - startedAt) }
          : {}),
        status: result.status,
        error: result.error,
        summary: result.summary,
        result: result.result,
        diagnostics: result.diagnostics,
        delivered: true,
        deliveryStatus: "delivered",
        delivery: deliveredResult.delivery,
        sessionId: result.sessionId,
        sessionKey: result.sessionKey,
        model: result.model,
        provider: result.provider,
        usage: result.usage,
      },
    });
    if (outcome.error) {
      state.deps.log.warn({ jobId: job.id, err: outcome.error }, "cron: webhook delivery failed");
    }
    if (progress.settledDeliveryResult) {
      return progress.settledDeliveryResult;
    }
    if (abortSignal.aborted) {
      return withPrimaryWebhookInterruption({
        job,
        result,
        outcome,
        error: interruptionError(),
        errorClassification: cronAbortErrorClassification(abortSignal),
      });
    }
    return settle(withPrimaryWebhookTrace({ job, result, outcome }));
  } catch (error) {
    if (progress.settledDeliveryResult) {
      return progress.settledDeliveryResult;
    }
    const deliveryError = abortSignal.aborted ? interruptionError() : formatErrorMessage(error);
    state.deps.log.warn({ jobId: job.id, err: deliveryError }, "cron: webhook delivery failed");
    if (abortSignal.aborted) {
      return settle(
        withPrimaryWebhookInterruption({
          job,
          result,
          outcome: progress.webhookDelivery ?? {
            status: webhookAdapterEntered ? "unknown" : "not-delivered",
          },
          error: deliveryError,
          errorClassification: cronAbortErrorClassification(abortSignal),
        }),
      );
    }
    return settle(
      withPrimaryWebhookTrace({
        job,
        result,
        outcome: progress.webhookDelivery ?? {
          status: webhookAdapterEntered ? "unknown" : "not-delivered",
        },
        error: deliveryError,
      }),
    );
  }
}

export function cronRunFailureOutcome(error: unknown): CronCoreRunOutcome {
  return {
    status: "error",
    error: normalizeCronRunErrorText(error),
    ...(isOperatorAuthorityUnavailable(error)
      ? {
          executionStarted: false,
          errorClassification: { kind: "reason" as const, reason: "server_error" as const },
        }
      : {}),
    interruptedByRestart:
      resolveAgentRunErrorLifecycleFields(error, undefined).stopReason === "restart",
  };
}

async function executeJobCoreWithTimeoutUnfinalized(
  state: CronServiceState,
  job: CronJob,
  opts?: CronCoreRunOptions,
): Promise<CronCoreRunOutcome> {
  const runAbortController = new AbortController();
  const progress: CronRunProgress = {};
  let hadPotentialSideEffects = false;
  let firedTrigger: CronCoreRunOutcome["triggerEval"];
  let rejectedPublication: { cause: unknown } | undefined;
  let reportEffect: (() => void) | undefined;
  let committedReminder: CronCoreRunOutcome | undefined;
  let commandSettlement: Promise<CronCoreRunOutcome> | undefined;
  const assertRunCurrent = async () => {
    runAbortController.signal.throwIfAborted();
    opts?.runReceiptContext?.admission.assertCurrent();
    if (!isCronActiveJobMarkerCurrent(opts?.activeJobMarker)) {
      throw new Error("Gateway restarting.");
    }
  };
  const createDeliveryFence = (signal: AbortSignal) =>
    opts?.runReceipt
      ? createCronCompletionDeliveryFence({
          state,
          job,
          handle: opts.runReceipt,
          activeJobMarker: opts.activeJobMarker,
          signal,
        })
      : undefined;
  const deliveryAttemptFence = createDeliveryFence(runAbortController.signal);
  const timeoutReportController = new AbortController();
  const timeoutReportFence = createDeliveryFence(timeoutReportController.signal);
  const operatorCancellationMarker = Symbol("cron-operator-cancelled");
  const operatorCancellation = createDeferredCore<typeof operatorCancellationMarker>();
  const createInterruptionOutcome = async (
    interruption: CronRunTimeout | "cancelled",
    execution?: CronAgentExecutionStarted,
    watchdog?: ReturnType<typeof createCronAgentWatchdog>,
  ): Promise<CronCoreRunOutcome> => {
    const error =
      interruption === "cancelled"
        ? abortErrorMessage(runAbortController.signal)
        : interruption.reason;
    const deliveryError = `cron webhook delivery ${interruption === "cancelled" ? "cancelled" : "timed out"}: ${error}`;
    const errorClassification: CronRunErrorClassification =
      interruption === "cancelled" ? { kind: "aborted" } : { kind: "reason", reason: "timeout" };
    const settled = resolveInterruptedRunProgress({
      progress,
      job,
      error: deliveryError,
      errorClassification,
    });
    if (settled) {
      return settled;
    }
    if (interruption !== "cancelled" && committedReminder) {
      const reminderDeliveryError =
        "The reminder reply was saved, but delivery timed out. Check the conversation and the destination before retrying.";
      return {
        ...committedReminder,
        deliveryError: reminderDeliveryError,
        deliveryState: {
          status: "unknown",
          error: reminderDeliveryError,
          failureNotification: { status: "not-requested" },
        },
      };
    }
    if (interruption !== "cancelled") {
      await settleTimedOutCronRun(state, job, interruption.timeoutMs, execution, commandSettlement);
      if (commandSettlement) {
        const settledAfterCleanup = resolveInterruptedRunProgress({
          progress,
          job,
          error: deliveryError,
          errorClassification,
        });
        if (settledAfterCleanup) {
          return settledAfterCleanup;
        }
      }
    }
    const isolatedAgentSetupTimeout =
      interruption !== "cancelled" &&
      job.sessionTarget === "isolated" &&
      isSetupTimeoutErrorText(error) &&
      !watchdog?.observedLaneWait()
        ? {
            error,
            timeoutMs: watchdog?.setupTimeoutMs() ?? CRON_AGENT_SETUP_WATCHDOG_MS,
            otherCronJobsActiveAtTimeout: false,
          }
        : undefined;
    const result: CronCoreRunOutcome = {
      status: "error",
      error,
      interruptedByRestart:
        resolveAgentRunAbortLifecycleFields(runAbortController.signal).stopReason === "restart",
      errorClassification,
      ...(execution && {
        provider: execution.provider,
        model: execution.model,
        sessionId: execution.sessionId,
        sessionKey: execution.sessionKey,
      }),
      ...(isolatedAgentSetupTimeout ? { isolatedAgentSetupTimeout } : {}),
      ...(interruption !== "cancelled" && watchdog?.executionDeadlineExceeded()
        ? { failureNotificationDetail: { kind: "scheduler-execution-deadline" } as const }
        : {}),
      diagnostics: createCronRunDiagnosticsFromError("cron-setup", error, {
        nowMs: state.deps.nowMs,
      }),
    };
    return withPrimaryWebhookInterruption({ job, result, error: deliveryError });
  };
  if (!isCronActiveJobMarkerCurrent(opts?.activeJobMarker)) {
    runAbortController.abort("Gateway restarting.");
    return await createInterruptionOutcome("cancelled");
  }
  const releaseCronTaskRun = registerActiveCronTaskRun({
    runId: opts?.runId ?? `cron-active:${job.id}`,
    controller: runAbortController,
    activeJobMarker: opts?.activeJobMarker,
    onCancel: (reason) => {
      timeoutReportController.abort(reason);
      operatorCancellation.resolve(operatorCancellationMarker);
    },
  });
  const jobTimeoutMs = resolveCronJobTimeoutMs(job);
  const cancelRun = (reason: unknown) => {
    if (!runAbortController.signal.aborted) {
      runAbortController.abort(reason);
      operatorCancellation.resolve(operatorCancellationMarker);
    }
  };
  const onIdleSourceAbort = () => cancelRun(opts?.idleAdmission?.signal.reason);
  try {
    opts?.idleAdmission?.signal.addEventListener("abort", onIdleSourceAbort, { once: true });
    if (opts?.idleAdmission?.signal.aborted) {
      onIdleSourceAbort();
    }
    const timeout = createDeferredCore<CronRunTimeout>();

    const deferTimeoutUntilExecutionStart =
      job.payload.kind === "agentTurn" ||
      job.payload.kind === "systemEvent" ||
      job.payload.kind === "command";
    const watchdog =
      jobTimeoutMs === undefined
        ? undefined
        : createCronAgentWatchdog({
            executionKind:
              job.payload.kind === "command"
                ? "command"
                : job.payload.kind === "agentTurn" && job.sessionTarget === "isolated"
                  ? "isolated"
                  : "agent",
            deferUntilRunner: deferTimeoutUntilExecutionStart,
            jobTimeoutMs,
            triggerTimeout: (reason) => {
              const timeoutError = new Error(reason);
              timeoutError.name = "TimeoutError";
              runAbortController.abort(timeoutError);
              timeout.resolve({ timeoutMs: jobTimeoutMs, reason });
            },
          });
    let untimedExecution: CronAgentExecutionStarted | undefined;
    const accumulateExecution = (info?: CronAgentExecutionStarted) => {
      if (info) {
        untimedExecution = { ...untimedExecution, ...info };
      }
    };
    const noteLaneState = (info?: { waiting?: boolean }) => {
      if (info?.waiting === false) {
        watchdog?.noteLaneAdmitted();
        return;
      }
      watchdog?.noteLaneWait();
    };
    const noteRunnerStarted = (info?: CronAgentExecutionStarted) => {
      if (info?.provider) {
        opts?.onProviderAttempt?.(info.provider);
      }
      if (watchdog) {
        watchdog.noteRunnerStarted(info);
      } else {
        accumulateExecution(info);
      }
    };
    const trackExecution = !watchdog || deferTimeoutUntilExecutionStart;
    const executionIdentity = opts?.executionIdentity;
    const providerRunSlot = opts?.providerRunSlot;
    const coreOptions: ExecuteJobCoreOptions = {
      manualRun: opts?.manualRun,
      migrationPending: opts?.migrationPending,
      idleAdmission: opts?.idleAdmission,
      deliveryAttemptFence,
      activeJobMarker: opts?.activeJobMarker,
      streamBatch: opts?.streamBatch,
      streamScheduleKey: opts?.streamScheduleKey,
      streamSourceIdentity: opts?.streamSourceIdentity,
      onExecutionStarted: trackExecution ? noteRunnerStarted : undefined,
      onSessionAbort: cancelRun,
      onPotentialSideEffects: () => {
        hadPotentialSideEffects = true;
        reportEffect?.();
      },
      onExecutionPhase: trackExecution ? (watchdog?.notePhase ?? accumulateExecution) : undefined,
      onLaneWait: watchdog && deferTimeoutUntilExecutionStart ? noteLaneState : undefined,
      onReplyCommitted:
        job.schedule.kind === "at" && job.payload.kind === "systemEvent"
          ? (result) => {
              committedReminder = result;
            }
          : undefined,
      assertRunCurrent,
      onTriggerEvaluated: (outcome) => {
        firedTrigger = outcome;
      },
      waitForReplacement: async (pending, signal) => {
        rejectedPublication = undefined;
        try {
          await pending;
        } catch (error) {
          if (!signal?.aborted && !runAbortController.signal.aborted) {
            rejectedPublication = { cause: error };
          }
          throw error;
        }
      },
      onConditionFired: opts?.onConditionFired,
      providerRunSlot: providerRunSlot && {
        tryStart: providerRunSlot.tryStart,
        wait: async (provider, signal) => {
          noteLaneState({ waiting: true });
          try {
            await providerRunSlot.wait(provider, signal);
          } finally {
            noteLaneState({ waiting: false });
          }
        },
      },
      executionIdentity: executionIdentity && {
        ...executionIdentity,
        onPostAdmission: (context) => {
          bindCronJobAdmittedRun(opts?.activeJobMarker, context, runAbortController.signal);
          return executionIdentity.onPostAdmission?.(context);
        },
      },
    };
    watchdog?.start();
    const learning: LearningProgress | undefined = keepsLearning(job) ? {} : undefined;
    const execute = () => executeJobCore(state, job, runAbortController.signal, coreOptions);
    const corePromise = learning ? learningProgress.run(learning, execute) : execute();
    commandSettlement = job.payload.kind === "command" ? corePromise : undefined;
    const runPromise = trackAsyncWork(async () => {
      let rejectedBeforePayload = false;
      const result = await corePromise.catch((error: unknown) => {
        if (
          !firedTrigger &&
          !hadPotentialSideEffects &&
          !(rejectedPublication && rejectedPublication.cause === error)
        ) {
          throw error;
        }
        rejectedBeforePayload = true;
        return cronRunFailureOutcome(error);
      });
      if (hadPotentialSideEffects) {
        result.hadPotentialSideEffects = true;
      }
      if (result.status === "error") {
        result.triggerEval ??= firedTrigger;
        if (
          rejectedPublication &&
          !runAbortController.signal.aborted &&
          !result.executionStarted &&
          (result.error === normalizeCronRunErrorText(rejectedPublication.cause) ||
            result.error === String(rejectedPublication.cause))
        ) {
          const classification = result.errorClassification;
          const reason = classification?.kind === "reason" ? classification.reason : undefined;
          const hint = resolveCronExecutionRetryHint({
            error: result.error,
            executionStarted: false,
            classifiedReason: reason === "unknown" ? undefined : reason,
          });
          if (!classification || (reason && (reason === "unknown" || hint.retryable))) {
            rejectedBeforePayload = true;
            result.executionStarted = false;
            if (!hint.retryable) {
              result.errorClassification = { kind: "transient-preflight" };
            } else if (reason === "unknown") {
              result.errorClassification = undefined;
            }
          }
        }
      }
      if (learning) {
        if (hadPotentialSideEffects) {
          result.hadPotentialSideEffects = true;
        }
        settleLearningReport(result, learning);
      }
      progress.completedCoreResult = result;
      if (rejectedBeforePayload) {
        return result;
      }
      return await deliverPrimaryWebhook(
        state,
        job,
        result,
        runAbortController.signal,
        progress,
        assertRunCurrent,
        opts?.activeJobMarker,
        deliveryAttemptFence,
      );
    });
    trackActiveCronTaskRunSettlement(
      runPromise,
      runAbortController.signal,
      opts?.runReceipt?.agentId ?? opts?.activeJobMarker?.agentId,
    );
    void runPromise.catch((err: unknown) => {
      if (runAbortController.signal.aborted) {
        state.deps.log.warn(
          { jobId: job.id, err: String(err) },
          `cron: job core rejected after abort: ${abortErrorMessage(runAbortController.signal)}`,
        );
      }
    });
    let executionPending = true;
    const executionSettlement = runPromise.then(
      (result) => {
        executionPending = false;
        hadPotentialSideEffects ||= result.hadPotentialSideEffects === true;
        return {
          hadPotentialSideEffects,
          usage: result.usage,
          sessionId: result.sessionId,
          sessionKey: result.sessionKey,
        };
      },
      () => {
        executionPending = false;
        return { hadPotentialSideEffects };
      },
    );
    try {
      const first = await Promise.race([runPromise, timeout.promise, operatorCancellation.promise]);
      const cancelled = first === operatorCancellationMarker;
      const completed = !cancelled && "status" in first;
      let result = completed
        ? first
        : await createInterruptionOutcome(
            cancelled ? "cancelled" : first,
            watchdog?.activeExecution() ?? untimedExecution,
            watchdog,
          );
      if (!completed && firedTrigger) {
        result.triggerEval ??= firedTrigger;
      }
      if (
        !cancelled &&
        !completed &&
        result.status === "error" &&
        result.deliveryState?.status === "not-delivered" &&
        !progress.webhookDelivery?.rejected
      ) {
        const reportDeadline = setTimeout(() => {
          const error = new Error("cron timeout webhook delivery deadline exceeded");
          error.name = "TimeoutError";
          timeoutReportController.abort(error);
        }, 10_000);
        try {
          result = await deliverPrimaryWebhook(
            state,
            job,
            result,
            timeoutReportController.signal,
            {},
            undefined,
            opts?.activeJobMarker,
            timeoutReportFence,
          );
        } finally {
          clearTimeout(reportDeadline);
        }
      }
      const pending = !completed && executionPending;
      const effectReported =
        pending &&
        result.status === "error" &&
        !result.hadPotentialSideEffects &&
        !hadPotentialSideEffects
          ? createDeferredCore()
          : undefined;
      reportEffect = effectReported?.resolve;
      return {
        ...result,
        ...(cancelled && {
          sessionId: settledRestartSessionId(result, progress.completedCoreResult),
        }),
        usage: result.usage ?? progress.completedCoreResult?.usage,
        remainingTimeoutMs: watchdog?.remainingTimeoutMs(),
        ...(pending && { executionSettlement }),
        ...(effectReported && { effectReported: effectReported.promise }),
        ...((cancelled || result.status === "error") && hadPotentialSideEffects
          ? { hadPotentialSideEffects: true }
          : {}),
      };
    } finally {
      watchdog?.dispose();
    }
  } finally {
    opts?.idleAdmission?.signal.removeEventListener("abort", onIdleSourceAbort);
    releaseCronTaskRun?.();
  }
}

export function authorCronRunCompletion<
  T extends Pick<
    CronJobRunResult,
    | "status"
    | "error"
    | "deliveryError"
    | "deliverySuppressionReason"
    | "deliveryState"
    | "delivery"
    | "delivered"
    | "deliveryAttempted"
  >,
>(job: CronJob, result: T) {
  const deliveryState =
    result.deliveryState ??
    resolveDeliveryState({
      job,
      runStatus: result.status,
      delivery: result.delivery,
      delivered: result.delivered,
      deliveryAttempted: result.deliveryAttempted,
      error: result.deliveryError ?? result.error,
      deliverySuppressionReason: result.deliverySuppressionReason,
    });
  return {
    ...result,
    deliveryState,
    completionStatus: resolveAdmittedCronCompletionStatus(
      job,
      result.status,
      deliveryState.status,
      deliveryState.deliverySuppressionReason,
    ),
  };
}

export async function executeJobCoreWithTimeout(
  state: CronServiceState,
  job: CronJob,
  opts?: CronCoreRunOptions,
) {
  let result = await executeJobCoreWithTimeoutUnfinalized(state, job, opts);
  if (
    job.payload.kind === "script" &&
    result.interruptedByRestart &&
    resolveCronDeliveryPlan(job).mode === "webhook" &&
    result.deliveryState?.status === "not-delivered"
  ) {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      const error = new Error("cron restart webhook delivery deadline exceeded");
      error.name = "TimeoutError";
      controller.abort(error);
    }, 5_000);
    timeout.unref?.();
    try {
      const fence = opts?.runReceipt
        ? createCronCompletionDeliveryFence({
            state,
            job,
            handle: opts.runReceipt,
            activeJobMarker: opts.activeJobMarker,
            signal: controller.signal,
            settlingRestart: true,
          })
        : undefined;
      result = await deliverPrimaryWebhook(
        state,
        job,
        {
          ...result,
          error:
            "Gateway restarted during the run. The script was not rerun. | " +
            AGENT_RUN_RESTART_ABORT_ERROR_CODE,
        },
        controller.signal,
        {},
        undefined,
        opts?.activeJobMarker,
        fence,
      );
    } finally {
      clearTimeout(timeout);
    }
  }
  return authorCronRunCompletion(job, result);
}
