import { randomUUID } from "node:crypto";
import { isAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { requestSqliteWorkerOperationAdmission } from "../../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { getFileLockProcessStartTime } from "../../shared/pid-alive.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import {
  getPluginCommandRunBudgetError,
  isPluginCommandCronJob,
  rebindPluginCommandSchedule,
  retirePluginCommandJob,
} from "../plugin-command-schedule.js";
import {
  isProactiveJobMigrationPending,
  readDefaultProactiveJobReceiptInDatabase,
} from "../proactive-job-receipt.kernel.js";
import { CRON_ADMISSION_DEFERRED_RECEIPT_ERROR } from "../service/admission-deferred.js";
import { isJobEnabled, recomputeJobNextRunAtMs } from "../service/jobs-scheduling.js";
import {
  resolveForcePreservedOneShotAtMs,
  retainManualOneShotOccurrence,
} from "../service/one-shot-schedule.js";
import type { CronJob, CronStoredJob } from "../types.js";
import { hasCanonicalCronDeliveryMode } from "./delivery-codec.js";
import { readCronEventClaimInDatabase, transferCronEventInDatabase } from "./event-ingress.js";
import { loadedCronStoreFromRows, loadCronRows, updateCronRuntimeRow } from "./row-codec.js";
import { recordSkippedCronRequestInDatabase } from "./run-history.kernel.js";
import {
  createCronRunSlots,
  isCheckingCondition,
  startsWithoutRunSlot,
  waitsForCronRunSlot,
} from "./run-queue-slots.worker.js";
import type {
  CronRunQueueOperations,
  CronRunRequestContext,
  CronSkippedRequest,
} from "./run-queue.types.js";
import { receiptFromRow, receiptHandle, type CronRunReceiptDatabase } from "./run-receipt-read.js";
import {
  activateCronRunReceiptInDatabase,
  claimCronRunReceiptInDatabase,
  finishCronRunReceiptInDatabase,
} from "./run-receipt-store.js";
import type { CronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import { prepareCronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";
import { createCronScheduledRunId, parseCronScheduledRunId } from "./run-request-id.js";
import {
  loadCronRuntimeAuthorities,
  repairCronRuntimeAuthorityRows,
} from "./runtime-authority-store.js";
import { createCronMutationLogger } from "./runtime-mutation.worker.js";

const ownerStartTime = getFileLockProcessStartTime(process.pid);
const MAX_CONCURRENT_CONDITION_CHECKS = 3;

function query(db: EngineConnection) {
  return getNodeSqliteKysely<CronRunReceiptDatabase>(db);
}

function loadJobs(db: EngineConnection, storeKey: string, jobIds?: ReadonlySet<string>) {
  const jobs = loadedCronStoreFromRows(
    loadCronRows(db, storeKey, jobIds, { includeGrantDefinitionProjection: true }),
  ).store.jobs;
  const { repairJobIds } = loadCronRuntimeAuthorities({ db, storeKey, jobs });
  if (repairJobIds.length > 0) {
    repairCronRuntimeAuthorityRows({ db, storeKey, jobs, jobIds: repairJobIds });
  }
  return new Map(jobs.map((job) => [job.id, job]));
}

function matchingExit(job: CronJob, context: CronRunRequestContext): boolean {
  return (
    job.schedule.kind === "on-exit" &&
    context.onExitSchedule?.command === job.schedule.command &&
    context.onExitSchedule.cwd === job.schedule.cwd
  );
}

function skipRequest(
  db: EngineConnection,
  receiptSchema: CronRunReceiptWriteSchema,
  handle: CronRunReceiptHandle,
  job: CronJob | undefined,
  nowMs: number,
  error: string,
  status: "skipped" | "superseded" = "skipped",
  previousEnabled?: boolean,
): CronSkippedRequest {
  finishCronRunReceiptInDatabase({
    database: db,
    receiptSchema,
    handle,
    pendingReceiptId:
      job?.state.runningAtMs === undefined ? handle.receiptId : job.state.runningReceiptId,
    status,
    finishedAtMs: nowMs,
    error,
  });
  if (job) {
    delete job.state.admissionDeferred;
    delete job.state.restartResume;
    if (job.state.queuedAtMs === handle.startedAtMs) {
      delete job.state.queuedAtMs;
    }
    if (job.state.runningReceiptId === handle.receiptId) {
      delete job.state.runningAtMs;
      delete job.state.runningReceiptId;
      delete job.state.runningScheduleChangeId;
    }
    updateCronRuntimeRow(db, handle.storeKey, job, previousEnabled);
  }
  if (status === "skipped") {
    recordSkippedCronRequestInDatabase(db, {
      storeKey: handle.storeKey,
      jobId: handle.jobId,
      receiptId: handle.receiptId,
      agentId: handle.agentId,
      startedAt: handle.startedAtMs,
      endedAt: nowMs,
      error,
      nextRunAtMs: job?.state.nextRunAtMs,
    });
  }
  return { job, runReceipt: handle, error };
}

export function requestCronRunsInWorker(
  database: OpenClawStateDatabase,
  input: CronRunQueueOperations["cron.requestRuns"]["input"],
): CronRunQueueOperations["cron.requestRuns"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const hasEvents = input.requests.some((request) => request.event !== undefined);
      if (hasEvents) {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
      }
      const result = requestCronRunsInDatabase(db, input, loadJobs(db, input.storeKey));
      if (hasEvents) {
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      }
      return result;
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.request-runs" },
  );
}

function requestCronRunsInDatabase(
  db: EngineConnection,
  input: CronRunQueueOperations["cron.requestRuns"]["input"],
  jobs: Map<string, CronStoredJob>,
  persistQueuedState = true,
): CronRunQueueOperations["cron.requestRuns"]["output"] {
  const result: CronRunQueueOperations["cron.requestRuns"]["output"] = {
    accepted: [],
    rejected: [],
  };
  for (const request of input.requests) {
    const job = jobs.get(request.jobId);
    const timed = parseCronScheduledRunId(request.receiptId);
    let existing =
      request.mode === "scheduled" && timed
        ? executeSqliteQuerySync(
            db,
            query(db)
              .selectFrom("cron_run_receipts")
              .select(["receipt_id", "status", "error_text"])
              .where("store_key", "=", input.storeKey)
              .where("job_id", "=", request.jobId)
              .orderBy("cursor_id", "desc"),
          ).rows.find((row) => {
            const slot = parseCronScheduledRunId(row.receipt_id);
            return (
              slot?.storeKey === input.storeKey &&
              slot.jobId === request.jobId &&
              slot.scheduledSlotMs === timed.scheduledSlotMs
            );
          })
        : undefined;
    const deferred =
      existing?.status === "skipped" &&
      existing.error_text === CRON_ADMISSION_DEFERRED_RECEIPT_ERROR;
    let reason: string | undefined;
    if (request.event && (!job || !readCronEventClaimInDatabase(db, job, request.event))) {
      reason = "event-invalidated";
    } else if (!job || job.state.queuedAtMs !== undefined || job.state.runningAtMs !== undefined) {
      reason = job ? "already-running" : "job-removed";
    } else if (
      (request.mode === "scheduled" &&
        input.nowMs < (job.state.admissionDeferred?.retryAtMs ?? 0)) ||
      job.openClawIdSuspension ||
      job.state.retiredAtMs !== undefined ||
      resolveCronJobConfigRevision(job) !== request.configRevision ||
      (!isJobEnabled(job) && (request.mode !== "force" || isPluginCommandCronJob(job))) ||
      (request.mode === "on-exit" && !matchingExit(job, request)) ||
      (request.mode === "scheduled" &&
        (!timed ||
          timed.storeKey !== input.storeKey ||
          timed.jobId !== job.id ||
          timed.scheduledSlotMs !== job.state.nextRunAtMs ||
          timed.scheduledSlotMs !== request.scheduledSlotMs))
    ) {
      reason = "job-ineligible";
    }
    if (existing && !deferred && reason !== "event-invalidated") {
      reason = "already-requested";
    }
    let runReceipt: CronRunReceiptHandle | undefined;
    if (!reason && job) {
      const agentId = tryResolveCronJobEffectiveAgentId(job, input.defaultAgentId);
      if (
        !agentId ||
        !hasCanonicalCronDeliveryMode(job.delivery) ||
        isAgentDeletionBlocked(agentId, {}, db)
      ) {
        reason = "owner-unavailable";
      } else {
        runReceipt = claimCronRunReceiptInDatabase({
          database: db,
          handle: {
            receiptId:
              deferred && timed
                ? createCronScheduledRunId(
                    input.storeKey,
                    job.id,
                    timed.scheduledSlotMs,
                    randomUUID(),
                  )
                : request.receiptId,
            storeKey: input.storeKey,
            jobId: job.id,
            configRevision: request.configRevision,
            agentId,
            ownerPid: process.pid,
            ownerStartTime,
            startedAtMs: input.nowMs,
          },
          requestRunId: request.requestRunId,
          replaceDeferred:
            deferred && existing
              ? {
                  receiptId: existing.receipt_id,
                  receiptSchema: prepareCronRunReceiptWriteSchema(db),
                }
              : undefined,
        });
      }
    }
    if (!runReceipt || !job) {
      existing ??= executeSqliteQueryTakeFirstSync(
        db,
        query(db)
          .selectFrom("cron_run_receipts")
          .select(["receipt_id", "status", "error_text"])
          .where("receipt_id", "=", request.receiptId),
      );
      if (existing && reason !== "event-invalidated") {
        if (
          !deferred &&
          existing.status !== "running" &&
          job &&
          timed &&
          request.mode === "scheduled" &&
          timed.scheduledSlotMs === job.state.nextRunAtMs
        ) {
          recomputeJobNextRunAtMs({
            state: { deps: { nowMs: () => input.nowMs, log: createCronMutationLogger([]) } },
            job,
            nowMs: input.nowMs,
            deferredNotifications: [],
            skipScheduleErrorHandling: true,
          });
          updateCronRuntimeRow(db, input.storeKey, job);
        }
        reason = "already-requested";
      }
      result.rejected.push({
        jobId: request.jobId,
        receiptId: request.receiptId,
        reason: reason ?? "already-running",
      });
      continue;
    }
    const previousEnabled = job.enabled ?? true;
    let releasedRetryAtMs: number | undefined;
    if (request.mode === "on-exit") {
      job.enabled = false;
      job.updatedAtMs = input.nowMs;
      job.state.scheduleActivatedAtMs = input.nowMs;
      job.state.oneShotEnded = true;
      delete job.state.nextRunAtMs;
      delete job.state.startupCatchupAtMs;
      delete job.state.pacedNextRunAtMs;
      delete job.state.forcePreservedNextRunAtMs;
    } else if (
      request.preserveSchedule &&
      job.schedule.kind === "every" &&
      job.state.nextRunAtMs !== undefined &&
      job.state.nextRunAtMs === job.state.forcePreservedNextRunAtMs &&
      job.state.nextRunAtMs > input.nowMs
    ) {
      const scheduled = executeSqliteQueryTakeFirstSync(
        db,
        query(db)
          .selectFrom("cron_run_receipts")
          .select(["started_at_ms", "status"])
          .where("store_key", "=", input.storeKey)
          .where("job_id", "=", job.id)
          .where("request_run_id", "is", null)
          .where("started_at_ms", ">=", job.state.scheduleActivatedAtMs ?? 0)
          .orderBy("started_at_ms", "desc")
          .limit(1),
      );
      if (
        scheduled?.status === "error" &&
        job.state.nextRunAtMs < scheduled.started_at_ms + job.schedule.everyMs
      ) {
        delete job.state.forcePreservedNextRunAtMs;
      }
    } else if (request.preserveSchedule) {
      const retained = isJobEnabled(job) ? undefined : resolveForcePreservedOneShotAtMs(job);
      retainManualOneShotOccurrence(job, request.scheduleOwnershipAtMs ?? input.nowMs);
      if (job.state.forcePreservedNextRunAtMs === undefined) {
        releasedRetryAtMs = retained;
      }
    } else {
      delete job.state.forcePreservedNextRunAtMs;
    }
    job.state.queuedAtMs = input.nowMs;
    if (persistQueuedState) {
      updateCronRuntimeRow(db, input.storeKey, job, previousEnabled);
    }
    result.accepted.push({
      job,
      runReceipt,
      ...(releasedRetryAtMs === undefined ? {} : { releasedRetryAtMs }),
    });
  }
  return result;
}

export function drainCronQueueInWorker(
  database: OpenClawStateDatabase,
  input: CronRunQueueOperations["cron.drainQueue"]["input"],
): CronRunQueueOperations["cron.drainQueue"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const hasEvents = input.requests.some((request) => request.event !== undefined);
      if (hasEvents) {
        requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
      }
      const receiptSchema = prepareCronRunReceiptWriteSchema(db);
      const result = drainCronQueueInDatabase(db, input, receiptSchema);
      if (hasEvents) {
        requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
      }
      return result;
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.drain-queue" },
  );
}

function drainCronQueueInDatabase(
  db: EngineConnection,
  input: CronRunQueueOperations["cron.drainQueue"]["input"],
  receiptSchema: CronRunReceiptWriteSchema,
  batchJobs?: Map<string, CronStoredJob>,
  freshReceipts?: Set<string>,
): CronRunQueueOperations["cron.drainQueue"]["output"] {
  const contexts = new Map(input.requests.map((request) => [request.receiptId, request]));
  const rows = executeSqliteQuerySync(
    db,
    query(db)
      .selectFrom("cron_run_receipts")
      .selectAll()
      .where("store_key", "=", input.storeKey)
      .where((eb) =>
        contexts.size === 0
          ? eb("status", "=", "running")
          : eb.or([
              eb("status", "=", "running"),
              eb.and([eb("status", "=", "skipped"), eb("receipt_id", "in", [...contexts.keys()])]),
            ]),
      )
      .orderBy("started_at_ms")
      .orderBy("job_id"),
  ).rows;
  const receiptJobIds = batchJobs ? undefined : new Set(rows.map((row) => row.job_id));
  const jobs = batchJobs ?? loadJobs(db, input.storeKey, receiptJobIds);
  const jobOrder = new Map([...jobs.keys()].map((jobId, index) => [jobId, index]));
  const cancelled = rows
    .filter((row) => row.status === "skipped")
    .map((row) => ({
      job: jobs.get(row.job_id),
      runReceipt: receiptHandle(receiptFromRow(row)),
      error: row.error_text ?? "cron: queued request was cancelled",
    }));
  const receipts = rows.filter((row) => row.status === "running").map(receiptFromRow);
  const queued = receipts
    .filter(
      (receipt) =>
        jobs.get(receipt.jobId)?.state.queuedAtMs === receipt.startedAtMs ||
        waitsForCronRunSlot(jobs.get(receipt.jobId), receipt.receiptId),
    )
    .toSorted((left, right) => {
      const leftSlot = parseCronScheduledRunId(left.receiptId)?.scheduledSlotMs ?? left.startedAtMs;
      const rightSlot =
        parseCronScheduledRunId(right.receiptId)?.scheduledSlotMs ?? right.startedAtMs;
      return leftSlot - rightSlot || jobOrder.get(left.jobId)! - jobOrder.get(right.jobId)!;
    });
  const result: CronRunQueueOperations["cron.drainQueue"]["output"] = {
    launches: [],
    preparing: [],
    skipped: cancelled,
  };
  let checkingCount = [...jobs.values()].filter(isCheckingCondition).length;
  if (
    receiptJobIds &&
    checkingCount < MAX_CONCURRENT_CONDITION_CHECKS &&
    queued.some((receipt) => jobs.get(receipt.jobId)?.trigger !== undefined)
  ) {
    const otherRuns = loadCronRows(db, input.storeKey, undefined, {
      includeGrantDefinitionProjection: true,
      runningOutside: receiptJobIds,
    });
    checkingCount +=
      loadedCronStoreFromRows(otherRuns).store.jobs.filter(isCheckingCondition).length;
  }
  const { hasRunSlot, takeRunSlot, promotedReceiptIds } = createCronRunSlots(
    { ...input, db },
    receipts,
    jobs,
  );
  if (promotedReceiptIds.size > 0) {
    result.promotedReceiptIds = [...promotedReceiptIds];
  }
  for (const receipt of queued) {
    const handle = receiptHandle(receipt);
    const job = jobs.get(receipt.jobId)!;
    if (waitsForCronRunSlot(job, receipt.receiptId)) {
      if (!input.schedulingPaused && hasRunSlot(job.state.runSlotWaitProvider)) {
        delete job.state.runSlotWaitReceiptId;
        delete job.state.runSlotWaitProvider;
        takeRunSlot(job, receipt.receiptId);
        updateCronRuntimeRow(db, input.storeKey, job);
      }
      continue;
    }
    const timed = parseCronScheduledRunId(receipt.receiptId);
    const context =
      contexts.get(receipt.receiptId) ??
      (timed?.storeKey === input.storeKey && timed.jobId === job.id
        ? { receiptId: receipt.receiptId, mode: "scheduled" as const }
        : undefined);
    if (!context) {
      continue;
    }
    if (context.event && !readCronEventClaimInDatabase(db, job, context.event)) {
      result.skipped.push({
        ...skipRequest(db, receiptSchema, handle, job, input.nowMs, "cron event claim invalidated"),
        eventInvalidated: true,
      });
      continue;
    }
    const fresh = freshReceipts?.has(receipt.receiptId) === true;
    if (job.state.restartResume && input.nowMs < (job.state.admissionDeferred?.retryAtMs ?? 0)) {
      continue;
    }
    const agentId =
      fresh || job.state.restartResume
        ? receipt.agentId
        : tryResolveCronJobEffectiveAgentId(job, input.defaultAgentId);
    const error = fresh
      ? undefined
      : job.state.restartResume &&
          (job.state.restartResume.receiptId !== receipt.receiptId ||
            receipt.configRevision !== resolveCronJobConfigRevision(job) ||
            job.state.restartResume.phase !== "pending")
        ? "cron: interrupted job is no longer eligible to resume"
        : job.state.retiredAtMs !== undefined ||
            job.openClawIdSuspension ||
            (!isJobEnabled(job) &&
              ((context.mode !== "force" && context.mode !== "on-exit") ||
                isPluginCommandCronJob(job))) ||
            (context.mode === "on-exit" && !matchingExit(job, context))
          ? "cron: queued job is no longer eligible"
          : !agentId ||
              !hasCanonicalCronDeliveryMode(job.delivery) ||
              isAgentDeletionBlocked(agentId, {}, db)
            ? "cron: queued job owner is unavailable"
            : undefined;
    if (error || !agentId) {
      result.skipped.push(
        skipRequest(
          db,
          receiptSchema,
          handle,
          job,
          input.nowMs,
          error ?? "cron: queued job owner is unavailable",
        ),
      );
      continue;
    }
    const checksCondition = job.trigger !== undefined;
    if (
      input.preparingAgentIds?.includes(agentId) ||
      (timed && input.busyConversationJobIds?.includes(job.id))
    ) {
      result.preparing.push({ job, runReceipt: { ...handle, agentId } });
      continue;
    }
    const withoutRunSlot = checksCondition && startsWithoutRunSlot(job, receipt.receiptId);
    if (
      (input.schedulingPaused && context.mode === "scheduled") ||
      (checksCondition && checkingCount >= MAX_CONCURRENT_CONDITION_CHECKS) ||
      (!withoutRunSlot && !hasRunSlot())
    ) {
      continue;
    }
    rebindPluginCommandSchedule(job, input.nowMs, input.hostProcessId, input.pluginCommandHosts);
    const budgetError = getPluginCommandRunBudgetError(job, input.nowMs, input.hostProcessId);
    if (budgetError) {
      const previousEnabled = job.enabled ?? true;
      retirePluginCommandJob(job, input.nowMs);
      result.skipped.push(
        skipRequest(
          db,
          receiptSchema,
          handle,
          job,
          input.nowMs,
          budgetError,
          "skipped",
          previousEnabled,
        ),
      );
      continue;
    }
    const previousEnabled = job.enabled ?? true;
    if (job.pluginCommand) {
      job.state.pluginCommandRuns = (job.state.pluginCommandRuns ?? 0) + 1;
      if (job.state.pluginCommandRuns >= job.pluginCommand.maxRuns) {
        retirePluginCommandJob(job, input.nowMs);
      }
    }
    const migrationPending = isProactiveJobMigrationPending(
      readDefaultProactiveJobReceiptInDatabase(db, input.storeKey, agentId),
      job.id,
    );
    const currentHandle = {
      ...handle,
      ownerPid: process.pid,
      ownerStartTime,
      agentId,
      configRevision: resolveCronJobConfigRevision(job),
    };
    const runReceipt = fresh
      ? currentHandle
      : activateCronRunReceiptInDatabase({
          database: db,
          handle: currentHandle,
          startedAtMs: job.state.restartResume ? receipt.startedAtMs : input.nowMs,
        });
    if (job.state.restartResume) {
      job.state.restartResume.phase = "running";
    }
    if (context.event) {
      transferCronEventInDatabase(db, job, context.event, runReceipt, input.nowMs);
    }
    delete job.state.queuedAtMs;
    job.state.runningAtMs = runReceipt.startedAtMs;
    job.state.runningReceiptId = runReceipt.receiptId;
    delete job.state.runSlotWaitReceiptId;
    delete job.state.runSlotWaitProvider;
    delete job.state.extraRunSlotReceiptId;
    if (checksCondition) {
      job.state.conditionCheckReceiptId = runReceipt.receiptId;
      checkingCount += 1;
    } else {
      delete job.state.conditionCheckReceiptId;
    }
    delete job.state.runningScheduleChangeId;
    if (!withoutRunSlot) {
      takeRunSlot(job, runReceipt.receiptId);
    }
    updateCronRuntimeRow(db, input.storeKey, job, previousEnabled);
    result.launches.push({ job, runReceipt, migrationPending });
  }
  return result;
}

export function requestAndDrainCronRunsInWorker(
  database: OpenClawStateDatabase,
  input: CronRunQueueOperations["cron.requestRuns"]["input"],
  queue: Pick<
    CronRunQueueOperations["cron.drainQueue"]["input"],
    | "requests"
    | "maxConcurrentRuns"
    | "memoryAllowsExtraRun"
    | "providerBackoff"
    | "schedulingPaused"
    | "preparingAgentIds"
    | "busyConversationJobIds"
    | "hostProcessId"
    | "pluginCommandHosts"
  >,
  jobs: Map<string, CronStoredJob>,
): CronRunQueueOperations["cron.requestRuns"]["output"] &
  CronRunQueueOperations["cron.drainQueue"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const receiptSchema = prepareCronRunReceiptWriteSchema(db);
      const currentJobs = [...jobs.values()];
      const { repairJobIds } = loadCronRuntimeAuthorities({
        db,
        storeKey: input.storeKey,
        jobs: currentJobs,
      });
      if (repairJobIds.length > 0) {
        repairCronRuntimeAuthorityRows({
          db,
          storeKey: input.storeKey,
          jobs: currentJobs,
          jobIds: repairJobIds,
        });
      }
      const requested = requestCronRunsInDatabase(db, input, jobs, false);
      const drained = drainCronQueueInDatabase(
        db,
        { ...input, ...queue },
        receiptSchema,
        jobs,
        new Set(requested.accepted.map(({ runReceipt }) => runReceipt.receiptId)),
      );
      for (const { job } of requested.accepted) {
        if (job.state.queuedAtMs !== undefined) {
          updateCronRuntimeRow(db, input.storeKey, job);
        }
      }
      return { ...requested, ...drained };
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.request-and-drain-runs" },
  );
}

export function cancelCronRequestsInWorker(
  database: OpenClawStateDatabase,
  input: CronRunQueueOperations["cron.cancelRequests"]["input"],
): CronRunQueueOperations["cron.cancelRequests"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const receiptSchema = prepareCronRunReceiptWriteSchema(db);
      const jobs = loadJobs(db, input.storeKey);
      const skipped: CronSkippedRequest[] = [];
      if (input.receiptIds.length > 0) {
        const rows = executeSqliteQuerySync(
          db,
          query(db)
            .selectFrom("cron_run_receipts")
            .selectAll()
            .where("store_key", "=", input.storeKey)
            .where("status", "=", "running")
            .where("receipt_id", "in", input.receiptIds),
        ).rows;
        for (const row of rows) {
          const handle = receiptHandle(receiptFromRow(row));
          skipped.push(
            skipRequest(
              db,
              receiptSchema,
              handle,
              jobs.get(row.job_id),
              input.nowMs,
              input.reason,
              input.status,
            ),
          );
        }
      }
      return { skipped };
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.cancel-requests" },
  );
}

export function reconcileCronRunSlotInWorker(
  database: OpenClawStateDatabase,
  input: CronRunQueueOperations["cron.reconcileRunSlot"]["input"],
): CronRunQueueOperations["cron.reconcileRunSlot"]["output"] {
  return runOpenClawStateWriteTransaction(
    ({ db }) => {
      const job = loadJobs(db, input.storeKey).get(input.jobId);
      if (!job || job.state.runningReceiptId !== input.receiptId) {
        return { runSlot: false, stale: true };
      }
      if (waitsForCronRunSlot(job, input.receiptId)) {
        return { runSlot: false };
      }
      if (input.parkProvider !== undefined && job.state.extraRunSlotReceiptId === input.receiptId) {
        delete job.state.extraRunSlotReceiptId;
        job.state.runSlotWaitReceiptId = input.receiptId;
        job.state.runSlotWaitProvider = input.parkProvider;
        updateCronRuntimeRow(db, input.storeKey, job);
        return { job, runSlot: false };
      }
      if (!isCheckingCondition(job)) {
        return { job, runSlot: true };
      }
      delete job.state.conditionCheckReceiptId;
      const waits = startsWithoutRunSlot(job, input.receiptId);
      if (waits) {
        job.state.runSlotWaitReceiptId = input.receiptId;
      }
      updateCronRuntimeRow(db, input.storeKey, job);
      return { job, runSlot: !waits };
    },
    { database, path: database.path, env: getSqliteWorkerStateContext().environment },
    { operationLabel: "cron.reconcile-run-slot" },
  );
}
