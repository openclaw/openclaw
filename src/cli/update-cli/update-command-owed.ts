import { checkShellCompletionStatus } from "../../commands/doctor-completion.js";
import { resolveGatewayService } from "../../daemon/service.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { resolveOpenClawPackageRoot } from "../../infra/openclaw-root.js";
import {
  readOwedUpdateSteps,
  recordUpdateRunOwedStep,
  settleUpdateRunOwedStep,
} from "../../infra/update-run-ledger.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../../infra/update-run-limits.js";
import {
  formatUpdateOwedStep,
  isUpdateOwedStepId,
  selectUpdateOwedSteps,
  UPDATE_OWED_STEP_HISTORY,
  updateOwedStepRow,
  type UpdateOwedStep,
  type UpdateOwedStepId,
} from "../../infra/update-run-owed-step.js";
import { listUpdateRunsAsync } from "../../infra/update-run-reader.js";
import { recordUpdateRunStepAsync } from "../../infra/update-run-write.async.js";
import type { UpdateRunResult } from "../../infra/update-runner-types.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { defaultRuntime } from "../../runtime.js";
import { CLI_NAME } from "../cli-name.js";
import { formatCliCommand } from "../command-format.js";
import type { UpdateCommandOptions } from "./shared.js";
import {
  listOwedPluginSteps,
  pluginPhaseConverged,
  type PostCorePluginUpdateResult,
} from "./update-command-plugins-internals.js";
import { recordServiceReconciliationWarning } from "./update-command-result.js";
import {
  inspectManagedGatewayServiceBeforeUpdate,
  readGatewayServiceStateForUpdate,
} from "./update-command-service-plan.js";

type OwedRun = Pick<NonNullable<UpdateCommandOptions["run"]>, "runId" | "env" | "busyTimeoutMs">;
export type OwedStep = { id: UpdateOwedStepId; reason: string };

type OwedStepRetries = Partial<
  Record<UpdateOwedStepId, (step: UpdateOwedStep) => Promise<string | undefined>>
>;

export function recordOwedUpdateStep(run: OwedRun | undefined, step: OwedStep): boolean {
  if (!run) {
    return false;
  }
  try {
    return recordUpdateRunOwedStep(run.runId, step.id, step.reason, run);
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    return false;
  }
}

export function oweServiceDefinitionRefresh(
  run: OwedRun | undefined,
  result: UpdateRunResult,
  serviceEnv: NodeJS.ProcessEnv,
  assertCurrent: () => void,
  failure?: string,
): void {
  const warning =
    `Gateway service still points outside the updated install ${result.root}. ` +
    (failure ? `Automatic service staging failed: ${failure}. ` : "") +
    `Run \`${formatCliCommand("openclaw gateway install --force", serviceEnv)}\`, then \`${formatCliCommand("openclaw gateway restart", serviceEnv)}\`.`;
  recordServiceReconciliationWarning(result, serviceEnv, warning);
  assertCurrent();
  recordOwedUpdateStep(run, { id: "service-definition", reason: warning });
}

export function warnOwedUpdateStep(
  result: Pick<UpdateRunResult, "steps" | "root">,
  step: OwedStep,
  recorded: boolean,
): void {
  result.steps.push({
    name: step.id,
    command: "openclaw update repair",
    cwd: result.root ?? "",
    durationMs: 0,
    exitCode: 0,
    advisory: { kind: "recoverable-maintenance", message: formatUpdateOwedStep(step, process.env) },
    warnings: recorded ? [] : [formatUpdateOwedStep(step, {}, UPDATE_RUN_TEXT_LIMIT)],
  });
}

export async function retryOwedUpdateSteps(
  run: OwedRun,
  retries: OwedStepRetries,
): Promise<OwedStep[]> {
  const stillOwed: OwedStep[] = [];
  try {
    const heldByRun = new Map<string, UpdateOwedStep[]>();
    for (const held of readOwedUpdateSteps(run)) {
      heldByRun.set(held.runId, [...(heldByRun.get(held.runId) ?? []), held]);
    }
    heldByRun.delete(run.runId);
    for (const held of [...heldByRun.values()].flat()) {
      const retry = isUpdateOwedStepId(held.id) ? retries[held.id] : undefined;
      if (!isUpdateOwedStepId(held.id) || !retry) {
        continue;
      }
      const reason = await retry(held).catch((error: unknown) => {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        return held.reason;
      });
      if (reason === undefined) {
        settleUpdateRunOwedStep(held.runId, held.id, run);
      } else {
        const step = { id: held.id, reason };
        recordOwedUpdateStep(run, step);
        stillOwed.push(step);
      }
    }
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    defaultRuntime.error(
      `Warning: owed update steps could not be retried: ${formatErrorMessage(error)}`,
    );
  }
  return stillOwed;
}

export function retryOwedPluginSteps(
  plugins: PostCorePluginUpdateResult | undefined,
  doctorCompleted: boolean,
): OwedStepRetries {
  const converged = pluginPhaseConverged(plugins);
  const owedNow = new Map<string, string>(
    listOwedPluginSteps(plugins).map((step) => [step.id, step.reason]),
  );
  return {
    "plugin-convergence": async (step) => (converged ? owedNow.get(step.id) : step.reason),
    "post-plugin-doctor": async (step) =>
      converged && doctorCompleted ? owedNow.get(step.id) : step.reason,
  };
}

export async function shellProfileStillOwes(reason: string): Promise<string | undefined> {
  return (await checkShellCompletionStatus(CLI_NAME)).usesSlowPattern ? reason : undefined;
}

export async function serviceDefinitionStillOwes(
  root: string,
  env: NodeJS.ProcessEnv | undefined,
  reason: string,
  timeoutMs: number,
): Promise<string | undefined> {
  const state = await readGatewayServiceStateForUpdate(resolveGatewayService(), env, timeoutMs);
  const verdict = await inspectManagedGatewayServiceBeforeUpdate({
    state,
    root,
    allowIncompleteInspection: true,
    allowInstallRootChange: true,
  });
  return verdict.kind === "absent" ||
    (verdict.kind === "owned" && !verdict.requiresInstallRootRefresh)
    ? undefined
    : reason;
}

export async function settleOwedServiceDefinition(runId: string): Promise<void> {
  try {
    const runs = await listUpdateRunsAsync({ limit: UPDATE_OWED_STEP_HISTORY });
    const owed = selectUpdateOwedSteps(runs).find((step) => step.id === "service-definition");
    const root = await resolveOpenClawPackageRoot({ moduleUrl: import.meta.url });
    if (
      owed &&
      root &&
      !(await serviceDefinitionStillOwes(root, process.env, owed.reason, 10_000))
    ) {
      await recordUpdateRunStepAsync(runId, updateOwedStepRow(owed.id));
    }
  } catch (error) {
    defaultRuntime.error(`Owed service definition check failed: ${formatErrorMessage(error)}`);
  }
}

export async function settleOwedStepsAfterFinalization(
  run: OwedRun,
  observed: {
    root: string;
    completionFailure?: string;
    plugins: PostCorePluginUpdateResult;
    timeoutMs: number;
  },
): Promise<OwedStep[]> {
  const failed: OwedStep[] = [
    ...listOwedPluginSteps(observed.plugins),
    ...(observed.completionFailure
      ? [{ id: "shell-completion" as const, reason: observed.completionFailure }]
      : []),
  ];
  for (const step of failed) {
    recordOwedUpdateStep(run, step);
  }
  const stillOwed = await retryOwedUpdateSteps(run, {
    ...retryOwedPluginSteps(observed.plugins, true),
    "shell-completion": (step) => shellProfileStillOwes(step.reason),
    "service-definition": (step) =>
      serviceDefinitionStillOwes(observed.root, run.env, step.reason, observed.timeoutMs),
  });
  return [...failed, ...stillOwed];
}
