import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import {
  openExistingOpenClawStateWriter,
  type ExistingOpenClawStateWriter,
} from "../state/openclaw-state-db-existing-write.js";
import { isPostgresSqlConnection } from "./sql-connection.js";
import { setSqliteBusyTimeout } from "./sqlite-busy-timeout.js";
import { isSqliteLockError } from "./sqlite-error-diagnostics.js";
import {
  retrySqliteWorkerAdmission,
  SQLITE_WORKER_ADMISSION_DEADLINE_MS,
} from "./sqlite-worker-admission-retry.js";
import {
  requestSqliteWorkerOperationAdmission,
  takeSqliteWorkerOperationAdmissionAttachment,
} from "./sqlite-worker-operation-admission.js";
import { PluginCohortRecoveryWriteBindingSchema } from "./update-plugin-cohort-schema.js";
import { claimUpdateResultInTransaction } from "./update-result-claim.js";
import { resolveUpdateRunCodecEnv, type UpdateRunLedgerOptions } from "./update-run-codec.js";
import { createUpdateRun } from "./update-run-ledger.js";
import type {
  UpdateRunWriteCommand,
  UpdateRunWriteOperations,
} from "./update-run-mutation.types.js";
import { readPluginCohortRecoveryInDatabase, readRecovery } from "./update-run-recovery-store.js";
import { pluginCohortRecoveryMatchesSource } from "./update-run-recovery.js";
import { recordUpdateRunVerificationRecord } from "./update-run-verification.js";
import {
  applyFinishUpdateRun,
  applyUpdateRunDiagnostics,
  applyUpdateRunPhase,
  applyUpdateRunStep,
  isRequiredUpdateRunStep,
  UPDATE_RUN_BOOKKEEPING_TIMEOUT_MS,
  mutateRunInTransaction,
  updateRunLedgerSchema,
} from "./update-run-write.js";

export function openUpdateRunWriter(options: UpdateRunLedgerOptions): ExistingOpenClawStateWriter {
  return openExistingOpenClawStateWriter(options, {
    schemaSql: updateRunLedgerSchema,
    operationLabel: "update.run",
  });
}

export function withUpdateRunWriteAdmission<T>(
  operation: (assertCurrent: (stage: "transaction" | "commit") => void) => T,
): T {
  const assertCurrent = (stage: "transaction" | "commit") =>
    requestSqliteWorkerOperationAdmission({
      stage,
      facts: undefined,
      ...(stage === "commit"
        ? {
            deadlineMs: resolveTimeoutMs(
              "infra.sqlite-worker-admission-deadline",
              SQLITE_WORKER_ADMISSION_DEADLINE_MS,
            ),
          }
        : {}),
    });
  return retrySqliteWorkerAdmission(() => operation(assertCurrent), { maxAttempts: 3 });
}

export function recordUpdateRunMutationInWorker(
  command: UpdateRunWriteCommand,
  stateOptions: UpdateRunLedgerOptions,
  assertCurrent: (stage: "transaction" | "commit") => void,
  writer: () => ExistingOpenClawStateWriter,
): UpdateRunWriteOperations["updateRuns.recordStep"]["output"] {
  const { input } = command;
  const bookkeeping =
    command.type === "updateRuns.recordStep" &&
    !input.requireNoRecovery &&
    !isRequiredUpdateRunStep(command.input.step);
  const busyTimeoutMs = Math.min(
    input.busyTimeoutMs ??
      resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
    bookkeeping
      ? resolveTimeoutMs("infra.update-run-bookkeeping", UPDATE_RUN_BOOKKEEPING_TIMEOUT_MS)
      : Infinity,
  );
  const options = {
    ...stateOptions,
    busyTimeoutMs,
    redactPaths: input.redactPaths,
  };
  const codecOptions = {
    ...options,
    env: resolveUpdateRunCodecEnv(options.env, input.redactionFacts),
  };
  if (command.type === "updateRuns.create") {
    return {
      kind: "recorded",
      record: createUpdateRun(command.input.run, codecOptions, assertCurrent),
    };
  }
  let entered = false;
  try {
    assertCurrent("transaction");
    return writer().run(({ db }) => {
      entered = true;
      if (
        !isPostgresSqlConnection(db) &&
        busyTimeoutMs > resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS)
      ) {
        setSqliteBusyTimeout(
          db,
          resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS),
        );
      }
      if (input.requireNoRecovery) {
        const binding = input.pluginCohort;
        const eligible =
          binding &&
          (command.type === "updateRuns.recordPhase" ||
            command.type === "updateRuns.recordStep" ||
            command.type === "updateRuns.recordDiagnostics");
        const pair = eligible ? readPluginCohortRecoveryInDatabase(db, input.runId) : undefined;
        const recovery = readRecovery(db, input.runId);
        if (recovery) {
          if (
            !binding ||
            !pair ||
            binding.runId !== input.runId ||
            binding.transactionId !== pair.cohort.transactionId ||
            binding.installKey !== pair.cohort.installKey ||
            !pluginCohortRecoveryMatchesSource(pair, options)
          ) {
            assertCurrent("commit");
            return { kind: "recovery-required", recovery };
          }
          const admitted = PluginCohortRecoveryWriteBindingSchema.parse(
            takeSqliteWorkerOperationAdmissionAttachment(),
          );
          if (
            admitted.runId !== binding.runId ||
            admitted.transactionId !== binding.transactionId ||
            admitted.installKey !== binding.installKey
          ) {
            throw new Error("Plugin cohort bookkeeping lost its admitted operation");
          }
        }
      }
      const record = mutateRunInTransaction(
        db,
        input.runId,
        (current) => {
          if (command.type === "updateRuns.recordPhase") {
            applyUpdateRunPhase(current, command.input.phase, command.input.patch);
          } else if (command.type === "updateRuns.recordStep") {
            applyUpdateRunStep(current, command.input.step);
          } else if (command.type === "updateRuns.finish") {
            applyFinishUpdateRun(current, command.input.result);
          } else if (command.type === "updateRuns.recordVerification") {
            recordUpdateRunVerificationRecord(current, command.input.verification, command.input);
          } else {
            const diagnostics = command.input.diagnostics;
            applyUpdateRunDiagnostics(
              current,
              command.input.preserveRecovery
                ? {
                    ...diagnostics,
                    recovery: current.verification.recovery ?? diagnostics.recovery,
                    rollbackOutcome:
                      current.verification.rollbackOutcome ?? diagnostics.rollbackOutcome,
                  }
                : diagnostics,
            );
          }
        },
        codecOptions,
      );
      const updateResult =
        command.type === "updateRuns.finish"
          ? claimUpdateResultInTransaction(db, record)
          : undefined;
      assertCurrent("commit");
      return { kind: "recorded", record, ...(updateResult ? { updateResult } : {}) };
    }, options);
  } catch (cause) {
    if (entered || !isSqliteLockError(cause)) {
      throw cause;
    }
    if (bookkeeping) {
      return { kind: "bookkeeping-skipped" };
    }
    throw new Error(
      "Update history database is locked; required recovery evidence was not recorded. Wait for the writer to finish, then retry `openclaw update`.",
      { cause },
    );
  }
}
