import { UPDATE_RUN_PHASES } from "../../packages/gateway-protocol/src/update-run-vocabulary.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { runExistingOpenClawStateWriteTransaction } from "../state/openclaw-state-db-existing-write.js";
import { tableExists } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "../state/openclaw-state-feature-schema.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "./kysely-sync.js";
import type { QueuedDelivery } from "./outbound/delivery-queue-types.js";
import type { EngineConnection } from "./sql-connection.js";
import { createUpdateErrorFact } from "./update-failure-facts.js";
import { completeUpdateFailureSummary } from "./update-failure-result.js";
import { claimUpdateResultInTransaction } from "./update-result-claim.js";
import type { UpdateResultPayload } from "./update-result-payload.js";
import { encodeRun, type UpdateRunLedgerOptions } from "./update-run-codec.js";
import type { UpdateRunPhasePatch, UpdateRunStepInput } from "./update-run-mutation.types.js";
import { updateOwedStepRow, updateRunOwesSteps } from "./update-run-owed-step.js";
import { decodeRun, readUpdateRunRecord } from "./update-run-read.kernel.js";
import {
  finishUpdateRunRecord,
  hasUpdateChatOrigin,
  type FinishUpdateRunInput,
  type UpdateRunDiagnostics,
  type UpdateRunPhase,
  type UpdateRunRecord,
} from "./update-run-record.js";
import { updateRunStepKey } from "./update-run-step-key.js";
import { upsertStep } from "./update-run-step-upsert.js";
import { updateRunStepsFromResultStep } from "./update-run-step.js";
import { recordUpdateRunVerificationRecord } from "./update-run-verification.js";

export const updateRunLedgerSchema = getOpenClawStateFeatureSchemaSql("update_runs", {
  endMarker: "ON update_runs(status, created_at_ms DESC, run_id);",
  errorMessage: "Update run schema markers are missing",
});

export function applyUpdateRunPhase(
  record: UpdateRunRecord,
  phase: UpdateRunPhase,
  patch: UpdateRunPhasePatch,
): void {
  if (record.status !== "running") {
    return;
  }
  if (patch.origin) {
    record.origin = { ...record.origin, ...patch.origin };
  }
  if (patch.target) {
    record.target = { ...record.target, ...patch.target };
  }
  if (patch.before) {
    record.before = { ...record.before, ...patch.before };
  }
  if (patch.after) {
    record.after = { ...record.after, ...patch.after };
  }
  if (patch.trigger) {
    record.trigger = patch.trigger;
  }
  const repairsVerification = phase === "repairing" && record.phase === "verifying";
  const advances = UPDATE_RUN_PHASES.indexOf(phase) > UPDATE_RUN_PHASES.indexOf(record.phase);
  const resumesVerification =
    record.phase === "repairing" && record.steps.some((step) => step.step === "verifying");
  if (
    phase !== "finished" &&
    (repairsVerification || (advances && (!resumesVerification || phase === "verifying")))
  ) {
    const now = Date.now();
    upsertStep(record, { step: record.phase, status: "completed", endedAtMs: now });
    record.phase = phase;
    upsertStep(record, {
      step: phase,
      status: "in_progress",
      startedAtMs: now,
      endedAtMs: undefined,
    });
  }
  if (patch.step) {
    upsertStep(record, patch.step);
  }
}

export function applyUpdateRunStep(
  record: UpdateRunRecord,
  { reason, settlePluginConvergence, ...step }: UpdateRunStepInput,
): void {
  const settle = () => {
    if (settlePluginConvergence && step.step === "plugins" && step.status === "completed") {
      upsertStep(record, updateOwedStepRow("plugin-convergence"));
    }
  };
  if (
    record.finishedAtMs !== null &&
    (record.status === "succeeded" ||
      (record.status === "skipped" && record.reason === "already-current") ||
      record.status === "failed" ||
      record.status === "rolled-back") &&
    (step.status === "completed" ||
      (step.step === "plugins" && step.status === "failed") ||
      (step.status === "skipped" && step.step === "warning:recovery-artifact-cleanup")) &&
    [
      "recovery-artifact-cleanup",
      "warning:recovery-artifact-cleanup",
      "diagnostic:recovery-artifact-cleanup",
      "plugins",
    ].some((name) => step.step === name || step.step.startsWith(`${name}:`))
  ) {
    upsertStep(record, step);
    if (step.step === "plugins" && step.status === "failed" && updateRunOwesSteps(record)) {
      const cause = [step.detail?.trim().split("\n").at(-1), step.failureFacts?.[0]?.message];
      upsertStep(
        record,
        updateOwedStepRow("plugin-convergence", cause.filter(Boolean).join(" ") || "failed"),
      );
    }
    if (updateRunOwesSteps(record)) {
      settle();
    }
    return;
  }
  if (record.status === "running") {
    upsertStep(record, step);
    settle();
    if (reason !== undefined) {
      record.reason = reason;
    }
  }
}

export function persistRun(
  db: EngineConnection,
  record: UpdateRunRecord,
  options: UpdateRunLedgerOptions,
): UpdateRunRecord {
  record.updatedAtMs = Math.max(Date.now(), record.updatedAtMs + 1);
  const recovery = record.verification.recovery;
  record.steps = record.steps.filter((step) => step.step !== "finalize:data-at-risk");
  if (recovery?.serviceRestartSafe === false && recovery.dataAtRisk) {
    upsertStep(record, {
      step: "finalize:data-at-risk",
      status: "completed",
      failureFacts: [{ check: "update-recovery", code: recovery.dataAtRisk }],
    });
  }
  const row = encodeRun(record, options);
  executeSqliteQuerySync(
    db,
    getNodeSqliteKysely<Pick<DB, "update_runs">>(db)
      .updateTable("update_runs")
      .set(row)
      .where("run_id", "=", record.runId),
  );
  return decodeRun(row);
}

export function recordRejectedUpdateNoticeInTransaction(
  db: EngineConnection,
  {
    runId,
    milestone,
    ownerId,
  }: { runId: string; milestone: string; ownerId: string | null | undefined },
  delivery: QueuedDelivery,
  options: UpdateRunLedgerOptions,
): void {
  if (!tableExists(db, "update_runs")) {
    return;
  }
  const record = readUpdateRunRecord(db, runId);
  if (!record || !hasUpdateChatOrigin(record)) {
    return;
  }
  const { deliveryContext, noticeThread, sessionKey } = record.origin;
  // The captured transport route can differ from the original chat alias.
  // Never resolve it against the account active at recovery time.
  const route = noticeThread ?? deliveryContext;
  // A plugin can move a logical thread into the implicit reply slot. An
  // explicit quote cannot prove placement, and a pinned route is already resolved.
  const threadId =
    delivery.threadId?.toString() ??
    (!noticeThread && delivery.reply?.source === "implicit" ? delivery.reply.replyToId : undefined);
  if (
    (noticeThread && noticeThread.ownerId !== ownerId) ||
    (sessionKey !== undefined && sessionKey !== delivery.session?.key) ||
    (route?.channel !== undefined && route.channel !== delivery.channel) ||
    (route?.to !== undefined && (noticeThread?.resolvedTo ?? route.to) !== delivery.to) ||
    (route?.accountId !== undefined && route.accountId !== delivery.accountId) ||
    ((noticeThread || route?.threadId !== undefined) && route?.threadId !== threadId) ||
    (!sessionKey && !route?.to)
  ) {
    return;
  }
  if (milestone === "finished") {
    if (record.status === "running" || record.verification.noticeDelivered !== undefined) {
      return;
    }
    recordUpdateRunVerificationRecord(record, { noticeDelivered: false });
  } else {
    const step = record.steps.find((item) => item.step === "notice:" + milestone);
    if (step?.status === "skipped" || (!step && record.status !== "running")) {
      return;
    }
    // The original step records queue custody. Restart and the update watcher
    // still owe a final report even if a queued acknowledgement later fails.
    upsertStep(record, {
      step: "notice:" + milestone + ":delivery",
      status: "skipped",
      endedAtMs: Date.now(),
      detail: "The channel rejected the notice before dispatch.",
    });
  }
  persistRun(db, record, options);
}

export function mutateRunInTransaction(
  db: EngineConnection,
  runId: string,
  update: (record: UpdateRunRecord) => void,
  options: UpdateRunLedgerOptions,
  captureBefore?: (record: UpdateRunRecord) => void,
): UpdateRunRecord {
  const record = readUpdateRunRecord(db, runId);
  if (!record) {
    throw new Error(`Unknown update run: ${runId}`);
  }
  const before = JSON.stringify(record);
  captureBefore?.(structuredClone(record));
  update(record);
  return before === JSON.stringify(record) ? record : persistRun(db, record, options);
}

export function mutateRun(
  runId: string,
  update: (record: UpdateRunRecord) => void,
  options: UpdateRunLedgerOptions,
  captureBefore?: Parameters<typeof mutateRunInTransaction>[4],
): UpdateRunRecord {
  return runExistingOpenClawStateWriteTransaction(
    ({ db }) => mutateRunInTransaction(db, runId, update, options, captureBefore),
    options,
    {
      schemaSql: updateRunLedgerSchema,
      attributeUpdateWrite: options.attributeUpdateWrite,
      operationLabel: "update.run",
      busyTimeoutMs: options.busyTimeoutMs,
    },
  );
}

export const UPDATE_RUN_BOOKKEEPING_TIMEOUT_MS = 1_000;

const REQUIRED_UPDATE_RUN_STEPS = new Set<string>([
  ...UPDATE_RUN_PHASES,
  "candidate-admission",
  "global update",
  "global update (omit optional)",
  "candidate-doctor-lint",
  "previous generation restoration",
  "post-update verification",
  "task-delivery-recovery",
  "openclaw doctor",
  "package rollback",
  "config rollback",
  "git-runtime-rollback",
]);

export function isRequiredUpdateRunStep(step: UpdateRunStepInput): boolean {
  const key = updateRunStepKey(step.step);
  return (
    step.settlePluginConvergence === true ||
    REQUIRED_UPDATE_RUN_STEPS.has(key) ||
    step.status === "failed" ||
    step.reason !== undefined ||
    step.termination === "signal" ||
    key.startsWith("finalize:") ||
    key.startsWith("driver:") ||
    key.startsWith("notice:") ||
    key.startsWith("reconcile:") ||
    key.startsWith("diagnostic:database ") ||
    key.startsWith("git-rollback-")
  );
}

type RecoveryDiagnostics = Pick<UpdateRunRecord["verification"], "recovery" | "rollbackOutcome">;
type UpdateRunDiagnosticsInput =
  | UpdateRunDiagnostics
  | ((recorded: Readonly<RecoveryDiagnostics>) => UpdateRunDiagnostics);

export function applyUpdateRunDiagnostics(
  record: UpdateRunRecord,
  diagnostics: UpdateRunDiagnosticsInput,
): void {
  const {
    failure,
    verification,
    steps,
    recovery: observedRecovery,
    rollbackOutcome: observedRollback,
  } = typeof diagnostics === "function" ? diagnostics(record.verification) : diagnostics;
  if (failure && record.status === "running") {
    upsertStep(record, { ...failure, status: "failed" });
  } else if (failure && record.status === "failed") {
    const previous = record.steps.find((step) => step.step === updateRunStepKey(failure.step));
    if (previous?.status === "failed") {
      upsertStep(record, {
        ...previous,
        detail: previous.detail ?? failure.detail,
        exitCode: previous.exitCode ?? failure.exitCode,
        failureFacts: [
          ...new Map(
            [...(previous.failureFacts ?? []), ...(failure.failureFacts ?? [])].map((fact) => [
              JSON.stringify(fact),
              fact,
            ]),
          ).values(),
        ].slice(0, 5),
      });
    }
  }
  if (verification) {
    const { recovery, rollbackOutcome, booted, noticeDelivered, doctorHint } = record.verification;
    record.verification = { recovery, rollbackOutcome, booted, noticeDelivered, doctorHint };
    record.confirmedAtMs = null;
    for (const step of (steps ?? []).flatMap(updateRunStepsFromResultStep)) {
      upsertStep(record, step);
    }
  }
  const constraint = record.verification.recovery;
  const recovery =
    verification && constraint?.serviceRestartSafe === false
      ? !constraint.dataAtRisk &&
        observedRecovery?.serviceRestartSafe === false &&
        observedRecovery.dataAtRisk
        ? observedRecovery
        : constraint
      : observedRecovery;
  if (recovery || observedRollback || verification) {
    recordUpdateRunVerificationRecord(record, {
      ...verification,
      ...(verification ? record.verification : {}),
      ...(recovery ? { recovery } : {}),
      ...(observedRollback ? { rollbackOutcome: observedRollback } : {}),
    });
  }
}

export function recordUpdateRunDiagnostics(
  runId: string,
  diagnostics: UpdateRunDiagnosticsInput,
  warn: (message: string) => void,
  options: UpdateRunLedgerOptions = {},
): UpdateRunRecord | undefined {
  try {
    if (typeof diagnostics !== "function" && !hasUpdateRunDiagnostics(diagnostics)) {
      return undefined;
    }
    return mutateRun(runId, (record) => applyUpdateRunDiagnostics(record, diagnostics), options);
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    const fact = createUpdateErrorFact("requested", error, options.env);
    warn(
      `Update diagnostics could not be recorded (${fact.code}): ${fact.message ?? "no error message"}`,
    );
    return undefined;
  }
}

export function finishUpdateRun(
  runId: string,
  result: FinishUpdateRunInput,
  options: UpdateRunLedgerOptions = {},
  reportUpdateResult?: (payload: UpdateResultPayload) => void,
): UpdateRunRecord {
  let updateResult: UpdateResultPayload | undefined;
  const finished = runExistingOpenClawStateWriteTransaction(
    ({ db }) => {
      const record = mutateRunInTransaction(
        db,
        runId,
        (current) => applyFinishUpdateRun(current, result),
        options,
      );
      if (reportUpdateResult) {
        updateResult = claimUpdateResultInTransaction(db, record);
      }
      return record;
    },
    options,
    {
      schemaSql: updateRunLedgerSchema,
      operationLabel: "update.run",
      busyTimeoutMs: options.busyTimeoutMs,
    },
  );
  if (updateResult) {
    reportUpdateResult?.(updateResult);
  }
  return finished;
}

export function applyFinishUpdateRun(record: UpdateRunRecord, result: FinishUpdateRunInput): void {
  if (record.status === "running") {
    const diagnostics = result.diagnostics;
    if (diagnostics) {
      applyUpdateRunDiagnostics(record, diagnostics);
      if (!diagnostics.verification) {
        for (const step of (diagnostics.steps ?? []).flatMap(updateRunStepsFromResultStep)) {
          upsertStep(record, step);
        }
      }
    }
    record.before = { ...record.before, ...result.before };
    const failed =
      record.steps.find((step) => step.status === "failed" && step.failureFacts?.length) ??
      (result.status === "failed"
        ? record.steps.find((step) => step.step === record.phase)
        : undefined);
    finishUpdateRunRecord(record, result);
    if (result.status === "failed" || result.status === "rolled-back") {
      const summary = completeUpdateFailureSummary(record.reason, failed?.failureFacts);
      record.reason = summary.reason;
      if (failed) {
        failed.failureFacts = summary.failureFacts;
      } else {
        upsertStep(record, {
          step: "update",
          status: "failed",
          failureFacts: summary.failureFacts,
        });
      }
    }
  }
}

export function hasUpdateRunDiagnostics(diagnostics: UpdateRunDiagnostics): boolean {
  return Boolean(
    diagnostics.failure ||
    diagnostics.recovery ||
    diagnostics.rollbackOutcome ||
    diagnostics.verification,
  );
}
