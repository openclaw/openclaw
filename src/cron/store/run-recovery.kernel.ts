import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { STARTUP_INTERRUPTED_ERROR } from "../execution-error-constants.js";
import { cronRunLogEntryToDetail } from "../run-history-detail.js";
import { createCronExecutionId } from "../run-id.js";
import { failureNotificationDeliveryFromJobState } from "../service/failure-alerts.js";
import {
  isJobEnabled,
  isLegacyCronSlot,
  isRecurringTimeSchedule,
  recomputeJobNextRunAtMs,
  resolveCronRestartRetryAtMs,
} from "../service/jobs-scheduling.js";
import { resolveForcePreservedOneShotAtMs } from "../service/one-shot-schedule.js";
import { findCronRunRecoveryInDatabase } from "../service/run-history-recovery.js";
import { resolveCronRunReceiptTerminalStatus } from "../service/run-receipts.js";
import {
  markInterruptedStartupRun,
  restoreFinalizedStartupRun,
} from "../service/startup-run-repair.js";
import type { CronJobPolicyContext, DeferredCronNotifications } from "../service/state.js";
import { resolveDeliveryState } from "../service/timer-trigger.js";
import type { CronJob } from "../types.js";
import { deleteCronJobRowInDatabase, updateCronRuntimeRow } from "./row-codec.js";
import {
  recordCronRunInDatabase,
  recordSkippedCronRequestInDatabase,
} from "./run-history.kernel.js";
import { resolveCompletedCronDeliveryInDatabase } from "./run-receipt-delivery.js";
import { finishCronRunReceiptInDatabase } from "./run-receipt-store.js";
import { isCronRunTriggerStateRetiredInDatabase } from "./run-receipt-trigger-state.js";
import type { CronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import type { CronRunReceipt } from "./run-receipt.types.js";
import type { InterruptedStartupRun } from "./run-recovery.types.js";
import { parseCronScheduledRunId } from "./run-request-id.js";

function recordInterruptedRun(params: {
  database: EngineConnection;
  storeKey: string;
  interrupted: InterruptedStartupRun;
  nowMs: number;
  job?: CronJob;
  receipt?: CronRunReceipt;
  taskRunId?: string;
}): InterruptedStartupRun {
  const { database, storeKey, job, receipt, nowMs } = params;
  const publicRunId = receipt?.requestRunId?.trim();
  const interrupted = { ...params.interrupted, ...(publicRunId ? { runId: publicRunId } : {}) };
  const prefix = createCronExecutionId(interrupted.jobId, interrupted.runAtMs);
  const runId = params.taskRunId ?? `${prefix}:${receipt?.receiptId ?? "interrupted"}`;
  recordCronRunInDatabase(database, {
    storeKey,
    jobId: interrupted.jobId,
    runId,
    agentId: receipt?.agentId ?? job?.agentId,
    startedAt: interrupted.runAtMs,
    endedAt: nowMs,
    status: "failed",
    error: STARTUP_INTERRUPTED_ERROR,
    detail: cronRunLogEntryToDetail(
      {
        ts: nowMs,
        jobId: interrupted.jobId,
        action: "finished",
        status: "error",
        completionStatus: "failed",
        error: STARTUP_INTERRUPTED_ERROR,
        delivered: false,
        deliveryStatus: interrupted.deliveryStatus ?? "unknown",
        deliveryError:
          (interrupted.deliveryStatus ?? "unknown") === "unknown"
            ? STARTUP_INTERRUPTED_ERROR
            : undefined,
        failureNotificationDelivery: job ? failureNotificationDeliveryFromJobState(job) : undefined,
        runId: interrupted.runId,
        runAtMs: interrupted.runAtMs,
        durationMs: interrupted.durationMs,
        nextRunAtMs: job?.state.nextRunAtMs,
      },
      { storeKey },
    ),
  });
  return interrupted;
}

export function recoverCronJobInDatabase(
  params: {
    state: CronJobPolicyContext;
    storeKey: string;
    database: OpenClawStateDatabase;
    receiptSchema: CronRunReceiptWriteSchema;
    notifications: DeferredCronNotifications;
  } & ({ job: CronJob; receipt?: CronRunReceipt } | { job?: undefined; receipt: CronRunReceipt }),
): { removed?: true; interrupted?: InterruptedStartupRun; skipStartupCatchup?: true } {
  const { state, database, storeKey, job, receipt, notifications } = params;
  const nowMs = state.deps.nowMs();
  const pendingReceiptId =
    job?.state.runningAtMs === undefined ? undefined : job.state.runningReceiptId;
  const finishReceipt = (
    status: Exclude<CronRunReceipt["status"], "running">,
    atMs: number,
    error?: string,
  ) => {
    if (receipt) {
      finishCronRunReceiptInDatabase({
        database: database.db,
        receiptSchema: params.receiptSchema,
        handle: receipt,
        pendingReceiptId,
        status,
        finishedAtMs: atMs,
        error,
      });
    }
  };
  const recoverUnmarkedReceipt = (pendingReceipt: CronRunReceipt) => {
    const task = findCronRunRecoveryInDatabase({
      database: database.db,
      storeKey,
      jobId: pendingReceipt.jobId,
      startedAt: pendingReceipt.startedAtMs,
      receiptId: pendingReceipt.receiptId,
    });
    if (task.finalized) {
      finishReceipt(
        resolveCronRunReceiptTerminalStatus(
          task.finalized.entry.status,
          task.finalized.triggerEval?.fired,
        ),
        task.finalized.entry.ts,
        task.finalized.entry.error,
      );
      return {};
    }
    const interrupted = recordInterruptedRun({
      database: database.db,
      storeKey,
      receipt: pendingReceipt,
      taskRunId: task.taskRunId,
      nowMs,
      interrupted: {
        jobId: pendingReceipt.jobId,
        runAtMs: pendingReceipt.startedAtMs,
        durationMs: Math.max(0, nowMs - pendingReceipt.startedAtMs),
      },
    });
    finishReceipt("interrupted", nowMs, STARTUP_INTERRUPTED_ERROR);
    return { interrupted };
  };
  if (!job) {
    return recoverUnmarkedReceipt(receipt);
  }
  const previousEnabled = job.enabled ?? true;
  const runningAtMs = job.state.runningAtMs;
  const resume = job.state.restartResume;
  if (
    resume?.phase === "pending" &&
    receipt?.receiptId === resume.receiptId &&
    receipt.configRevision === resolveCronJobConfigRevision(job) &&
    receipt.deliveryNotStarted === true &&
    isJobEnabled(job) &&
    (resume.remainingTimeoutMs === undefined || resume.remainingTimeoutMs > 0)
  ) {
    job.state.queuedAtMs = receipt.startedAtMs;
    delete job.state.runningAtMs;
    delete job.state.runningReceiptId;
    updateCronRuntimeRow(database.db, storeKey, job, previousEnabled);
    return { skipStartupCatchup: true };
  }
  if (runningAtMs === undefined) {
    if (job.state.queuedAtMs !== undefined) {
      const timed = receipt && parseCronScheduledRunId(receipt.receiptId);
      if (timed && timed.storeKey === storeKey && timed.jobId === job.id && isJobEnabled(job)) {
        return {};
      }
      const error = "cron: queued request lost its launch context";
      recordSkippedCronRequestInDatabase(database.db, {
        storeKey,
        jobId: job.id,
        receiptId: receipt?.receiptId,
        agentId: receipt?.agentId,
        startedAt: job.state.queuedAtMs,
        endedAt: nowMs,
        error,
        nextRunAtMs: job.state.nextRunAtMs,
      });
      delete job.state.queuedAtMs;
      delete job.state.restartResume;
      finishReceipt("skipped", nowMs, error);
      updateCronRuntimeRow(database.db, storeKey, job, previousEnabled);
    } else if (receipt) {
      delete job.state.restartResume;
      updateCronRuntimeRow(database.db, storeKey, job, previousEnabled);
      return recoverUnmarkedReceipt(receipt);
    } else if (job.state.nextRunAtMs !== undefined && isLegacyCronSlot(job)) {
      recomputeJobNextRunAtMs({
        state,
        job,
        nowMs: job.state.nextRunAtMs,
        deferredNotifications: notifications,
      });
      updateCronRuntimeRow(database.db, storeKey, job, previousEnabled);
    }
    return {};
  }

  const task = findCronRunRecoveryInDatabase({
    database: database.db,
    jobId: job.id,
    startedAt: runningAtMs,
    storeKey,
    receiptId: job.state.runningReceiptId ?? receipt?.receiptId,
  });
  const receiptId = job.state.runningReceiptId ?? receipt?.receiptId ?? task.receiptId;
  const preservedOccurrenceAtMs =
    receipt?.receiptId === pendingReceiptId &&
    receipt?.startedAtMs === runningAtMs &&
    !parseCronScheduledRunId(receipt.receiptId)
      ? isRecurringTimeSchedule(job.schedule) &&
        job.state.restartRetryConsumed &&
        receipt.configRevision === resolveCronJobConfigRevision(job)
        ? job.state.nextRunAtMs
        : resolveForcePreservedOneShotAtMs(job)
      : undefined;
  const finalized = task.finalized;
  const primaryDelivery =
    finalized?.triggerEval?.fired !== false &&
    finalized?.entry.deliveryStatus !== "not-requested" &&
    receiptId
      ? resolveCompletedCronDeliveryInDatabase(
          database.db,
          job,
          { receiptId, storeKey, jobId: job.id, startedAtMs: runningAtMs },
          finalized?.entry.delivered === true,
        )
      : undefined;
  const restored = finalized
    ? restoreFinalizedStartupRun({
        state,
        job,
        runningAtMs,
        primaryDelivery,
        preservedOccurrenceAtMs,
        entry: finalized.entry,
        triggerStateRetired: receiptId
          ? isCronRunTriggerStateRetiredInDatabase({
              database: database.db,
              handle: { receiptId, storeKey, jobId: job.id, startedAtMs: runningAtMs },
            })
          : false,
        scriptResult: finalized.scriptResult,
        triggerEval: finalized.triggerEval,
        deferredNotifications: notifications,
      })
    : undefined;
  let interrupted: InterruptedStartupRun | undefined;
  if (!restored) {
    const unsent =
      !primaryDelivery &&
      receipt?.receiptId === receiptId &&
      receipt?.deliveryNotStarted === true &&
      receipt.configRevision === resolveCronJobConfigRevision(job) &&
      (job.payload.kind === "agentTurn" || job.payload.kind === "systemEvent")
        ? resolveDeliveryState({
            job,
            runStatus: "error",
            deliveryAttempted: true,
            deliveryNotStarted: true,
          })
        : undefined;
    interrupted = markInterruptedStartupRun({
      state,
      job,
      runningAtMs,
      primaryDelivery: primaryDelivery ?? (unsent?.status === "unknown" ? undefined : unsent),
      preservedOccurrenceAtMs,
      nowMs,
      restartRetryAtMs:
        receipt &&
        parseCronScheduledRunId(receipt.receiptId) &&
        receipt.deliveryNotStarted === true &&
        receipt.configRevision === resolveCronJobConfigRevision(job) &&
        !job.state.runningScheduleChangeId
          ? resolveCronRestartRetryAtMs(job, runningAtMs, nowMs)
          : undefined,
    });
    if (job.enabled && job.state.nextRunAtMs === undefined) {
      recomputeJobNextRunAtMs({ state, job, nowMs, deferredNotifications: notifications });
    }
    interrupted = recordInterruptedRun({
      database: database.db,
      storeKey,
      job,
      receipt,
      taskRunId: task.taskRunId,
      interrupted: { ...interrupted, deliveryStatus: unsent?.status },
      nowMs,
    });
  }
  finishReceipt(
    restored && finalized
      ? resolveCronRunReceiptTerminalStatus(finalized.entry.status, finalized.triggerEval?.fired)
      : "interrupted",
    restored && finalized ? finalized.entry.ts : nowMs,
    restored && finalized ? finalized.entry.error : STARTUP_INTERRUPTED_ERROR,
  );
  delete job.state.restartResume;
  if (restored?.shouldDelete) {
    deleteCronJobRowInDatabase(database.db, storeKey, job.id);
    return { removed: true, skipStartupCatchup: true };
  }
  updateCronRuntimeRow(database.db, storeKey, job, previousEnabled);
  return {
    ...(interrupted ? { interrupted } : {}),
    ...(restored?.replacementAtMs === undefined && interrupted?.replacementAtMs === undefined
      ? { skipStartupCatchup: true }
      : {}),
  };
}
