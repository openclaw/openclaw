import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isAgentDeletionBlocked } from "../../agents/agent-lifecycle-registry.js";
import { requestSessionEntryCurrentAdmission } from "../../config/sessions/session-entry-current-admission.worker.js";
import {
  operatorApprovalPublication,
  operatorStandingGrantPublication,
} from "../../gateway/operator-approval-store.publication.js";
import { consumeOperatorApprovalAllowOnceInDatabase } from "../../gateway/operator-approval-store.transitions.worker.js";
import { snapshotFromExecApprovalsDatabase } from "../../infra/exec-approvals-sqlite.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { assertTransactionUsable } from "../../infra/sqlite-transaction.js";
import {
  deferSqliteWorkerCommitReceipt,
  requestSqliteWorkerOperationAdmission,
} from "../../infra/sqlite-worker-operation-admission.js";
import { getSqliteWorkerStateContext } from "../../infra/sqlite-worker-state-context.js";
import { withPluginStateWorkerReceipt } from "../../plugin-state/plugin-state-publication.js";
import {
  deletePluginStateEntry,
  lookupPluginStateEntry,
} from "../../plugin-state/plugin-state-store.kernel.js";
import { updatePluginStateEntry } from "../../plugin-state/plugin-state-store.mutations.js";
import { replacePluginStateNamespace } from "../../plugin-state/plugin-state-store.replacement.worker.js";
import { prepareRegisterParams } from "../../plugin-state/plugin-state-store.validation.js";
import type { OpenClawStateDatabase } from "../../state/openclaw-state-db-contract.js";
import { runOpenClawStateWriteTransaction } from "../../state/openclaw-state-db.js";
import { CronAgentDeletionBlockedError } from "../agent-availability.js";
import { captureCronJobConfigRevision, resolveCronJobConfigRevision } from "../config-revision.js";
import {
  CRON_QUEUED_JOB_REMOVED,
  CRON_QUEUED_JOB_RESCHEDULED,
} from "../execution-error-constants.js";
import { eligibleRetirementTime } from "../retired-jobs.js";
import { cronSchedulingInputsEqual } from "../schedule-identity.js";
import { isRecurringTimeSchedule } from "../service/jobs-scheduling.js";
import { findCronRunRecoveryInDatabase } from "../service/run-history-recovery.js";
import { cronStreamExecApprovalBinding } from "../stream-exec-authority.js";
import type { CronStoredJob, CronStoreFile } from "../types.js";
import { createCronCreatorChannelGuard, planCronJobMutation } from "./job-mutations.js";
import { restoreLegacyTimedEnds } from "./legacy-one-shot-receipts.worker.js";
import { revokeCronJobStandingGrants, updateCronRuntimeRow } from "./row-codec.js";
import { recordSkippedCronRequestInDatabase } from "./run-history.kernel.js";
import {
  activateCronRunReceiptInDatabase,
  findActiveCronRunReceiptInDatabase,
  finishCronRunReceiptInDatabase,
  listActiveCronRunReceiptJobIdsInDatabase,
} from "./run-receipt-store.js";
import { retireCronRunTriggerStateInDatabase } from "./run-receipt-trigger-state.js";
import { prepareCronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";
import type {
  CronDeferredNoticeMutation,
  CronStreamMutationAdmissionFacts,
  CronRuntimeWorkerOperations,
} from "./runtime-worker.types.js";
import { CronJobsStoreChangedError } from "./save-error.js";
import {
  loadCronStoreForChanges,
  saveCronStoreChangesInDatabase,
  prepareCronStoreChanges,
} from "./save.kernel.js";
import type { PreparedCronStoreChanges } from "./save.types.js";
import {
  getCronSchedulerSnapshot,
  installCronSchedulerSnapshot,
} from "./scheduler-config.worker.js";
import { projectCronJobStateThroughStorageCodec } from "./state-codec.js";
import type { CronAdmittedStoreTransactionHooks } from "./transaction-hooks.types.js";

type MutationInput = CronRuntimeWorkerOperations["cron.mutateJobs"]["input"];

function applyDeferredNoticeMutation(
  database: OpenClawStateDatabase,
  input: CronDeferredNoticeMutation,
  job: CronStoredJob,
) {
  const { discard, recover, ...scope } = input;
  if (discard === "all") {
    return replacePluginStateNamespace(database, { ...scope, entries: [] });
  }
  for (const key of discard) {
    deletePluginStateEntry(database.db, { ...scope, key });
  }
  const notBeforeRunAtMs = job.state.nextRunAtMs;
  if (notBeforeRunAtMs === undefined || !recover?.size) {
    return;
  }
  const now = Date.now();
  for (const key of recover) {
    const notice = lookupPluginStateEntry(database, { ...scope, key });
    if (!isRecord(notice) || notice.overflowForJobCreatedAtMs !== job.createdAtMs) {
      continue;
    }
    const { overflowForJobCreatedAtMs: _previous, ...scheduled } = notice;
    const entry = prepareRegisterParams(key, { ...scheduled, notBeforeRunAtMs });
    updatePluginStateEntry(database, { ...scope, ...entry }, now, true);
  }
}

function retireCronMutationTriggerState(
  db: EngineConnection,
  storeKey: string,
  jobId: string,
  job: CronStoredJob | undefined,
): void {
  const active = findActiveCronRunReceiptInDatabase({ database: db, storePath: storeKey, jobId });
  if (active) {
    retireCronRunTriggerStateInDatabase({ database: db, handle: active });
    return;
  }
  const startedAtMs = job?.state.runningAtMs;
  if (!job || startedAtMs === undefined) {
    return;
  }
  const receiptId =
    job.state.runningReceiptId ??
    findCronRunRecoveryInDatabase({ database: db, jobId, storeKey, startedAt: startedAtMs })
      .receiptId;
  if (receiptId) {
    retireCronRunTriggerStateInDatabase({
      database: db,
      handle: { receiptId, storeKey, jobId, startedAtMs },
    });
  }
}

function applyCronReceiptMutation(
  db: EngineConnection,
  input: MutationInput,
  changes: PreparedCronStoreChanges,
): void {
  const mutation = input.receiptMutation;
  if (!mutation) {
    return;
  }
  if (mutation.deferredNotices) {
    const state = changes.nextById.get(mutation.jobId)?.state;
    delete state?.unreadNoticeThroughMs;
    delete state?.exposedNoticeThroughMs;
  }
  if (mutation.scheduleChanged) {
    const nextJob = changes.nextById.get(mutation.jobId);
    if (!nextJob) {
      throw new Error("Cron schedule mutation has no target job");
    }
    const current = changes.previousById.get(mutation.jobId);
    if (current?.state.runningAtMs !== undefined) {
      const { runningReceiptId, runningScheduleChangeId } = current.state;
      nextJob.state.runningScheduleChangeId =
        runningReceiptId &&
        runningScheduleChangeId === undefined &&
        current.schedule.kind === "at" &&
        nextJob.enabled &&
        cronSchedulingInputsEqual({ ...current, enabled: true }, nextJob)
          ? runningReceiptId
          : randomUUID();
    } else if (!isRecurringTimeSchedule(nextJob.schedule)) {
      delete nextJob.state.runningScheduleChangeId;
    }
  }
  if (mutation.triggerStateChanged) {
    retireCronMutationTriggerState(
      db,
      input.storeKey,
      mutation.jobId,
      changes.previousById.get(mutation.jobId),
    );
  }
}

function reconcileChangedCronRuns(
  db: EngineConnection,
  input: MutationInput,
  changes: PreparedCronStoreChanges,
  previousJobs: CronStoredJob[],
  currentStore: CronStoreFile,
  receiptSchema: ReturnType<typeof prepareCronRunReceiptWriteSchema>,
): void {
  const currentJobs = new Map(currentStore.jobs.map((job) => [job.id, job]));
  for (const previous of previousJobs) {
    const resume = previous.state.restartResume;
    if (
      (!resume && previous.state.queuedAtMs === undefined) ||
      !changes.changedIds.has(previous.id)
    ) {
      continue;
    }
    const current = currentJobs.get(previous.id);
    const rearmedExit =
      current &&
      previous.schedule.kind === "on-exit" &&
      !previous.enabled &&
      current.enabled &&
      cronSchedulingInputsEqual({ ...previous, enabled: true }, current);
    const keepsSchedule =
      current &&
      !current.openClawIdSuspension &&
      (cronSchedulingInputsEqual(previous, current) || rearmedExit);
    if (keepsSchedule && !resume) {
      continue;
    }
    const receipt = findActiveCronRunReceiptInDatabase({
      database: db,
      storePath: input.storeKey,
      jobId: previous.id,
    });
    const ownsResume = resume && receipt?.receiptId === resume.receiptId;
    if (
      keepsSchedule &&
      ownsResume &&
      current.state.restartResume?.receiptId === receipt.receiptId
    ) {
      const revision = resolveCronJobConfigRevision(previous);
      if (
        receipt.configRevision === revision &&
        revision ===
          resolveCronJobConfigRevision({
            ...current,
            name: previous.name,
            displayName: previous.displayName,
            description: previous.description,
          })
      ) {
        activateCronRunReceiptInDatabase({
          database: db,
          handle: { ...receipt, configRevision: resolveCronJobConfigRevision(current) },
          startedAtMs: receipt.startedAtMs,
        });
        continue;
      }
    }
    if (previous.state.queuedAtMs === undefined) {
      if (
        ownsResume &&
        resume.phase === "pending" &&
        current?.state.restartResume?.receiptId === receipt.receiptId
      ) {
        delete current.state.restartResume;
        updateCronRuntimeRow(db, input.storeKey, current);
      }
      continue;
    }
    if (keepsSchedule && !ownsResume) {
      continue;
    }
    const error = keepsSchedule
      ? "cron: interrupted job is no longer eligible to resume"
      : current
        ? current.enabled
          ? CRON_QUEUED_JOB_RESCHEDULED
          : "cron: queued job schedule changed or was disabled"
        : CRON_QUEUED_JOB_REMOVED;
    if (receipt && receipt.startedAtMs === previous.state.queuedAtMs) {
      finishCronRunReceiptInDatabase({
        database: db,
        receiptSchema,
        handle: receipt,
        pendingReceiptId:
          current?.state.runningAtMs === undefined
            ? receipt.receiptId
            : current.state.runningReceiptId,
        status: "skipped",
        finishedAtMs: input.snapshot.nowMs,
        error,
      });
      recordSkippedCronRequestInDatabase(db, {
        storeKey: input.storeKey,
        jobId: receipt.jobId,
        receiptId: receipt.receiptId,
        agentId: receipt.agentId,
        startedAt: receipt.startedAtMs,
        endedAt: input.snapshot.nowMs,
        error,
        nextRunAtMs: current?.state.nextRunAtMs,
      });
    }
    const cancelResume = receipt && current?.state.restartResume?.receiptId === receipt.receiptId;
    if (current && (cancelResume || current.state.queuedAtMs === previous.state.queuedAtMs)) {
      if (cancelResume) {
        delete current.state.restartResume;
      }
      if (current.state.queuedAtMs === previous.state.queuedAtMs) {
        delete current.state.queuedAtMs;
      }
      updateCronRuntimeRow(db, input.storeKey, current);
    }
  }
}

export function mutateCronJobsInWorker(
  database: OpenClawStateDatabase,
  input: MutationInput,
): CronRuntimeWorkerOperations["cron.mutateJobs"]["output"] {
  const scheduler = input.snapshot.scheduler
    ? installCronSchedulerSnapshot(input.storeKey, input.snapshot.scheduler, database.path)
    : getCronSchedulerSnapshot(input.storeKey, database.path);
  const preconditionJob = input.preconditionJob
    ? {
        ...input.preconditionJob,
        state: projectCronJobStateThroughStorageCodec(input.preconditionJob.state),
      }
    : undefined;
  let transactionRefusal: CronJobsStoreChangedError | undefined;
  try {
    return runOpenClawStateWriteTransaction(
      ({ db }) => {
        try {
          const requiresAdmission =
            input.jobMutation.kind === "suspend-openclaw-id" ||
            input.jobMutation.kind === "reauthorize-openclaw-id";
          if (requiresAdmission) {
            requestSqliteWorkerOperationAdmission({ stage: "transaction", facts: undefined });
          }
          const receiptSchema = prepareCronRunReceiptWriteSchema(db);
          const inventory = loadCronStoreForChanges(db, input.storeKey);
          const previous = inventory.store;
          if (
            input.jobMutation.kind === "suspend-openclaw-id" &&
            previous.jobs.length !== inventory.rows.length
          ) {
            throw new Error(
              "Repair unreadable automation definitions before resetting OpenClaw ID.",
            );
          }
          if (input.agentId !== undefined && isAgentDeletionBlocked(input.agentId, {}, db)) {
            throw new CronAgentDeletionBlockedError(input.agentId);
          }
          const expected = input.expectedJob;
          const expectedCurrent = expected
            ? previous.jobs.find((job) => job.id === expected.id)
            : undefined;
          if (
            expected &&
            (!expectedCurrent ||
              (input.jobMutation.kind !== "remove" &&
                expectedCurrent.failureDeliveryIntent !== expected.failureDeliveryIntent) ||
              resolveCronJobConfigRevision(expectedCurrent) !== expected.configRevision)
          ) {
            throw new CronJobsStoreChangedError(input.storeKey);
          }
          if (preconditionJob) {
            const current = previous.jobs.find((job) => job.id === preconditionJob.id);
            if (
              !current ||
              !isDeepStrictEqual(
                {
                  ...structuredClone(current),
                  state: projectCronJobStateThroughStorageCodec(current.state),
                },
                preconditionJob,
              )
            ) {
              throw new CronJobsStoreChangedError(input.storeKey);
            }
          }
          const recoveredEnd =
            expectedCurrent !== undefined &&
            input.jobMutation.kind !== "remove" &&
            restoreLegacyTimedEnds(db, input.storeKey, [expectedCurrent]);
          let mutation = input.jobMutation;
          if (mutation.kind === "remove" && mutation.retiredThroughMs !== undefined) {
            const cutoff = mutation.retiredThroughMs;
            const proposed = new Set(mutation.ids);
            const active = listActiveCronRunReceiptJobIdsInDatabase(db, input.storeKey);
            const ids = previous.jobs
              .filter((job) => {
                const retiredAtMs = eligibleRetirementTime(job);
                return (
                  proposed.has(job.id) &&
                  !active.has(job.id) &&
                  retiredAtMs !== undefined &&
                  retiredAtMs <= cutoff
                );
              })
              .map((job) => job.id);
            mutation = { ...mutation, ids };
          }
          const plan = planCronJobMutation(previous, mutation, {
            ...scheduler?.config,
            nowMs: input.snapshot.nowMs,
            requireCreatorChannels: createCronCreatorChannelGuard(
              input.snapshot,
              (agentId) => !isAgentDeletionBlocked(agentId, {}, db),
            ),
          });
          const streamSecurity = input.streamSecurity;
          const unchangedDeclaration =
            input.jobMutation.kind === "add" && plan.created === false && plan.updated === false;
          const streamFacts: CronStreamMutationAdmissionFacts | undefined =
            streamSecurity && plan.job
              ? {
                  mutation: {
                    method: streamSecurity.method,
                    job: plan.job,
                    previousJob: previous.jobs.find((job) => job.id === plan.job?.id),
                  },
                  unchangedDeclaration,
                  ...(streamSecurity.checkExecPolicy && !unchangedDeclaration
                    ? {
                        execApprovals: snapshotFromExecApprovalsDatabase(
                          db,
                          getSqliteWorkerStateContext().environment,
                        ).file,
                      }
                    : {}),
                }
              : undefined;
          if (streamSecurity) {
            if (!streamFacts) {
              throw new Error("Stream mutation has no planned job");
            }
            requestSessionEntryCurrentAdmission(streamSecurity.sessionEntryCurrentSource, {
              stage: "transaction",
              facts: streamFacts,
            });
          }
          const changes = prepareCronStoreChanges(previous, plan.next);
          const hooks: CronAdmittedStoreTransactionHooks = {
            receiptSchema,
            hooks: {
              beforeWrite: () => {
                applyCronReceiptMutation(db, input, changes);
                if (input.jobMutation.kind === "suspend-openclaw-id") {
                  for (const id of changes.changedIds) {
                    const next = changes.nextById.get(id);
                    if (next?.state.runningAtMs !== undefined) {
                      next.state.runningScheduleChangeId = randomUUID();
                      retireCronMutationTriggerState(
                        db,
                        input.storeKey,
                        id,
                        changes.previousById.get(id),
                      );
                    }
                  }
                }
              },
            },
          };
          const store = saveCronStoreChangesInDatabase(
            db,
            input.storeKey,
            input.storeKey,
            changes,
            inventory,
            undefined,
            hooks,
          );
          reconcileChangedCronRuns(db, input, changes, previous.jobs, store, receiptSchema);
          if (input.jobMutation.kind === "suspend-openclaw-id") {
            const grants = operatorStandingGrantPublication.capture(db, () => {
              for (const id of changes.changedIds) {
                revokeCronJobStandingGrants(db, id, "openclaw-id-reset");
              }
            });
            deferSqliteWorkerCommitReceipt(
              db,
              { standingGrantFacts: operatorStandingGrantPublication.bound(grants.receipt) },
              "commit",
            );
          }
          const approval = streamSecurity
            ? operatorApprovalPublication.capture(db, () => {
                if (
                  !streamSecurity.approval ||
                  !streamFacts ||
                  streamFacts.unchangedDeclaration ||
                  streamSecurity.approval.binding !==
                    cronStreamExecApprovalBinding(streamFacts.mutation)
                ) {
                  return undefined;
                }
                const consumption = consumeOperatorApprovalAllowOnceInDatabase({
                  ...streamSecurity.approval.input,
                  databaseOptions: { database },
                });
                if (consumption.outcome !== "consumed") {
                  throw new Error(
                    "Stream approval expired or was already consumed; ask for approval again.",
                  );
                }
                return consumption.record;
              })
            : undefined;
          const approvalFacts = approval && {
            approvalFacts: operatorApprovalPublication.bound(approval.receipt),
            consumedStreamApproval: approval.result,
          };
          const notices = input.receiptMutation?.deferredNotices;
          if (notices) {
            const job = plan.job;
            if (!job) {
              throw new Error("Cron notice mutation has no target job");
            }
            withPluginStateWorkerReceipt(
              db,
              undefined,
              () => applyDeferredNoticeMutation(database, notices, job),
              () => approvalFacts ?? {},
            );
          } else if (approvalFacts) {
            deferSqliteWorkerCommitReceipt(db, approvalFacts, "commit");
          }
          if (streamSecurity) {
            requestSessionEntryCurrentAdmission(streamSecurity.sessionEntryCurrentSource, {
              stage: "commit",
              facts: streamFacts,
            });
          }
          if (requiresAdmission) {
            requestSqliteWorkerOperationAdmission({ stage: "commit", facts: undefined });
          }
          return {
            outcome: {
              store,
              configRevisions: new Map(
                input.includeConfigRevisions
                  ? store.jobs.map((job) => [job.id, captureCronJobConfigRevision(job)])
                  : [],
              ),
              ...(approval?.result ? { consumedStreamApproval: approval.result } : {}),
              names: inventory.names,
              changed: changes.changedIds.size > 0 || recoveredEnd,
              ...(plan.reauthorization ? { reauthorization: plan.reauthorization } : {}),
              notifications: plan.notifications,
              logs: plan.logs,
            },
          };
        } catch (error) {
          if (error instanceof CronJobsStoreChangedError) {
            transactionRefusal = error;
          }
          throw error;
        }
      },
      { database, path: database.path, env: getSqliteWorkerStateContext().environment },
      { operationLabel: "cron.config-mutation" },
    );
  } catch (error) {
    if (!transactionRefusal || error !== transactionRefusal) {
      throw error;
    }
    assertTransactionUsable(database.db);
    if (!database.db.isOpen || database.db.isTransaction) {
      throw error;
    }
    return {
      mutationRefusal: { kind: "store-changed" },
    };
  }
}
