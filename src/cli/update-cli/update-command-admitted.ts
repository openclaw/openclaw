import { withGatewayServiceUpdateAuthority } from "../../daemon/service-update-authority.js";
import type { UpdateRecoveryFence } from "../../infra/update-run-recovery.js";
import { withCommandProcessScope } from "../../process/exec-spawn.js";
import type { Trial } from "../../update/store.js";
import { createGatewayRestartDeadline } from "../daemon-cli/restart-health-deadline.js";
import { createUpdateProgress } from "./progress.js";
import type { UpdateCommandOptions } from "./shared.js";
import { UpdateActivationTimeoutError } from "./update-command-activation.js";
import type { UpdateCommandExecutorOptions } from "./update-command-executor-options.js";
import {
  captureUpdateCommandExecutorAuthority,
  type UpdateCommandExecutor,
  withUpdateCommandExecutor,
} from "./update-command-executor.js";
import type { InitializedUpdate } from "./update-command-initialization.js";
import { admitUpdateRequesterContinuation } from "./update-command-managed-context.js";
import { assertUpdatePackageActivationAdmission } from "./update-command-package-activation.js";
import { UpdateCommandRecoveryPendingError } from "./update-command-recovery-error.js";
import {
  admitUpdateCommandRun,
  resolveUpdateCommandAdmissionRoot,
  withUpdatePreviewSignals,
  type prepareUpdateCommand,
} from "./update-command-run.js";
import { withUpdateInProgressEnv } from "./update-command-service-env.js";
import type { UpdateCommandRecoveryState } from "./update-command-service.js";
import {
  prepareUnexpectedUpdateCommandFailure,
  withUpdateCommandTerminalResult,
} from "./update-command-terminal.js";
import { prepareUpdateCommandFailureTriage } from "./update-command-triage.js";
import { withUpdateCommandRecoveryUnwind } from "./update-command-unwind.js";

export async function runAdmittedUpdate(
  inputOpts: UpdateCommandOptions,
  prepared: NonNullable<Awaited<ReturnType<typeof prepareUpdateCommand>>> & {
    nodeOnlyTrial?: Trial;
  },
  recoveryState: UpdateCommandRecoveryState,
  invocationCwd: string | undefined,
  env: NodeJS.ProcessEnv,
  executeUpdate: (
    opts: UpdateCommandOptions,
    presentation: ReturnType<typeof createUpdateProgress>,
    executor: UpdateCommandExecutor,
  ) => Promise<void>,
  initialization?: InitializedUpdate,
  executorOptions?: UpdateCommandExecutorOptions,
): Promise<void> {
  const refusal = initialization?.refusal;
  const serviceRoot = initialization
    ? initialization.refusal
      ? initialization.refusal.report.serviceRoot
      : initialization.target.managedServiceRoot
    : prepared.servicePlan?.serviceRoot;
  // Service/state admission may use A while the executor updates B and retains A.
  const executorRoot = initialization
    ? initialization.refusal
      ? initialization.refusal.report.root
      : initialization.target.root
    : (prepared.servicePlan?.rootRedirect?.root ?? prepared.discoveredRoot);
  let initializedFence: UpdateRecoveryFence | undefined;
  let assertInitializationCurrent: (() => void) | undefined;
  if (initialization) {
    const fence = await initialization.executor.enter(executorRoot, {
      preflight: true,
      serviceRoot,
    });
    initializedFence = fence;
    assertInitializationCurrent = () => {
      fence.assertCurrent();
      assertUpdatePackageActivationAdmission(executorRoot, {
        serviceRoot,
        dryRun: inputOpts.dryRun,
      });
    };
  }
  recoveryState.triageTarget.root = prepared.discoveredRoot;
  let admittedRun: NonNullable<UpdateCommandOptions["run"]> | undefined;
  let deadline: ReturnType<typeof createGatewayRestartDeadline> | undefined;
  let disposePresentation: (() => void) | undefined;
  let executionStarted = false;
  const admitAndExecute = async (
    registerRun: (run: NonNullable<UpdateCommandOptions["run"]>) => void | Promise<void>,
  ) => {
    try {
      const run = await admitUpdateCommandRun({
        opts: inputOpts,
        root: resolveUpdateCommandAdmissionRoot(prepared),
        serviceRoot,
        env,
        initialization,
        assertCurrent: assertInitializationCurrent,
        expectedForeground:
          prepared.controlPlaneUpdateSentinelMeta?.completionOwner === "gateway-restart" ||
          undefined,
        installKind: prepared.installKind,
        nodeOnlyTrial: prepared.nodeOnlyTrial,
        onAdmitted: async (admitted) => {
          admittedRun = admitted;
          admitted.executorFence = initializedFence;
          await registerRun(admitted);
        },
      });
      deadline =
        !inputOpts.dryRun && inputOpts.timeout !== undefined && prepared.timeoutMs !== undefined
          ? createGatewayRestartDeadline({
              timeoutMs: prepared.timeoutMs,
              timeoutError: new UpdateActivationTimeoutError(
                resolveUpdateCommandAdmissionRoot(prepared),
                prepared.timeoutMs,
              ),
            })
          : undefined;
      run.deadline = deadline;
      const opts = { ...inputOpts, run };
      prepared.controlPlaneUpdateSentinelMeta = {
        ...prepared.controlPlaneUpdateSentinelMeta,
        runId: run.runId,
      };
      assertInitializationCurrent?.();
      const presentation = createUpdateProgress(!opts.json, run);
      disposePresentation = presentation.dispose;
      const executeWith = (executor: UpdateCommandExecutor) =>
        withUpdatePreviewSignals(opts, async () => {
          await admitUpdateRequesterContinuation(run, executor, executorRoot, serviceRoot);
          if (deadline) {
            run.executorFence = await executor.enter(executorRoot, {
              preflight: true,
              serviceRoot,
            });
          }
          const execute = () => {
            executionStarted = true;
            return withUpdateCommandRecoveryUnwind(opts, recoveryState, () =>
              withCommandProcessScope(async () => {
                if (refusal) {
                  assertInitializationCurrent?.();
                  throw refusal;
                }
                deadline?.signal.throwIfAborted();
                await executeUpdate(opts, presentation, executor);
                deadline?.signal.throwIfAborted();
              }, deadline?.signal),
            );
          };
          if (inputOpts.dryRun || !prepared.controlPlaneUpdateSentinelMeta?.handoffId) {
            return execute();
          }
          // The admitted helper owns native stop and recovery for this invocation.
          // A handoff tuple alone never grants authority to an ordinary service caller.
          const fence =
            run.executorFence ??
            (await executor.enter(executorRoot, { preflight: true, serviceRoot }));
          run.executorFence = fence;
          const runId = run.runId;
          const assertCurrent = () => {
            if (opts.run !== run || run.runId !== runId || run.executorFence !== fence) {
              throw new UpdateCommandRecoveryPendingError(
                "Managed updater lost its admitted executor.",
              );
            }
            captureUpdateCommandExecutorAuthority(fence, runId);
          };
          return withGatewayServiceUpdateAuthority(assertCurrent, execute, {
            originalRoot: captureUpdateCommandExecutorAuthority(fence, runId).installKey,
          });
        });
      await (initialization
        ? executeWith(initialization.executor)
        : withUpdateCommandExecutor(run.runId, executeWith, executorOptions));
    } catch (error) {
      // Execution owns recovery; only failures before execution starts are terminalized here.
      if (!executionStarted && admittedRun) {
        throw await prepareUnexpectedUpdateCommandFailure(error, {
          ...inputOpts,
          run: admittedRun,
        });
      }
      throw error;
    } finally {
      deadline?.dispose();
      if (!initialization) {
        disposePresentation?.();
      }
    }
  };
  if (initialization) {
    return admitAndExecute((run) => initialization.registerRun(run, () => disposePresentation?.()));
  }
  let handleFailure: Awaited<ReturnType<typeof prepareUpdateCommandFailureTriage>> | undefined;
  try {
    await withUpdateInProgressEnv(invocationCwd, () =>
      withUpdateCommandTerminalResult(
        (registerRun) =>
          admitAndExecute(async (run) => {
            registerRun(run);
            handleFailure = await prepareUpdateCommandFailureTriage(
              { ...inputOpts, invocationCwd, run },
              recoveryState.triageTarget,
            );
          }),
        inputOpts,
      ),
    );
  } catch (error) {
    if (!handleFailure) {
      throw error;
    }
    await handleFailure(error);
  }
}
