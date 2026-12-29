import { keepsLearning } from "../../agents/knowledge-scribe-scope.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { firstCronActiveTimeInRange } from "../active-hours.js";
import { captureCronJobConfigRevision, resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronDeliveryMode } from "../delivery-defaults.js";
import { parseAbsoluteTimeMs } from "../parse.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import {
  CRON_ADMISSION_DEFERRED_RECEIPT_ERROR,
  isDeferredCronAdmission,
} from "../service/admission-deferred.js";
import {
  failureNotificationDeliveryFromJobState,
  finalizeCronFailureNotifications,
  resolveFailureAlert,
} from "../service/failure-alerts.js";
import {
  isJobEnabled,
  isRecurringTimeSchedule,
  recomputeSingleJobForMaintenance,
  resolveCronRestartRetryAtMs,
} from "../service/jobs-scheduling.js";
import { findCronRunRecoveryInDatabase } from "../service/run-history-recovery.js";
import type { CronJobPolicyContext } from "../service/state.js";
import { resolveCronJobTimeoutMs } from "../service/timeout-policy.js";
import { applyOutcomeToAuthoritativeJob } from "../service/timer-outcomes.js";
import { isDetachedCronSessionTarget } from "../session-target.js";
import type { CronJob } from "../types.js";
import { recordCronRunInDatabase, recordSettledCronUsageInDatabase } from "./run-history.kernel.js";
import {
  hasCronRunDeliveryStartedInDatabase,
  resolveCompletedCronDeliveryInDatabase,
} from "./run-receipt-delivery.js";
import type { CronRunReceiptDatabase } from "./run-receipt-read.js";
import {
  CRON_RUN_RECEIPT_TERMINAL_RETENTION,
  finishCronRunReceiptInDatabase,
} from "./run-receipt-store.js";
import { isCronRunTriggerStateRetiredInDatabase } from "./run-receipt-trigger-state.js";
import { cronRunResultHistory } from "./run-result.js";
import { createCronMutationLogger } from "./runtime-mutation.worker.js";
import { mutateCronRuntimeRowsInDatabase } from "./runtime-rows.kernel.js";
import type {
  CronRunEventPlan,
  CronRuntimeMutationContracts,
  CronRuntimeWorkerOperations,
} from "./runtime-worker.types.js";
import { settleCronStartupBatchInWorker } from "./scheduler-actor.worker.js";

export function countOneShotFailedAttemptsInDatabase(params: {
  database: Parameters<typeof finishCronRunReceiptInDatabase>[0]["database"];
  storeKey: string;
  job: CronJob;
  receiptId?: string;
}): number | undefined {
  const { job } = params;
  const scheduledAtMs = job.schedule.kind === "at" ? parseAbsoluteTimeMs(job.schedule.at) : null;
  if (scheduledAtMs === null) {
    return undefined;
  }
  let select = getNodeSqliteKysely<CronRunReceiptDatabase>(params.database)
    .selectFrom("cron_run_receipts")
    .select(["status", "started_at_ms"])
    .where("store_key", "=", params.storeKey)
    .where("job_id", "=", job.id)
    .where("status", "!=", "running");
  if (params.receiptId !== undefined) {
    select = select.where("receipt_id", "!=", params.receiptId);
  }
  const rows = executeSqliteQuerySync(params.database, select).rows;
  const failures = rows.filter((row) => row.status === "error");
  const reachesScheduledTime =
    rows.length < CRON_RUN_RECEIPT_TERMINAL_RETENTION - 1 ||
    rows.some((row) => row.started_at_ms < scheduledAtMs);
  if (!reachesScheduledTime || failures.length < (job.state.consecutiveErrors ?? 0)) {
    return undefined;
  }
  return failures.filter((row) => row.started_at_ms >= scheduledAtMs).length;
}

export function finalizeCronRunsInWorker(
  database: OpenClawStateDatabase,
  input: CronRuntimeWorkerOperations["cron.finalizeRuns"]["input"],
): CronRuntimeWorkerOperations["cron.finalizeRuns"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const policy = input.snapshot;
      const committed = mutateCronRuntimeRowsInDatabase({
        database: db,
        storeKey: input.storeKey,
        jobIds: new Set(policy.outcomes.map((completed) => completed.jobId)),
        mutate({ jobs, receiptSchema }) {
          const outcome: CronRuntimeMutationContracts["cron.finalizeRuns"]["outcome"] = {
            changed: false,
            upsertedJobs: [],
            removedJobs: [],
            eventPlans: [],
            notifications: [],
            logs: [],
          };
          const state: CronJobPolicyContext = {
            deps: {
              nowMs: () => policy.nowMs,
              cronConfig: policy.cronConfig,
              defaultAgentId: policy.defaultAgentId,
              resolveUserTimezone: () => policy.userTimezone,
              log: createCronMutationLogger(outcome.logs),
            },
          };
          for (const [outcomeIndex, completed] of policy.outcomes.entries()) {
            const receipt = completed.runReceipt;
            if (
              receipt &&
              !policy.receiptOnly &&
              completed.executionPending &&
              findCronRunRecoveryInDatabase({
                database: db,
                storeKey: input.storeKey,
                jobId: completed.jobId,
                startedAt: completed.startedAt,
                receiptId: receipt.receiptId,
              }).finalized
            ) {
              continue;
            }
            const admissionDeferred = isDeferredCronAdmission(completed.job, completed);
            const storedJob = jobs.get(completed.jobId);
            const timeoutMs = resolveCronJobTimeoutMs(completed.job);
            const remainingTimeoutMs =
              completed.remainingTimeoutMs ??
              (timeoutMs === undefined
                ? undefined
                : Math.max(0, timeoutMs - (completed.endedAt - completed.startedAt)));
            const retryAfterRestart =
              completed.interruptedByRestart === true &&
              !completed.hadPotentialSideEffects &&
              !completed.request &&
              receipt !== undefined &&
              storedJob !== undefined &&
              (remainingTimeoutMs === undefined || remainingTimeoutMs > 0) &&
              receipt.configRevision === resolveCronJobConfigRevision(storedJob) &&
              !hasCronRunDeliveryStartedInDatabase(db, receipt);
            if (
              receipt &&
              storedJob?.state.restartResume?.receiptId === receipt.receiptId &&
              (storedJob.state.restartResume.phase === "pending" ||
                completed.job.state.restartResume?.phase !== "running")
            ) {
              continue;
            }
            if (
              !policy.receiptOnly &&
              retryAfterRestart &&
              receipt &&
              storedJob &&
              storedJob.state.runningReceiptId === receipt.receiptId &&
              !completed.activeJobMarker?.scheduleMutated &&
              isDetachedCronSessionTarget(storedJob.sessionTarget) &&
              completed.sessionId &&
              resolveCronRestartRetryAtMs(storedJob, completed.startedAt, completed.endedAt) !==
                undefined
            ) {
              storedJob.state.restartRetryConsumed = { sessionId: completed.sessionId };
              storedJob.state.restartResume = {
                receiptId: receipt.receiptId,
                sessionId: completed.sessionId,
                phase: "pending",
                remainingTimeoutMs,
              };
              recordCronRunInDatabase(db, {
                ...cronRunResultHistory(
                  input.storeKey,
                  storedJob,
                  completed,
                  policy.defaultAgentId,
                ),
                status: "running",
                endedAt: undefined,
                lastEventAt: completed.endedAt,
                error: undefined,
                summary: "Waiting to resume after Gateway restart.",
                detail: {
                  kind: "cron-run",
                  storeKey: input.storeKey,
                  sessionId: completed.sessionId,
                  runId: completed.taskRunId ?? null,
                  runAtMs: completed.startedAt,
                  completionStatus: "unknown",
                },
              });
              outcome.upsertedJobs.push(storedJob);
              continue;
            }
            const pendingReceiptId =
              storedJob?.state.runningAtMs === undefined
                ? undefined
                : storedJob.state.runningReceiptId;
            const triggerStateRetired =
              receipt && isCronRunTriggerStateRetiredInDatabase({ database: db, handle: receipt });
            const deferResume = admissionDeferred && storedJob?.state.restartResume;
            if (
              receipt &&
              !deferResume &&
              !finishCronRunReceiptInDatabase({
                database: db,
                receiptSchema,
                handle: receipt,
                pendingReceiptId,
                executionPending: completed.executionPending,
                status: completed.interruptedByRestart
                  ? "interrupted"
                  : completed.status === "ok" && completed.triggerEval?.fired === false
                    ? "skipped"
                    : completed.status,
                finishedAtMs: completed.endedAt,
                error: admissionDeferred ? CRON_ADMISSION_DEFERRED_RECEIPT_ERROR : completed.error,
              })
            ) {
              continue;
            }
            if (policy.receiptOnly) {
              if (
                receipt &&
                !completed.executionPending &&
                completed.taskRunId &&
                completed.usage
              ) {
                recordSettledCronUsageInDatabase(db, {
                  storeKey: input.storeKey,
                  jobId: completed.jobId,
                  runId: completed.taskRunId,
                  usage: completed.usage,
                });
              }
              if (
                policy.lateEffectForRevision &&
                receipt &&
                storedJob &&
                !pendingReceiptId &&
                storedJob.state.lastRunAtMs === completed.startedAt &&
                captureCronJobConfigRevision(storedJob) === policy.lateEffectForRevision
              ) {
                finalizeCronFailureNotifications(state, {
                  job: storedJob,
                  alertConfig: resolveFailureAlert(state, storedJob, completed.delivery?.resolved),
                  result: { ...completed, hadPotentialSideEffects: true },
                  completionStatus: completed.completionStatus,
                  previousAlert: failureNotificationDeliveryFromJobState(storedJob),
                  deferredNotifications: outcome.notifications,
                });
                outcome.upsertedJobs.push(storedJob);
              }
              continue;
            }
            const currentJob = completed.activeJobMarker?.jobRemoved ? undefined : storedJob;
            const ownsRunningMarker =
              !receipt ||
              !currentJob?.state.runningReceiptId ||
              currentJob.state.runningReceiptId === receipt.receiptId;
            const job =
              currentJob && ownsRunningMarker ? currentJob : structuredClone(completed.job);
            if (admissionDeferred) {
              if (currentJob && ownsRunningMarker) {
                if (
                  (!completed.request?.preserveCadence || keepsLearning(currentJob)) &&
                  currentJob.schedule.kind !== "stream" &&
                  !currentJob.state.runningScheduleChangeId
                ) {
                  const previous = currentJob.state.admissionDeferred;
                  const attempts = (previous?.attempts ?? 0) + 1;
                  const backoffDeadline =
                    completed.endedAt + Math.min(300_000, 30_000 * 2 ** Math.min(attempts - 1, 4));
                  const windowOpening =
                    currentJob.schedule.kind === "at" &&
                    completed.admissionDeferredReason === "active-hours"
                      ? firstCronActiveTimeInRange(
                          currentJob.activeHours,
                          completed.endedAt,
                          backoffDeadline,
                          policy.userTimezone,
                        )
                      : undefined;
                  currentJob.state.admissionDeferred = {
                    reason:
                      completed.summary ??
                      completed.admissionDeferredReason ??
                      "Admission unavailable",
                    sinceMs:
                      previous && previous.attempts > 0 ? previous.sinceMs : completed.endedAt,
                    attempts,
                    retryAtMs: windowOpening ?? backoffDeadline,
                  };
                  if (completed.request?.preserveCadence && keepsLearning(currentJob)) {
                    currentJob.state.pacedNextRunAtMs = currentJob.state.nextRunAtMs =
                      currentJob.state.admissionDeferred.retryAtMs;
                  }
                  if (attempts === 5) {
                    state.deps.log.warn(
                      { jobId: currentJob.id, ...currentJob.state.admissionDeferred },
                      "cron: admission remains deferred",
                    );
                  }
                }
                const releasedRetryAtMs = completed.request?.releasedRetryAtMs;
                if (
                  releasedRetryAtMs !== undefined &&
                  !isJobEnabled(currentJob) &&
                  currentJob.state.nextRunAtMs === undefined &&
                  currentJob.state.forcePreservedNextRunAtMs === undefined &&
                  receipt?.configRevision === resolveCronJobConfigRevision(currentJob)
                ) {
                  currentJob.state.forcePreservedNextRunAtMs = releasedRetryAtMs;
                }
                delete currentJob.state.queuedAtMs;
                delete currentJob.state.runningAtMs;
                delete currentJob.state.runningReceiptId;
                delete currentJob.state.runningScheduleChangeId;
                if (deferResume && receipt) {
                  deferResume.phase = "pending";
                  currentJob.state.queuedAtMs = receipt.startedAtMs;
                }
                outcome.upsertedJobs.push(currentJob);
              }
              if (completed.request?.runId) {
                recordCronRunInDatabase(
                  db,
                  cronRunResultHistory(input.storeKey, job, completed, policy.defaultAgentId),
                );
                outcome.eventPlans.push({ outcomeIndex, job });
              }
              continue;
            }
            const quietTrigger =
              completed.status === "ok" && completed.triggerEval?.fired === false;
            const announcementRun =
              !quietTrigger && resolveCronDeliveryMode(completed.job) === "announce";
            const primaryDelivery = announcementRun
              ? resolveCompletedCronDeliveryInDatabase(
                  db,
                  job,
                  receipt,
                  completed.deliveryState?.delivered === true,
                )
              : undefined;
            const eventPlan: CronRunEventPlan = { outcomeIndex, job };
            const checkAt = job.state.nextRunAtMs;
            let triggeredCronRetryAfterMs: number | undefined;
            if (
              receipt &&
              currentJob === job &&
              job.state.runningReceiptId === receipt.receiptId &&
              completed.request?.preserveCadence &&
              (completed.hadPotentialSideEffects ||
                (completed.status === "ok" && completed.triggerEval?.fired === true)) &&
              !completed.interruptedByRestart &&
              isJobEnabled(job) &&
              isRecurringTimeSchedule(job.schedule) &&
              job.trigger &&
              job.pacing === undefined &&
              job.state.pacedNextRunAtMs === undefined &&
              job.state.startupCatchupAtMs === undefined &&
              !job.state.restartResume &&
              !job.state.restartRetryConsumed &&
              job.state.lastRunStatus === "error" &&
              checkAt !== undefined &&
              checkAt > completed.request.scheduleOwnershipAtMs &&
              (job.state.forcePreservedNextRunAtMs === undefined ||
                job.state.forcePreservedNextRunAtMs === checkAt) &&
              checkAt === completed.job.state.nextRunAtMs &&
              job.state.scheduleActivatedAtMs === completed.job.state.scheduleActivatedAtMs &&
              receipt.configRevision === captureCronJobConfigRevision(job) &&
              receipt.configRevision === captureCronJobConfigRevision(completed.job)
            ) {
              const priorRuns = getNodeSqliteKysely<CronRunReceiptDatabase>(db)
                .selectFrom("cron_run_receipts")
                .select([
                  "status",
                  "request_run_id",
                  "config_revision",
                  "started_at_ms",
                  "finished_at_ms",
                ])
                .where("store_key", "=", input.storeKey)
                .where("job_id", "=", job.id)
                .where("receipt_id", "!=", receipt.receiptId)
                .where("status", "!=", "running")
                .orderBy("cursor_id", "desc")
                .limit(1);
              const previous = executeSqliteQueryTakeFirstSync(db, priorRuns);
              if (
                previous?.status === "error" &&
                previous.config_revision === receipt.configRevision &&
                previous.started_at_ms === job.state.lastRunAtMs &&
                previous.started_at_ms >= (job.state.scheduleActivatedAtMs ?? 0) &&
                previous.started_at_ms < completed.startedAt &&
                previous.finished_at_ms !== null &&
                previous.finished_at_ms <= completed.startedAt &&
                job.updatedAtMs === previous.finished_at_ms
              ) {
                const scheduled =
                  previous.request_run_id === null
                    ? previous
                    : job.state.forcePreservedNextRunAtMs === checkAt
                      ? executeSqliteQueryTakeFirstSync(
                          db,
                          priorRuns.where("request_run_id", "is", null),
                        )
                      : undefined;
                if (
                  scheduled?.status === "error" &&
                  scheduled.config_revision === receipt.configRevision &&
                  scheduled.started_at_ms >= (job.state.scheduleActivatedAtMs ?? 0) &&
                  scheduled.finished_at_ms !== null &&
                  scheduled.finished_at_ms <= completed.request.scheduleOwnershipAtMs
                ) {
                  triggeredCronRetryAfterMs = scheduled.finished_at_ms;
                }
              }
            }
            const expiredSlot =
              completed.activeJobMarker?.scheduleMutated === true &&
              completed.job.trigger?.once === true &&
              checkAt !== undefined &&
              checkAt <= policy.nowMs &&
              checkAt === completed.job.state.nextRunAtMs &&
              cronSchedulingInputsEqual(completed.job, job);
            const shouldDelete = applyOutcomeToAuthoritativeJob(
              state,
              job,
              {
                ...completed,
                interruptedByRestart: completed.hadPotentialSideEffects
                  ? completed.interruptedByRestart
                  : retryAfterRestart,
              },
              {
                eventPlan,
                request: completed.request,
                deferredNotifications: currentJob && ownsRunningMarker ? outcome.notifications : [],
                triggerStateRetired,
                primaryDelivery,
                oneShotFailedAttempts: countOneShotFailedAttemptsInDatabase({
                  database: db,
                  storeKey: input.storeKey,
                  job,
                  receiptId: receipt?.receiptId,
                }),
                triggeredCronRetryAfterMs,
              },
            );
            const resume = job.state.restartResume;
            if (resume && receipt && resume.receiptId === receipt.receiptId) {
              delete job.state.restartResume;
            }
            if (currentJob && ownsRunningMarker) {
              if (shouldDelete) {
                outcome.removedJobs.push(job);
              } else {
                if (!(completed.request?.preserveCadence && !job.enabled)) {
                  if (expiredSlot) {
                    delete job.state.runningScheduleChangeId;
                  }
                  recomputeSingleJobForMaintenance(
                    state,
                    job,
                    {
                      nowMs: policy.nowMs,
                      recomputeExpired: Boolean(completed.request) || expiredSlot,
                      deferredNotifications: outcome.notifications,
                    },
                    { reservations: new Map(), isJobActive: () => false },
                  );
                }
                outcome.upsertedJobs.push(job);
              }
            } else {
              delete eventPlan.renewalOutcomeId;
            }
            const skippedOutsideActiveHours =
              !completed.request &&
              (completed.job.schedule.kind === "every" || completed.job.schedule.kind === "cron") &&
              completed.status === "skipped" &&
              completed.admissionDeferredReason === "active-hours" &&
              completed.executionStarted === false &&
              !completed.triggerEval &&
              !completed.deliveryAttempted &&
              !completed.delivered;
            if (!skippedOutsideActiveHours) {
              recordCronRunInDatabase(
                db,
                cronRunResultHistory(input.storeKey, job, completed, policy.defaultAgentId),
              );
            }
            outcome.eventPlans.push(eventPlan);
          }
          outcome.changed = outcome.upsertedJobs.length > 0 || outcome.removedJobs.length > 0;
          return {
            deleteJobIds: outcome.removedJobs.map((job) => job.id),
            upsertJobIds: outcome.upsertedJobs.map((job) => job.id),
            value: outcome,
          };
        },
      });
      if (policy.receiptOnly) {
        return { outcome: committed.value };
      }
      const settled = settleCronStartupBatchInWorker(database, input.storeKey, policy.nowMs);
      committed.value.upsertedJobs.push(...settled.jobs);
      committed.value.notifications.push(...settled.notifications);
      committed.value.logs.push(...settled.logs);
      committed.value.changed ||= settled.jobs.length > 0;
      return { outcome: committed.value };
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.run-finalization" },
  );
}
