import { setTimeout as delay } from "node:timers/promises";
import { resolveAgentRunErrorLifecycleFields } from "../../agents/run-termination.js";
import { isOperatorAuthorityUnavailable } from "../../infra/operator-authority-error.js";
import { isSqliteLockError } from "../../infra/sqlite-error-diagnostics.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-error.js";
import { waitForSessionRunIdle } from "../../sessions/session-controller.wait.js";
import type { createDeferredCore } from "../../shared/deferred.js";
import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import { clearCronJobActive, isCronActiveJobMarkerCurrent } from "../active-jobs.js";
import { describeUnavailableCronAgent } from "../agent-availability.js";
import { resolveCronReplacementRevision } from "../config-revision.js";
import { cronEventPayload } from "../event-source.js";
import { CRON_QUEUED_JOB_REMOVED } from "../execution-error-constants.js";
import { parseAbsoluteTimeMs } from "../parse.js";
import { isPluginCommandCronJob } from "../plugin-command-schedule.js";
import { resolveCronContinuationSessionKey } from "../session-target.js";
import { cronSourceIdentity, ownsCronSource } from "../source-schedule.js";
import type { CronQueuedRun } from "../store/run-queue.types.js";
import { hasUnstartedCronAdmission } from "./admission-deferred.js";
import { normalizeCronRunErrorText } from "./execution-errors.js";
import { isJobEnabled } from "./jobs-scheduling.js";
import { assertExecutionPolicy } from "./jobs-validation.js";
import { blockedByOpenClawIdReset } from "./openclaw-id-impact.js";
import { clearManualCronJobActive, markManualCronJobActive } from "./ops-shared.js";
import type { createCronExtraRunCharge } from "./provider-backoff.js";
import { createCronRunHandle } from "./run-history.js";
import type { CronRunOptions as RunOptions } from "./run-queue-requests.js";
import { awaitCronRunQueueTurn, wakeCronRunQueues } from "./run-queue-wake.js";
import { createCronReceiptExecutionIdentity, markServiceCronJobActive } from "./run-receipts.js";
import { applyCronRuntimeRowsToState } from "./runtime-publication.js";
import {
  emit,
  isImmediateCronRunMode,
  type CronRunResult,
  type CronServiceState,
} from "./state.js";
import { ensureLoaded } from "./store.js";
import type { ConditionFiredRunSlot, ConditionFiredWait } from "./timer-execution-timeout.js";
import { authorCronRunCompletion, executeJobCoreWithTimeout } from "./timer-job-runner.js";
import { maybeNotifyIsolatedAgentSetupTimeout } from "./timer-notifications.js";
import { finalizeCompletedCronRunOutcomes } from "./timer-outcome-finalization.js";
import { noticeExposureThroughMs, preparesCronSessionEvents } from "./timer-session-route.js";

export type CronLaunchContext = {
  job: CronQueuedRun["job"];
  receipt: CronQueuedRun["runReceipt"];
  context: OpenClawStateWorkerContext;
  options: RunOptions;
  generation: number;
  batch: { notified: boolean };
  started?: boolean;
  preparation?: { agentId: string; controller: AbortController };
  eventTransferred?: boolean;
  removeCancellation?: () => void;
  completion: ReturnType<typeof createDeferredCore<CronRunResult>>;
  activation: ReturnType<typeof createDeferredCore<void>>;
  receiptSettlement?: Promise<void>;
};

async function takeRunSlot(
  state: CronServiceState,
  run: CronQueuedRun,
  pending: CronLaunchContext,
  wait: ConditionFiredWait & {
    parkProvider?: string;
    replacement?: { pending: Promise<void>; marker: { ready: boolean } };
    onGranted: (extra: boolean) => void;
  },
): Promise<ConditionFiredRunSlot> {
  const { context } = pending;
  const signal = wait.signal ?? new AbortController().signal;
  const ended = () =>
    signal.aborted || (state.lifecycleGeneration !== pending.generation && !state.handedOver);
  let parkProvider = wait.parkProvider;
  let expectedRevision: string | undefined;
  const reconcile = async (parkForReplacement: boolean) => {
    const { job, runSlot, stale } = await runOpenClawStateWorkerOperation(context, (scope) =>
      scope.execute({
        type: "cron.reconcileRunSlot",
        input: {
          storeKey: state.deps.storeKey,
          jobId: run.job.id,
          receiptId: run.runReceipt.receiptId,
          parkProvider,
          parkForReplacement,
          expectedRevision,
        },
      }),
    );
    parkProvider = undefined;
    if (job && parkForReplacement) {
      expectedRevision = resolveCronReplacementRevision(job);
    }
    if (job && (runSlot || parkForReplacement)) {
      wait.onGranted(runSlot && job.state.extraRunSlotReceiptId === run.runReceipt.receiptId);
    }
    if (job) {
      applyCronRuntimeRowsToState(state, [job]);
      void state.op.then(() => wakeCronRunQueues(state));
    }
    return stale ? "stale" : runSlot;
  };
  const settle = async (park = false) => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await reconcile(park);
      } catch (error) {
        if (
          !wait.replacement ||
          attempt >= 2 ||
          !isSqliteLockError(error) ||
          hasSqliteWorkerOutcomeUnknown(error)
        ) {
          throw error;
        }
        await delay(50 * (attempt + 1), undefined, { signal });
      }
    }
  };
  if (wait.replacement) {
    const { pending: replacement } = wait.replacement;
    void replacement.catch(() => {});
    const parked = await settle(true);
    signal.throwIfAborted();
    if (parked !== false || ended()) {
      return "stopped";
    }
    await replacement;
    signal.throwIfAborted();
    wait.replacement.marker.ready = true;
  }
  let next: ReturnType<typeof awaitCronRunQueueTurn> | undefined;
  let waited = false;
  try {
    while (!ended()) {
      next = awaitCronRunQueueTurn(state, signal);
      const answer = await settle().catch((error: unknown) => {
        if (wait.replacement || pending.options.streamBatch !== undefined) {
          throw error;
        }
        state.deps.log.warn(
          { jobId: run.job.id, err: String(error) },
          "cron: run slot request failed; still waiting",
        );
        return false as const;
      });
      if (answer === true) {
        return "taken";
      }
      if (answer === "stale") {
        return waited || wait.replacement || wait.parkProvider !== undefined ? "stopped" : "taken";
      }
      if (!waited) {
        waited = true;
        wait.onWait?.(true);
        if (wait.replacement) {
          wakeCronRunQueues(state);
        }
      }
      await next.turn;
    }
    return "stopped";
  } finally {
    next?.cancel();
    if (waited) {
      wait.onWait?.(false);
    }
  }
}

export async function launchCronRun(
  state: CronServiceState,
  entry: CronQueuedRun,
  pending: CronLaunchContext,
  charge: ReturnType<typeof createCronExtraRunCharge>,
  cancel: (reason: string) => Promise<void>,
) {
  const { options } = pending;
  const continuationSession = resolveCronContinuationSessionKey(entry.job);
  if (continuationSession) {
    await waitForSessionRunIdle(continuationSession, undefined, {
      signal: state.schedulerScope.signal,
    });
  }
  await ensureLoaded(state);
  pending.context.admission.assertCurrent();
  options.onExit?.commitGuard();
  const current = state.store?.jobs.find((job) => job.id === entry.job.id);
  const force = options.mode === "force" || options.onExit !== undefined;
  const unavailable =
    state.deps.isAgentAvailable?.(entry.runReceipt.agentId, {
      deletionBlocked: false,
    }) === false;
  const retiredByThisLaunch =
    isPluginCommandCronJob(current ?? entry.job) &&
    !isJobEnabled(entry.job) &&
    current?.updatedAtMs === entry.job.updatedAtMs;
  const disabledBeforeLaunch =
    current !== undefined &&
    isJobEnabled(pending.job) &&
    !isJobEnabled(current) &&
    !retiredByThisLaunch;
  if (
    state.stopped ||
    pending.generation !== state.lifecycleGeneration ||
    !current ||
    unavailable ||
    blockedByOpenClawIdReset(state, current, entry.job) ||
    disabledBeforeLaunch ||
    current.state.runningReceiptId !== entry.runReceipt.receiptId ||
    (options.event && cronSourceIdentity(current) !== options.event.input.sourceIdentity) ||
    (!force && ((!isJobEnabled(current) && !retiredByThisLaunch) || current.state.autoDisabled)) ||
    (options.streamScheduleKey !== undefined &&
      !ownsCronSource(current, options.streamScheduleKey, options.streamSourceIdentity ?? ""))
  ) {
    await cancel(
      unavailable
        ? describeUnavailableCronAgent(entry.runReceipt.agentId)
        : !current
          ? CRON_QUEUED_JOB_REMOVED
          : disabledBeforeLaunch
            ? "cron: job disabled before launch"
            : "cron: job became ineligible before launch",
    );
    return;
  }
  const manual = options.source === "manual" || options.source === "event";
  const admittedJob = structuredClone(continuationSession ? current : entry.job);
  if (options.onExit) {
    admittedJob.enabled = false;
  }
  const executionJob = structuredClone(admittedJob);
  if (executionJob.state.restartResume) {
    executionJob.agentId = entry.runReceipt.agentId;
  }
  if (manual) {
    delete executionJob.state.restartResume;
  }
  if (manual && executionJob.state.restartRetryConsumed) {
    executionJob.state.restartRetryConsumed = true;
  }
  executionJob.payload = options.event
    ? cronEventPayload(entry.job, options.event.input)
    : (options.onExit?.payload?.(structuredClone(entry.job)) ??
      options.payload ??
      executionJob.payload);
  if (options.payload) {
    delete executionJob.operatorSource;
  }
  if (options.delivery) {
    const configured = executionJob.delivery;
    executionJob.delivery = {
      mode: "announce",
      ...configured,
      ...options.delivery,
      ...(configured?.target === "owner"
        ? { target: "owner", to: undefined, threadId: undefined }
        : {}),
      ...(configured?.accountId ? { accountId: configured.accountId } : {}),
      ...(configured?.mode === "none" ? { mode: "none" } : {}),
      ...(configured?.directPolicy === "block" ? { directPolicy: "block" } : {}),
    };
    assertExecutionPolicy(executionJob);
  }
  if (isImmediateCronRunMode(options.mode)) {
    executionJob.state.nextRunAtMs = options.scheduleOwnershipAtMs;
  } else if (
    executionJob.schedule.kind === "at" &&
    executionJob.state.startupCatchupAtMs !== undefined &&
    !executionJob.state.restartRetryConsumed
  ) {
    const scheduledAtMs = parseAbsoluteTimeMs(executionJob.schedule.at) ?? undefined;
    const { lastRunAtMs, scheduleActivatedAtMs } = executionJob.state;
    executionJob.state.nextRunAtMs =
      scheduledAtMs !== undefined && lastRunAtMs !== undefined && lastRunAtMs >= scheduledAtMs
        ? Math.max(scheduledAtMs, scheduleActivatedAtMs ?? scheduledAtMs)
        : scheduledAtMs;
  }
  const activeJobMarker = manual
    ? markManualCronJobActive(state, entry.job, entry.runReceipt)
    : markServiceCronJobActive(entry.job, entry.runReceipt);
  if (
    activeJobMarker &&
    executionJob.schedule.kind === "at" &&
    preparesCronSessionEvents(executionJob)
  ) {
    activeJobMarker.exposedNoticeThroughMs = noticeExposureThroughMs(executionJob);
    activeJobMarker.unreadNoticeThroughMs = isJobEnabled(executionJob)
      ? entry.runReceipt.startedAtMs
      : executionJob.state.unreadNoticeThroughMs;
  }
  const taskRunId = createCronRunHandle({
    state,
    job: entry.job,
    startedAt: entry.runReceipt.startedAtMs,
    runReceipt: entry.runReceipt,
    publicRunId: options.runId,
  }).runId;
  emit(state, {
    jobId: entry.job.id,
    job: entry.job,
    action: "started",
    runAtMs: entry.runReceipt.startedAtMs,
  });
  if (state.stopped || pending.generation !== state.lifecycleGeneration) {
    await cancel("cron service stopped before execution");
    if (manual) {
      clearManualCronJobActive(state, entry.job.id, activeJobMarker);
    } else {
      clearCronJobActive(entry.job.id, activeJobMarker);
    }
    return;
  }
  pending.removeCancellation?.();
  pending.started = true;
  pending.activation.resolve();
  const onExit = options.onExit;
  let result: Awaited<ReturnType<typeof executeJobCoreWithTimeout>>;
  try {
    result = await executeJobCoreWithTimeout(state, executionJob, {
      runId: taskRunId,
      manualRun: options.manualRun,
      migrationPending: entry.migrationPending,
      activeJobMarker,
      streamBatch: options.streamBatch,
      streamScheduleKey: options.streamScheduleKey,
      streamSourceIdentity: options.streamSourceIdentity,
      withReleasedSlot: async (replacement, signal, onWait) => {
        if (!activeJobMarker) {
          return await replacement;
        }
        const parked = { receiptId: entry.runReceipt.receiptId, ready: false };
        activeJobMarker.replacementWait = parked;
        try {
          const slot = await takeRunSlot(state, entry, pending, {
            signal,
            replacement: { pending: replacement, marker: parked },
            onWait,
            onGranted: charge.onGranted,
          });
          signal.throwIfAborted();
          if (slot !== "taken") {
            throw new Error("Automation changed during Gateway reload");
          }
        } finally {
          delete activeJobMarker.replacementWait;
        }
      },
      onConditionFired: (wait) =>
        takeRunSlot(state, entry, pending, { ...wait, onGranted: charge.onGranted }),
      providerRunSlot: {
        tryStart: charge.tryStart,
        wait: async (provider, signal) => {
          while (!charge.tryStart(provider)) {
            const slot = await takeRunSlot(state, entry, pending, {
              signal,
              parkProvider: provider,
              onGranted: charge.onGranted,
            });
            if (slot === "stopped") {
              signal.throwIfAborted();
              throw new Error("Automation stopped while waiting for a provider run slot");
            }
          }
        },
      },
      onProviderAttempt: charge.move,
      runReceipt: entry.runReceipt,
      runReceiptContext: pending.context,
      executionIdentity: createCronReceiptExecutionIdentity(
        state,
        entry.runReceipt,
        pending.context,
        executionJob.state.restartResume?.phase === "running",
      ),
      ...(onExit
        ? {
            idleAdmission: {
              signal: onExit.signal,
              assertCurrent: () => {
                onExit.commitGuard();
                if (activeJobMarker?.messageSourceAuthorityRevoked) {
                  throw new Error("cron on-exit source changed while awaiting idle execution");
                }
              },
            },
          }
        : {}),
    });
  } catch (error) {
    result = authorCronRunCompletion(executionJob, {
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
    });
  }
  if (result.executionSettlement) {
    void result.executionSettlement.then(charge.release, charge.release);
  } else {
    charge.release();
  }
  options.onTriggerDisposition?.(
    hasUnstartedCronAdmission(result) && result.admissionDeferredReason === "busy"
      ? "busy"
      : result.status === "error"
        ? "error"
        : result.status !== "ok"
          ? "dropped"
          : !executionJob.trigger || result.triggerEval?.fired
            ? "fired"
            : "dropped",
  );
  let terminalSettlement: Promise<void> | undefined;
  const finalized = await finalizeCompletedCronRunOutcomes(
    state,
    [
      {
        ...result,
        manualRun: options.source === "manual" && !options.event,
        unreadNoticeThroughMs: activeJobMarker?.unreadNoticeThroughMs,
        exposedNoticeThroughMs: activeJobMarker?.exposedNoticeThroughMs,
        jobId: entry.job.id,
        job: admittedJob,
        taskRunId,
        activeJobMarker,
        runReceipt: entry.runReceipt,
        runReceiptContext: pending.context,
        startedAt: entry.runReceipt.startedAtMs,
        endedAt: state.deps.nowMs(),
        ...(manual
          ? {
              request: {
                executionJob,
                preserveCadence: isImmediateCronRunMode(options.mode),
                onExitWatcherCompletion: options.onExit !== undefined,
                scheduleOwnershipAtMs:
                  options.scheduleOwnershipAtMs ?? entry.runReceipt.startedAtMs,
                runId: options.runId,
                terminalTracker: options.runId ? options.terminalTracker : undefined,
              },
            }
          : {}),
      },
    ],
    {
      discardWhenStopped: true,
      onReceiptSettlement: (settlement, terminal = settlement) => {
        pending.receiptSettlement = settlement;
        terminalSettlement = terminal;
      },
    },
  );
  if (
    !manual &&
    !pending.batch.notified &&
    (finalized.length ||
      (result.executionSettlement &&
        result.isolatedAgentSetupTimeout &&
        (!state.stopped || state.handedOver) &&
        isCronActiveJobMarkerCurrent(activeJobMarker)))
  ) {
    pending.batch.notified = maybeNotifyIsolatedAgentSetupTimeout(state, {
      ...result,
      jobId: entry.job.id,
      job: executionJob,
    });
  }
  pending.removeCancellation?.();
  if (options.runId && !options.terminalTracker?.emitted && terminalSettlement) {
    void terminalSettlement.then(
      () => pending.completion.resolve({ ok: true, ran: true }),
      (error: unknown) => pending.completion.reject(error),
    );
  } else {
    pending.completion.resolve({ ok: true, ran: true });
  }
}
