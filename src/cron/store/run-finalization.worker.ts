import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { firstCronActiveTimeInRange } from "../active-hours.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import { resolveCronDeliveryMode } from "../delivery-defaults.js";
import {
  cronRunRecordToRunLogEntry,
  cronRunRecordToScriptEvidence,
} from "../run-history-detail.js";
import { selectCronRunHistoryPage } from "../run-history.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import { compareCronJobWithScript, MAX_COMPARED_RUNS } from "../script-offer.js";
import {
  CRON_ADMISSION_DEFERRED_RECEIPT_ERROR,
  isDeferredCronAdmission,
} from "../service/admission-deferred.js";
import { recomputeSingleJobForMaintenance } from "../service/jobs-scheduling.js";
import { acceptsCronScriptPayload } from "../service/jobs.js";
import { findCronRunRecoveryInDatabase } from "../service/run-history-recovery.js";
import type { CronJobPolicyContext } from "../service/state.js";
import { applyOutcomeToAuthoritativeJob } from "../service/timer-outcomes.js";
import { readNewestCronRunRecordsInDatabase } from "./run-history-read.worker.js";
import { recordCronRunInDatabase } from "./run-history.kernel.js";
import {
  hasCronRunDeliveryStartedInDatabase,
  resolveCompletedCronDeliveryInDatabase,
} from "./run-receipt-delivery.js";
import { finishCronRunReceiptInDatabase } from "./run-receipt-store.js";
import { isCronRunTriggerStateRetiredInDatabase } from "./run-receipt-trigger-state.js";
import { cronRunResultHistory } from "./run-result.js";
import { createCronMutationLogger } from "./runtime-mutation.worker.js";
import { mutateCronRuntimeRowsInDatabase } from "./runtime-rows.kernel.js";
import type {
  CronRuntimeMutationContracts,
  CronRuntimeWorkerOperations,
} from "./runtime-worker.types.js";
import { settleCronStartupBatchInWorker } from "./scheduler-actor.worker.js";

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
            const retryAfterRestart =
              completed.interruptedByRestart === true &&
              !completed.request &&
              receipt !== undefined &&
              storedJob !== undefined &&
              receipt.configRevision === resolveCronJobConfigRevision(storedJob) &&
              !hasCronRunDeliveryStartedInDatabase(db, receipt);
            const pendingReceiptId =
              storedJob?.state.runningAtMs === undefined
                ? undefined
                : storedJob.state.runningReceiptId;
            const triggerStateRetired =
              receipt && isCronRunTriggerStateRetiredInDatabase({ database: db, handle: receipt });
            if (
              receipt &&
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
                  !completed.request?.preserveCadence &&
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
                    sinceMs: previous?.sinceMs ?? completed.endedAt,
                    attempts,
                    retryAtMs: windowOpening ?? backoffDeadline,
                    activeHoursEligibleAtMs: previous?.activeHoursEligibleAtMs,
                  };
                  if (attempts === 5) {
                    state.deps.log.warn(
                      { jobId: currentJob.id, ...currentJob.state.admissionDeferred },
                      "cron: admission remains deferred",
                    );
                  }
                }
                delete currentJob.state.queuedAtMs;
                delete currentJob.state.runningAtMs;
                delete currentJob.state.runningReceiptId;
                delete currentJob.state.runningScheduleChangeId;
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
            const checkAt = job.state.nextRunAtMs;
            const matchedSlot =
              completed.activeJobMarker?.scheduleMutated === true &&
              completed.job.trigger?.once === true &&
              checkAt !== undefined &&
              checkAt === completed.job.state.nextRunAtMs &&
              cronSchedulingInputsEqual(completed.job, job);
            const expiredSlot = matchedSlot && checkAt <= policy.nowMs;
            const checkedCurrentTrigger =
              quietTrigger &&
              matchedSlot &&
              checkAt <= completed.startedAt &&
              !triggerStateRetired &&
              !completed.activeJobMarker?.triggerMutated;
            const shouldDelete = applyOutcomeToAuthoritativeJob(
              state,
              job,
              {
                ...completed,
                activeJobMarker: checkedCurrentTrigger ? undefined : completed.activeJobMarker,
                interruptedByRestart: retryAfterRestart,
              },
              {
                request: completed.request,
                deferredNotifications: currentJob && ownsRunningMarker ? outcome.notifications : [],
                triggerStateRetired,
                primaryDelivery,
              },
            );
            if (currentJob && ownsRunningMarker) {
              if (shouldDelete) {
                outcome.removedJobs.push(job);
              } else {
                if (!(completed.request?.preserveCadence && !job.enabled)) {
                  if (expiredSlot) {
                    delete job.state.runningScheduleChangeId;
                  } else if (matchedSlot && completed.status === "error" && receipt) {
                    job.state.runningScheduleChangeId ??= receipt.receiptId;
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
            if (currentJob && ownsRunningMarker && job.payload.kind === "agentTurn") {
              const recent = selectCronRunHistoryPage(
                readNewestCronRunRecordsInDatabase(db, input.storeKey, job.id, MAX_COMPARED_RUNS),
                { storeKey: input.storeKey, jobId: job.id, limit: MAX_COMPARED_RUNS },
              ).records;
              const offer = compareCronJobWithScript(
                {
                  sessionTarget: job.sessionTarget,
                  message: job.payload.message,
                  toolsAllow: job.payload.toolsAllow,
                  configRevision: resolveCronJobConfigRevision(job),
                },
                recent.flatMap((record) => {
                  const entry = cronRunRecordToRunLogEntry(record);
                  return entry ? [{ entry, evidence: cronRunRecordToScriptEvidence(record) }] : [];
                }),
              );
              job.state.scriptOffer =
                offer && acceptsCronScriptPayload(job, offer.script, policy)
                  ? offer.tokensPerRun
                    ? { tokensPerRun: offer.tokensPerRun }
                    : {}
                  : undefined;
            }
            outcome.eventPlans.push({ outcomeIndex, job });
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
