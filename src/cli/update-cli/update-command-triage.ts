import { randomUUID } from "node:crypto";
import {
  sanitizeTriageUpdateFailure,
  writeTriageUpdateFailure,
} from "../../commands/triage-update.js";
import { resolveStateDir } from "../../config/paths.js";
import { collectNestedErrorCandidates } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveInstallationTarget } from "../../infra/installation-target-context.js";
import { readControlPlaneUpdateSentinelMeta } from "../../infra/update-control-plane-sentinel.js";
import { preparePublicUpdateFailureIdentifiers } from "../../infra/update-failure-public-identifiers.js";
import { POST_CORE_UPDATE_ENV } from "../../infra/update-post-core-context.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import type { UpdateTriageTarget as TriageTarget } from "../../infra/update-triage.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { defaultRuntime, ExitError } from "../../runtime.js";
import { classifyUpdateOutcome } from "../../shared/update-outcome-classification.js";
import {
  isUpdatePrerequisiteRefusal,
  isVerifiedUpdateRollback,
} from "../../shared/update-outcome.js";
import { formatInstallationTargetCommand } from "../installation-target-format.js";
import { exitCliAfterOutput } from "../one-shot-exit.js";
import { isTerminalInteractive } from "../terminal-interactivity.js";
import { resolveNodeRunner, resolveUpdateRoot, type UpdateCommandOptions } from "./shared.js";
import { runInteractiveUpdateFailureAction } from "./update-command-report.js";
import {
  reportUpdateCommandPendingRecovery,
  UpdateCommandFailure,
  UpdateCommandFinalizedRecoveryFailure,
  UpdateCommandPendingRecoveryFailure,
} from "./update-command-result.js";

export type UpdateTriageTarget = TriageTarget & { failureResult?: UpdateRunResult };

type UpdateFailureTriageOptions = Pick<UpdateCommandOptions, "json" | "yes" | "dryRun" | "run"> & {
  invocationCwd?: string;
  operatorEnv?: NodeJS.ProcessEnv;
};

export async function withUpdateFailureTriage(
  opts: UpdateFailureTriageOptions,
  target: UpdateTriageTarget,
  run: () => Promise<void>,
): Promise<void> {
  const handleFailure = await prepareUpdateCommandFailureTriage(opts, target);
  try {
    await run();
  } catch (error) {
    await handleFailure(error);
  }
}

export async function prepareUpdateCommandFailureTriage(
  opts: UpdateFailureTriageOptions,
  target: UpdateTriageTarget,
): Promise<(error: unknown) => Promise<void>> {
  const updateAttemptId = opts.run?.runId ?? randomUUID();
  const mode = opts.json
    ? "json"
    : !opts.yes && isTerminalInteractive()
      ? "interactive"
      : "non-interactive";
  if (mode === "interactive") {
    await preparePublicUpdateFailureIdentifiers();
  }
  const { prepareUpdateFailureTriage } = await import("../../infra/update-triage.js");
  const runTriage = await prepareUpdateFailureTriage({
    mode,
    runtime: {
      ...defaultRuntime,
      log: opts.json ? defaultRuntime.error : defaultRuntime.log,
    },
    invocationCwd: opts.invocationCwd,
    operatorEnv: opts.operatorEnv,
  });
  return async (error) => {
    if (error instanceof ExitError) {
      throw error;
    }
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    const causes = collectNestedErrorCandidates(error);
    const finalized = causes.find(
      (cause) => cause instanceof UpdateCommandFinalizedRecoveryFailure,
    );
    if (finalized) {
      return exitCliAfterOutput(defaultRuntime, finalized.exitCode);
    }
    const pending = causes.find((cause) => cause instanceof UpdateCommandPendingRecoveryFailure);
    if (pending) {
      return reportUpdateCommandPendingRecovery(pending, opts);
    }
    const reportedFailure = error instanceof UpdateCommandFailure;
    if (
      reportedFailure &&
      (error.result.reason === "invalid-dev-target" ||
        isUpdatePrerequisiteRefusal(error.result.reason))
    ) {
      return exitCliAfterOutput(defaultRuntime, error.exitCode);
    }
    const rollbackCompleted = reportedFailure && isVerifiedUpdateRollback(error.result);
    if (
      rollbackCompleted &&
      (mode !== "interactive" ||
        target.env.OPENCLAW_UPDATE_RUN_HANDOFF === "1" ||
        error.result.steps.some((step) => step.termination === "signal"))
    ) {
      return exitCliAfterOutput(defaultRuntime, error.exitCode);
    }
    if (
      (!reportedFailure || classifyUpdateOutcome(error.result) === "failed") &&
      !opts.dryRun &&
      target.env[POST_CORE_UPDATE_ENV] !== "1"
    ) {
      const failure = reportedFailure
        ? { result: error.result, ...(error.detail ? { error: error.detail } : {}) }
        : {
            ...(target.failureResult ? { result: target.failureResult } : {}),
            error: formatErrorMessage(error),
          };
      if (target.env.OPENCLAW_UPDATE_RUN_HANDOFF === "1") {
        try {
          const meta = await readControlPlaneUpdateSentinelMeta(target.env);
          if (!meta?.triageContextPath) {
            throw new Error("Managed update triage context path is unavailable.", { cause: error });
          }
          const updateResultPath = await writeTriageUpdateFailure(failure, {
            env: target.env,
            ...(meta?.triageContextPath ? { outputPath: meta.triageContextPath } : {}),
          });
          defaultRuntime.error(
            `To start a repair agent, run ${formatInstallationTargetCommand(
              ["openclaw", "triage", "--run", "--update-result", updateResultPath],
              resolveInstallationTarget(target.env),
              { env: target.env },
            )}`,
          );
        } catch (exportError) {
          const diagnostic = sanitizeTriageUpdateFailure(
            { error: formatErrorMessage(exportError) },
            { env: target.env, stateDir: resolveStateDir(target.env) },
          );
          defaultRuntime.error(
            `Managed update failure diagnostics could not be saved: ${diagnostic.error}`,
          );
        }
      } else {
        let nextAction: "triage" | "handled" = "triage";
        if (mode === "interactive") {
          try {
            nextAction = await runInteractiveUpdateFailureAction({
              attemptId: updateAttemptId,
              env: opts.run?.env ?? target.env,
              ...(rollbackCompleted ? { rollbackCompleted: true } : {}),
              runtime: defaultRuntime,
            });
          } catch (reportError) {
            defaultRuntime.error(
              `Update failure report could not be prepared: ${formatErrorMessage(reportError)}`,
            );
            nextAction = "handled";
          }
        }
        if (nextAction === "triage") {
          await runTriage({
            failure,
            target:
              mode === "interactive"
                ? target
                : { ...target, nodeRunner: target.nodeRunner ?? resolveNodeRunner() },
            resolveRoot: resolveUpdateRoot,
          });
        }
      }
    }
    if (reportedFailure) {
      exitCliAfterOutput(defaultRuntime, error.exitCode);
    }
    throw error;
  };
}
