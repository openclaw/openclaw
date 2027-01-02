import { resolveAgentRunAbortLifecycleFields } from "../../agents/run-termination.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { isCronWithinActiveHours, OUTSIDE_CRON_ACTIVE_HOURS } from "../active-hours.js";
import { isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { CronDeliveryAuthorityError } from "../delivery-attempt-fence.js";
import { cronHostRefusal } from "../host-refusal.js";
import {
  assertCronOccurrenceHumanOwner,
  CronHumanOwnerUnavailableError,
  resolveCronOwnerTransferError,
} from "../human-owner.js";
import { readDefaultProactiveJobReceiptsByKeyAsync } from "../proactive-job-receipt.js";
import { isProactiveJobMigrationPending } from "../proactive-job-receipt.kernel.js";
import { resolveCronRunAdmissionSource } from "../run-authority.js";
import { createCronRunDiagnosticsFromError } from "../run-diagnostics.js";
import type { ScheduledOccurrence } from "../scheduled-occurrence.js";
import { resolveCronToolsAllowExecTargetRecoveryError } from "../scheduled-tool-policy.js";
import { isCronScratchEffectivelyEmpty } from "../scratch-contract.js";
import { readCronScratchSnapshotByKey } from "../scratch-read.js";
import { cronScriptFailureMetadata, cronScriptFailureOutcome } from "../script-failure.js";
import { resolveCronSessionTargetSessionKey } from "../session-target.js";
import { ownsCronSource } from "../source-schedule.js";
import { appendCronPayloadText } from "../stream-schedule.js";
import type {
  CronJobExecutionResult,
  CronStoredJob,
  CronRunOutcome,
  CronRunTelemetry,
  CronRunDeliveryResult,
  CronTriggerEvalOutcome,
} from "../types.js";
import { abortErrorMessage, cronAbortErrorClassification } from "./execution-errors.js";
import { waitForCronExecutionIdle } from "./execution-idle.js";
import {
  admitCronOccurrence,
  refuseGuestOccurrence,
  resolvePausedOccurrence,
} from "./occurrence-admission.js";
import {
  describeCronHostExecutionRestriction,
  type CronServiceState,
  type CronSessionRunPreparation,
} from "./state.js";
import { executeScriptCronJob } from "./timer-execution-script.js";
import {
  type ExecuteJobCoreOptions,
  resolveMainSessionCronDeliveryContext,
} from "./timer-execution-timeout.js";
import { preparesCronSessionEvents, runsCronMainSessionRoute } from "./timer-session-route.js";
import { resolveDeferredNoticePickupForRun } from "./wake.js";

export async function executeJobCore(
  state: CronServiceState,
  job: CronStoredJob,
  abortSignal?: AbortSignal,
  initialOptions?: ExecuteJobCoreOptions,
): Promise<CronJobExecutionResult> {
  let options = initialOptions;
  const resolveAbortError = () => ({
    status: "error" as const,
    error: abortErrorMessage(abortSignal),
    errorClassification: cronAbortErrorClassification(abortSignal),
  });
  if (abortSignal?.aborted) {
    return resolveAbortError();
  }
  if (job.openClawIdSuspension) {
    return {
      status: "error",
      error:
        "This automation is paused because the OpenClaw ID was reset. Open the OpenClaw ID settings, review the paused automations and choose “Turn all back on”.",
      executionStarted: false,
    };
  }
  const executionBlockReason = describeCronHostExecutionRestriction(
    job,
    state.deps.hostExecutionDisabled,
  );
  if (executionBlockReason) {
    return { status: "skipped", error: executionBlockReason };
  }
  const assertCurrent = () => {
    abortSignal?.throwIfAborted();
    options?.deliveryAttemptFence?.assertCurrent();
    if (!isCronActiveJobMarkerCurrent(options?.activeJobMarker)) {
      throw new Error("Gateway restarting.");
    }
  };
  if (job.schedule.kind === "on-exit") {
    const originalOptions = options;
    const waitForIdle: NonNullable<ExecuteJobCoreOptions["waitForIdle"]> = async (
      ownSessionKey,
      signal,
      ownReplyOperation,
    ) => {
      const signals = [abortSignal, signal, originalOptions?.idleAdmission?.signal].filter(
        (entry): entry is AbortSignal => entry !== undefined,
      );
      const currentSignal = AbortSignal.any(signals);
      const assertIdleOwnerCurrent = async () => {
        originalOptions?.idleAdmission?.assertCurrent();
        await originalOptions?.assertRunCurrent?.();
        originalOptions?.idleAdmission?.assertCurrent();
        assertCurrent();
        currentSignal.throwIfAborted();
      };
      originalOptions?.onLaneWait?.({ waiting: true });
      try {
        await waitForCronExecutionIdle(state, job, {
          activeJobMarker: originalOptions?.activeJobMarker,
          ownSessionKey,
          ownReplyOperation,
          signal: currentSignal,
          assertCurrent: assertIdleOwnerCurrent,
        });
      } finally {
        originalOptions?.onLaneWait?.({ waiting: false });
      }
    };
    options = { ...options, waitForIdle };
  }
  const agentId = tryResolveCronJobEffectiveAgentId(
    job,
    state.deps.resolveDefaultAgentId
      ? state.deps.resolveDefaultAgentId()
      : state.deps.defaultAgentId,
  );
  let migrationPending = options?.migrationPending;
  if (migrationPending === undefined && agentId) {
    const receipts = await readDefaultProactiveJobReceiptsByKeyAsync(state.deps.storeKey, [
      agentId,
    ]);
    assertCurrent();
    migrationPending = isProactiveJobMigrationPending(receipts[agentId], job.id);
  }
  if (migrationPending) {
    return {
      status: "error",
      error: "Automation migration is incomplete; run openclaw doctor --fix",
    };
  }
  if (
    !isCronWithinActiveHours(
      job.activeHours,
      state.deps.nowMs(),
      state.deps.resolveUserTimezone?.(),
    )
  ) {
    return {
      status: "skipped",
      summary: OUTSIDE_CRON_ACTIVE_HOURS,
      admissionDeferred: job.schedule.kind === "at",
      admissionDeferredReason: "active-hours",
      executionStarted: false,
      delivered: false,
      deliveryAttempted: false,
    };
  }
  if (job.idleOnly && state.deps.isExecutionIdle?.(job) === false) {
    if (options?.waitForIdle) {
      await options.waitForIdle();
      assertCurrent();
      if (
        !isCronWithinActiveHours(
          job.activeHours,
          state.deps.nowMs(),
          state.deps.resolveUserTimezone?.(),
        )
      ) {
        return {
          status: "skipped",
          summary: OUTSIDE_CRON_ACTIVE_HOURS,
          admissionDeferred: job.schedule.kind === "at",
          admissionDeferredReason: "active-hours",
          executionStarted: false,
          delivered: false,
          deliveryAttempted: false,
        };
      }
    } else {
      return {
        status: "skipped",
        summary: "Automation deferred while its agent is busy",
        admissionDeferred: true,
        admissionDeferredReason: "busy",
        executionStarted: false,
        delivered: false,
        deliveryAttempted: false,
      };
    }
  }
  let sessionPreparation: CronSessionRunPreparation | undefined;
  let occurrence: ScheduledOccurrence | undefined;
  let hasNoticeOverflow = false;
  let settleSavedNotices: (() => Promise<void>) | undefined;
  try {
    if (preparesCronSessionEvents(job)) {
      const target = state.deps.resolveSessionEventTarget?.({
        agentId: job.agentId,
        sessionKey: resolveCronSessionTargetSessionKey(job.sessionTarget),
      });
      if (target?.agentId && target.sessionKey) {
        const { runningAtMs } = job.state;
        const marker = options?.activeJobMarker;
        const resolvePickup = resolveDeferredNoticePickupForRun(state, job);
        settleSavedNotices = await state.deps.restoreDeferredSessionEvents?.(
          job,
          () => {
            hasNoticeOverflow = true;
          },
          resolvePickup
            ? (notBeforeRunAtMs, noticeId) =>
                marker?.deferredNoticeIds?.has(noticeId)
                  ? undefined
                  : resolvePickup(notBeforeRunAtMs)
            : undefined,
        );
        const { prepareAutomationSystemEvents } = await import("../../infra/system-events.js");
        sessionPreparation = {
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          notices: await prepareAutomationSystemEvents(
            resolveSystemEventQueueKey(target.sessionKey, target.agentId),
            job,
            runningAtMs,
            marker?.unreadNoticeThroughMs !== undefined
              ? () => {
                  marker.exposedNoticeThroughMs = marker.unreadNoticeThroughMs;
                  delete marker.unreadNoticeThroughMs;
                }
              : undefined,
          ),
        };
        assertCurrent();
        sessionPreparation.notices.assertCurrent();
      }
    }
    if (job.payload.kind === "agentTurn" && job.payload.skipIfScratchEmpty) {
      const snapshot = await readCronScratchSnapshotByKey(
        state.deps.storeKey,
        { kind: "job", jobId: job.id, createdAtMsFallback: job.createdAtMs },
        {},
        { assertCurrent, signal: abortSignal },
      );
      assertCurrent();
      sessionPreparation?.notices.assertCurrent();
      if (sessionPreparation) {
        sessionPreparation.scratch = snapshot?.state ?? { currentRevision: 0 };
      }
      if (
        !sessionPreparation?.notices.events.length &&
        isCronScratchEffectivelyEmpty(snapshot?.state.scratch?.content)
      ) {
        return {
          status: "ok",
          summary: "Automation scratch is explicitly empty",
          hasNoticeOverflow: hasNoticeOverflow || undefined,
          executionStarted: false,
          delivered: false,
          deliveryAttempted: false,
          deliverySuppressionReason: "empty",
        };
      }
    }
    const execTargetRecoveryError = resolveCronToolsAllowExecTargetRecoveryError({
      jobId: job.id,
      requirement: job.toolsAllowExecTargetRequirement,
      execTarget: job.toolsAllowExecTarget,
    });
    if (execTargetRecoveryError) {
      return {
        status: "error",
        error: execTargetRecoveryError,
        diagnostics: createCronRunDiagnosticsFromError("cron-preflight", execTargetRecoveryError, {
          nowMs: state.deps.nowMs,
        }),
      };
    }
    if (options?.streamScheduleKey !== undefined || options?.streamSourceIdentity !== undefined) {
      if (
        options.streamScheduleKey === undefined ||
        options.streamSourceIdentity === undefined ||
        !ownsCronSource(job, options.streamScheduleKey, options.streamSourceIdentity)
      ) {
        return { status: "skipped", error: "stream batch source no longer current" };
      }
    }
    try {
      await assertCronOccurrenceHumanOwner(job);
      occurrence = await admitCronOccurrence(state, job, agentId);
    } catch (error) {
      if (!(error instanceof CronHumanOwnerUnavailableError)) {
        throw error;
      }
      return {
        status: "error",
        error: error.message,
        executionStarted: false,
        ...(error.retryable ? { errorClassification: { kind: "transient-preflight" } } : {}),
        failureNotificationDetail: {
          kind: "human-owner-unavailable",
          catalogUnavailable: error.retryable,
        },
      };
    }
    const paused = resolvePausedOccurrence(job, occurrence);
    if (paused) {
      return paused;
    }
    const transferError =
      (options?.manualRun && !job.enabled) ||
      job.payload.kind === "agentTurn" ||
      job.payload.kind === "systemEvent"
        ? resolveCronOwnerTransferError(job)
        : undefined;
    if (transferError) {
      return { status: "error", error: transferError, executionStarted: false };
    }
    const refused = job.guestLimit && (await refuseGuestOccurrence(occurrence, agentId!));
    if (refused) {
      return refused;
    }
    assertCurrent();
    let effectiveJob = job;
    let triggerEval: CronTriggerEvalOutcome | undefined;
    if (job.trigger) {
      const fence = options?.deliveryAttemptFence;
      const receipt = fence?.standingGrantAuthority?.handle;
      if (
        fence &&
        receipt &&
        !job.agentId?.trim() &&
        occurrence.agentId &&
        receipt.agentId !== tryResolveCronJobEffectiveAgentId(job, occurrence.agentId)
      ) {
        throw new CronDeliveryAuthorityError(
          receipt.receiptId,
          "cron delivery owner retired",
          job.id,
          fence,
        );
      }
      const evaluator = state.deps.evaluateCronTrigger;
      if (!evaluator) {
        return {
          status: "error",
          error: "cron trigger evaluator is unavailable",
          ...cronScriptFailureMetadata("trigger", "runtime_unavailable"),
        };
      }
      const evaluation = await evaluator({
        occurrence,
        deliveryAttemptFence: options?.deliveryAttemptFence ?? null,
        job,
        script: job.trigger.script,
        state: job.state.triggerState,
        streamBatch: options?.streamBatch,
        abortSignal,
        executionIdentity: options?.executionIdentity,
      }).catch(cronHostRefusal);
      sessionPreparation?.notices.assertCurrent();
      if (abortSignal?.aborted) {
        return resolveAbortError();
      }
      if ("status" in evaluation) {
        return { ...evaluation, triggerEval: { fired: false, stateChanged: false } };
      }
      if (evaluation.kind === "error") {
        return {
          ...cronScriptFailureOutcome("trigger", evaluation),
          triggerEval: { fired: false, stateChanged: false },
        };
      }
      const stateChanged = Object.hasOwn(evaluation, "state");
      triggerEval = {
        fired: evaluation.fire,
        checks: evaluation.checks,
        stateChanged,
        ...(stateChanged ? { state: evaluation.state } : {}),
      };
      if (!evaluation.fire) {
        return { status: "ok", triggerEval };
      }
      const runSlot = await options?.onConditionFired?.({
        signal: abortSignal,
        onWait: (waiting) => options.onLaneWait?.({ waiting }),
      });
      if (abortSignal?.aborted) {
        return resolveAbortError();
      }
      if (runSlot === "stopped") {
        return {
          status: "error",
          error: "Automation stopped while waiting for a run slot",
          errorClassification: { kind: "aborted" },
        };
      }
      if (
        !isCronWithinActiveHours(
          job.activeHours,
          state.deps.nowMs(),
          state.deps.resolveUserTimezone?.(),
        )
      ) {
        return {
          status: "skipped",
          summary: OUTSIDE_CRON_ACTIVE_HOURS,
          executionStarted: false,
          delivered: false,
          deliveryAttempted: false,
          triggerEval,
        };
      }
      if (evaluation.message !== undefined) {
        effectiveJob = { ...job, payload: appendCronPayloadText(job.payload, evaluation.message) };
      }
    }
    if (options?.assertRunCurrent) {
      await options.assertRunCurrent();
      if (options.activeJobMarker?.cancellation?.kind === "requested") {
        return {
          status: "error",
          error: options.activeJobMarker.cancellation.reason,
          errorClassification: { kind: "aborted" },
        };
      }
      if (abortSignal?.aborted) {
        return resolveAbortError();
      }
      if (!isCronActiveJobMarkerCurrent(options.activeJobMarker)) {
        return {
          status: "error",
          error: "Gateway restarting.",
          errorClassification: { kind: "aborted" },
        };
      }
    }
    if (effectiveJob.payload.kind === "script") {
      const result = await executeScriptCronJob(
        state,
        effectiveJob,
        occurrence,
        abortSignal,
        assertCurrent,
        options,
      );
      return triggerEval ? { ...result, triggerEval } : result;
    }
    if (options?.streamBatch !== undefined) {
      effectiveJob = {
        ...effectiveJob,
        payload: appendCronPayloadText(effectiveJob.payload, options.streamBatch),
      };
    }
    if (runsCronMainSessionRoute(effectiveJob, job)) {
      const overflowIds = sessionPreparation?.notices.overflowIds;
      const { runningAtMs } = job.state;
      if (overflowIds?.size && runningAtMs !== undefined) {
        const { automationEndsAfterSuccess } = await import("../../infra/system-events.js");
        const parked = automationEndsAfterSuccess(job);
        hasNoticeOverflow = true;
        await state.deps.rescheduleDeferredSessionEvents?.(
          job.id,
          overflowIds,
          parked ? Number.MAX_SAFE_INTEGER : runningAtMs + 1,
          parked ? job.createdAtMs : undefined,
        );
        assertCurrent();
        sessionPreparation?.notices.assertCurrent();
      }
      const result = await executeMainSessionCronJob(
        state,
        effectiveJob,
        occurrence,
        abortSignal,
        assertCurrent,
        options,
        sessionPreparation,
      );
      if (hasNoticeOverflow) {
        result.hasNoticeOverflow = true;
      }
      return triggerEval ? { ...result, admissionDeferred: false, triggerEval } : result;
    }

    const result = await executeDetachedCronJob(
      state,
      effectiveJob,
      occurrence,
      abortSignal,
      options,
    ).catch(cronHostRefusal);
    return triggerEval ? { ...result, triggerEval } : result;
  } finally {
    occurrence?.release();
    sessionPreparation?.notices.release();
    await settleSavedNotices?.().catch((error: unknown) => {
      state.deps.log.warn(
        { jobId: job.id, error: String(error) },
        "cron: adopted notices await cleanup",
      );
    });
  }
}

async function executeMainSessionCronJob(
  state: CronServiceState,
  job: CronStoredJob,
  occurrence: ScheduledOccurrence,
  abortSignal: AbortSignal | undefined,
  assertCurrent: () => void,
  options?: ExecuteJobCoreOptions,
  sessionPreparation?: CronSessionRunPreparation,
): Promise<CronJobExecutionResult> {
  const text =
    job.payload.kind === "agentTurn"
      ? job.payload.message
      : job.payload.kind === "systemEvent"
        ? job.payload.text.trim()
        : undefined;
  if (!text) {
    return {
      status: "skipped",
      error: "main job requires non-empty systemEvent or agentTurn text",
    };
  }
  if (!state.deps.runSessionEvent) {
    return {
      status: "error",
      error: "Session event execution is unavailable; restart the Gateway and retry",
    };
  }
  const deliveryContext = await resolveMainSessionCronDeliveryContext(state, job);
  assertCurrent();
  await options?.assertRunCurrent?.();
  assertCurrent();
  return await state.deps.runSessionEvent({
    occurrence,
    waitForIdle: options?.waitForIdle,
    admissionSource: resolveCronRunAdmissionSource(job),
    sessionPreparation,
    deliveryAttemptFence: options?.deliveryAttemptFence ?? null,
    onExecutionStarted: options?.onExecutionStarted,
    onExecutionPhase: options?.onExecutionPhase,
    onPotentialSideEffects: options?.onPotentialSideEffects,
    onLaneWait: options?.onLaneWait,
    providerRunSlot: options?.providerRunSlot,
    executionIdentity: options?.executionIdentity,
    job,
    text,
    abortSignal,
    prepare: options?.assertRunCurrent,
    assertCurrent,
    deliveryContext,
    onReplyCommitted: options?.onReplyCommitted,
  });
}

async function executeDetachedCronJob(
  state: CronServiceState,
  job: CronStoredJob,
  occurrence: ScheduledOccurrence,
  abortSignal: AbortSignal | undefined,
  options?: ExecuteJobCoreOptions,
): Promise<
  CronRunOutcome &
    CronRunTelemetry &
    CronRunDeliveryResult &
    Pick<CronJobExecutionResult, "nextCheck">
> {
  const interrupted = () => {
    const error = abortErrorMessage(abortSignal);
    return {
      status: "error" as const,
      error,
      errorClassification: cronAbortErrorClassification(abortSignal),
      interruptedByRestart:
        resolveAgentRunAbortLifecycleFields(abortSignal).stopReason === "restart",
      diagnostics: createCronRunDiagnosticsFromError("cron-setup", error, {
        nowMs: state.deps.nowMs,
      }),
    };
  };
  if (job.payload.kind === "command") {
    if (!state.deps.runCommandJob) {
      const error = "cron command runner is not configured";
      return {
        status: "skipped",
        error,
        diagnostics: createCronRunDiagnosticsFromError("cron-preflight", error, {
          severity: "warn",
          nowMs: state.deps.nowMs,
        }),
      };
    }
    options?.onExecutionStarted?.();
    const res = await state.deps.runCommandJob({
      occurrence,
      deliveryAttemptFence: options?.deliveryAttemptFence ?? null,
      job,
      abortSignal,
    });
    if (
      abortSignal?.aborted &&
      !(
        abortSignal.reason instanceof Error &&
        abortSignal.reason.name === "TimeoutError" &&
        res.failureNotificationDetail?.kind === "command-timeout" &&
        res.failureNotificationDetail.mode === "wall-clock"
      )
    ) {
      return interrupted();
    }
    return {
      status: res.status,
      error: res.error,
      errorClassification: res.errorClassification,
      deliveryError: res.deliveryError,
      deliverySuppressionReason: res.deliverySuppressionReason,
      deliveryState: res.deliveryState,
      summary: res.summary,
      result: res.result,
      delivered: res.delivered,
      deliveryAttempted: res.deliveryAttempted,
      delivery: res.delivery,
      diagnostics: res.diagnostics,
      failureNotificationDetail: res.failureNotificationDetail,
    };
  }

  if (job.payload.kind !== "agentTurn") {
    const error = 'isolated job requires payload.kind="agentTurn" or "command"';
    return {
      status: "skipped",
      error,
      diagnostics: createCronRunDiagnosticsFromError("cron-preflight", error, {
        severity: "warn",
        nowMs: state.deps.nowMs,
      }),
    };
  }
  if (abortSignal?.aborted) {
    return interrupted();
  }

  const res = await state.deps.runIsolatedAgentJob({
    occurrence,
    manualRun: options?.manualRun,
    waitForIdle: options?.waitForIdle,
    deliveryAttemptFence: options?.deliveryAttemptFence ?? null,
    job,
    admissionSource: resolveCronRunAdmissionSource(job),
    message: job.payload.message,
    abortSignal,
    onSessionAbort: options?.onSessionAbort,
    onExecutionStarted: options?.onExecutionStarted,
    onExecutionPhase: options?.onExecutionPhase,
    onPotentialSideEffects: options?.onPotentialSideEffects,
    onLaneWait: options?.onLaneWait,
    providerRunSlot: options?.providerRunSlot,
    executionIdentity: options?.executionIdentity,
  });

  if (abortSignal?.aborted) {
    return {
      ...interrupted(),
      conflictNotice: res.conflictNotice,
      usage: res.usage,
      hadPotentialSideEffects: res.hadPotentialSideEffects,
      sessionId: res.sessionId,
      sessionKey: res.sessionKey,
    };
  }

  return {
    status: res.status,
    error: res.error,
    errorClassification: res.errorClassification,
    executionStarted: res.executionStarted,
    hadPotentialSideEffects: res.hadPotentialSideEffects,
    terminalAuthRecovery: res.terminalAuthRecovery,
    admissionDeferred: res.admissionDeferred,
    admissionDeferredReason: res.admissionDeferredReason,
    interruptedByRestart: res.interruptedByRestart,
    deliveryError: res.deliveryError,
    deliverySuppressionReason: res.deliverySuppressionReason,
    deliveryState: res.deliveryState,
    nextCheck: res.nextCheck,
    summary: res.summary,
    conflictNotice: res.conflictNotice,
    result: res.result,
    checks: res.checks,
    delivered: res.delivered,
    deliveryAttempted: res.deliveryAttempted,
    delivery: res.delivery,
    sessionId: res.sessionId,
    sessionKey: res.sessionKey,
    agentTerminal: res.agentTerminal,
    diagnostics: res.diagnostics,
    failureNotificationDetail: res.failureNotificationDetail,
    rateLimitResetAt: res.rateLimitResetAt,
    model: res.model,
    provider: res.provider,
    usage: res.usage,
  };
}
