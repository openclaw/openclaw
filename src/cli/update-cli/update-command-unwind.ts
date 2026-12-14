import { formatErrorMessage } from "../../infra/errors.js";
import { createUpdateErrorFact } from "../../infra/update-failure-facts.js";
import { getUpdateRun } from "../../infra/update-run-ledger.js";
import { assertUpdateRecoveryAdmission } from "../../infra/update-run-recovery-admission.js";
import { UpdateRecoveryRequiredError } from "../../infra/update-run-recovery.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import { ExitError } from "../../runtime.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import type { UpdateCommandOptions } from "./shared.js";
import { UpdateActivationTimeoutError } from "./update-command-activation.js";
import { runMutableUpdateRecovery } from "./update-command-mutable-signals.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import { assertUpdateCommandRecoveryState } from "./update-command-recovery.js";
import {
  createUpdateCommandFailureResult,
  UpdateCommandFailure,
  UpdateCommandFinalizedRecoveryFailure,
  UpdateCommandPendingRecoveryFailure,
  mergeWindowsTaskRecoveryFailure,
} from "./update-command-result.js";
import { completeUpdateCommandRun } from "./update-command-run.js";
import type { UpdateCommandRecoveryState } from "./update-command-service-maintenance.js";
import {
  deferUpdateCommandTerminalResult,
  hasDeferredUpdateCommandTerminalResult,
  prepareUnexpectedUpdateCommandFailure,
} from "./update-command-terminal.js";

export async function withUpdateCommandRecoveryUnwind(
  opts: UpdateCommandOptions & { run: NonNullable<UpdateCommandOptions["run"]> },
  recoveryState: UpdateCommandRecoveryState,
  operation: () => Promise<void>,
): Promise<void> {
  const run = opts.run;
  const primaryResult = (error: unknown) =>
    error instanceof UpdateCommandFailure
      ? error.result
      : (recoveryState.triageTarget.failureResult ?? {
          ...createUpdateCommandFailureResult({
            mode: "unknown",
            root: recoveryState.triageTarget.root,
            durationMs: 0,
            failure: {
              cause: error,
              detail: createUpdateErrorFact("update", error, run.env).message,
            },
          }),
          runId: run.runId,
        });
  const pendingFailure = (cause: unknown, original: unknown, nextStep?: string) =>
    new UpdateCommandPendingRecoveryFailure(
      primaryResult(original),
      [
        formatErrorMessage(cause),
        ...(original === cause
          ? []
          : [`First failure: ${createUpdateErrorFact("update", original, run.env).message}`]),
        ...(nextStep ? [nextStep] : []),
      ].join("\n"),
      { cause },
    );
  const settlePending = async (error: UpdateCommandFailure) => {
    if (opts.recovery) {
      return error;
    }
    try {
      await recoveryState.windowsTaskAutoStartRecovery?.complete(false, { preserveState: true });
      return error;
    } catch (cause) {
      return new UpdateCommandPendingRecoveryFailure(
        error.result,
        `${formatErrorMessage(error)}; Windows suspension settlement failed: ${formatErrorMessage(cause)}`,
        {
          cause: new AggregateError([error, cause], "Pending update cleanup failed", {
            cause: error,
          }),
        },
      );
    }
  };
  let failure: { error: unknown } | undefined;
  try {
    await withCommandProcessScope(operation);
    run.executorFence?.assertCurrent();
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw await settlePending(pendingFailure(error, error));
    }
    try {
      run.executorFence?.assertCurrent();
    } catch (cause) {
      throw await settlePending(
        new UpdateCommandPendingRecoveryFailure(primaryResult(error), formatErrorMessage(cause), {
          cause: new AggregateError([error, cause], "Update executor was lost", { cause: error }),
        }),
      );
    }
    if (
      error instanceof UpdateCommandPendingRecoveryFailure ||
      error instanceof UpdateCommandFinalizedRecoveryFailure
    ) {
      throw await settlePending(error);
    }
    let preparationTimeout = false;
    if (error instanceof UpdateActivationTimeoutError && !recoveryState.ledgerHandoffOwned) {
      try {
        const current = getUpdateRun(run.runId, run);
        preparationTimeout =
          current?.status === "running" &&
          ["requested", "staging", "validating"].includes(current.phase);
      } catch (cause) {
        throw await settlePending(pendingFailure(cause, error));
      }
    }
    if (
      (error instanceof UpdateCommandRecoveryPendingError && !preparationTimeout) ||
      error instanceof UpdateRecoveryRequiredError ||
      opts.recovery
    ) {
      throw await settlePending(pendingFailure(error, error));
    }
    failure = { error };
  }
  if (opts.recovery) {
    return;
  }
  if (recoveryState.ledgerHandoffOwned && !recoveryState.ledgerHandoffCompleted) {
    let cause = failure?.error ?? new Error("Update finalization has no confirmed outcome.");
    try {
      await recoveryState.windowsTaskAutoStartRecovery?.complete(false);
    } catch (error) {
      cause = new AggregateError([cause, error], "Migrated handoff recovery remains pending", {
        cause,
      });
    }
    throw pendingFailure(cause, failure?.error ?? cause);
  }
  if (!recoveryState.ledgerHandoffOwned) {
    const pluginCohort =
      !failure &&
      !recoveryState.windowsTaskAutoStartRecovery &&
      run.completionOwner === "gateway-restart" &&
      run.gatewayRestartRequired === true &&
      hasDeferredUpdateCommandTerminalResult(run) &&
      run.executorFence
        ? { runId: run.runId, fence: run.executorFence }
        : undefined;
    const admitRecovery = async () => {
      const paths = new Set<string>();
      for (const env of [run.env, recoveryState.triageTarget.env]) {
        const file = resolveOpenClawStateSqlitePath(env);
        if (paths.has(file)) {
          continue;
        }
        paths.add(file);
        await assertUpdateRecoveryAdmission({ env, pluginCohort });
        const current = assertUpdateCommandRecoveryState({ ...opts, run: { ...run, env } });
        if (current && !pluginCohort) {
          throw new UpdateRecoveryRequiredError(current.pair.reservation);
        }
      }
    };
    try {
      await runMutableUpdateRecovery(admitRecovery);
    } catch (error) {
      const pending = pendingFailure(error, failure?.error ?? error);
      if (
        failure &&
        !(failure.error instanceof UpdateCommandFailure) &&
        !run.executorFence &&
        !recoveryState.windowsTaskAutoStartRecovery &&
        !hasDeferredUpdateCommandTerminalResult(run)
      ) {
        const original = failure.error;
        deferUpdateCommandTerminalResult(run, async (settlementFailure, onTerminalRecord) => {
          if (settlementFailure !== pending) {
            throw settlementFailure;
          }
          try {
            await admitRecovery();
          } catch (cause) {
            throw pendingFailure(cause, original);
          }
          const recorded = await prepareUnexpectedUpdateCommandFailure(
            original,
            opts,
            onTerminalRecord,
          );
          if (recorded instanceof UpdateCommandPendingRecoveryFailure) {
            throw recorded;
          }
          return recorded.result;
        });
      }
      throw await settlePending(pending);
    }
  }
  try {
    await runMutableUpdateRecovery(async () => {
      await recoveryState.windowsTaskAutoStartRecovery?.restore();
      await recoveryState.windowsTaskAutoStartRecovery?.complete();
    });
  } catch (restoreError) {
    let error = restoreError;
    try {
      await runMutableUpdateRecovery(async () => {
        await recoveryState.windowsTaskAutoStartRecovery?.complete(false);
      });
    } catch (compensationError) {
      error = new AggregateError(
        [error, compensationError],
        `Windows task autostart recovery failed: ${formatErrorMessage(error)}; ${formatErrorMessage(compensationError)}`,
        { cause: error },
      );
    }
    failure = mergeWindowsTaskRecoveryFailure(failure, error);
  }
  if (failure) {
    if (failure.error instanceof ExitError) {
      throw failure.error;
    }
    if (!recoveryState.ledgerHandoffOwned && !hasDeferredUpdateCommandTerminalResult(run)) {
      if (failure.error instanceof UpdateCommandFailure) {
        completeUpdateCommandRun(failure.error.result, run);
      } else {
        const original = failure.error;
        failure.error = await runMutableUpdateRecovery(() =>
          prepareUnexpectedUpdateCommandFailure(original, opts),
        );
      }
    }
    throw failure.error;
  }
}
