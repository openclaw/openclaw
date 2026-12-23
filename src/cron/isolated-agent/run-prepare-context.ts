import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { captureSessionControllerSettlement } from "../../sessions/session-controller.lifecycle.js";
import { removeCronRunContinuationSessionIfIdle } from "../run-continuation-cleanup.js";
import {
  resolveCronRunPreparation,
  type CronRunPreparationParams,
  type CronRunPreparation,
  type PreparedCronRunContext,
} from "./run-prepare.js";
import { withCronSessionPreparation } from "./run-session-state.js";
import { logWarn } from "./run.runtime.js";
import type { RunCronAgentTurnResult } from "./run.types.js";

export type { PreparedCronRunContext };

export async function prepareCronRunContext(
  params: CronRunPreparationParams & {
    runPrepared?: (context: PreparedCronRunContext) => Promise<RunCronAgentTurnResult>;
  },
) {
  const resolved = await resolveCronRunPreparation(params);
  if (!resolved.ok) {
    return resolved;
  }
  return runPreparedCronContext(resolved, params.input.job.id, params.runPrepared);
}

async function runPreparedCronContext(
  resolved: CronRunPreparation,
  jobId: string,
  runPrepared?: (context: PreparedCronRunContext) => Promise<RunCronAgentTurnResult>,
) {
  await using resources = resolved.resources;
  await using runtimeResources = new AsyncDisposableStack();
  const prepareSession = () =>
    withCronSessionPreparation(resolved.admission, async (signal) => {
      const prepared = await resolved.prepare(signal);
      if (!prepared.ok) {
        return prepared;
      }
      if (!runPrepared) {
        return { ...prepared, completed: undefined };
      }
      const preparedRuntimeLease = runtimeResources.use(prepared.context.preparedModelRuntimeLease);
      if (prepared.context.runContinuationSession) {
        // Native deletion drains the turn owner; release admission before cleanup and its runtime.
        runtimeResources.defer(async () => {
          try {
            prepared.context.sessionPreparationEffect.release();
            const settlement = captureSessionControllerSettlement({
              target: prepared.context.sessionPreparationEffect.target,
            });
            if (settlement) {
              const drain = getGatewayRestartDrainSignal();
              await waitForAbortSignal(drain, settlement);
              if (drain.aborted) {
                return;
              }
            }
            await withPluginRuntimeGenerationScope(preparedRuntimeLease.snapshot, () =>
              removeCronRunContinuationSessionIfIdle(prepared.context.runSessionKey),
            );
          } catch (error) {
            logWarn(`[cron:${jobId}] Failed to remove unused run continuation: ${String(error)}`);
          }
        });
      }
      // Close preparation's borrowed dispatch scope before executing the selected runtime.
      await resources.disposeAsync();
      // Materialize the prepared incarnation for inference and its own finalization effects.
      return await withSessionTurn(
        {
          sessionKey: prepared.context.runSessionKey,
          sessionId: prepared.context.runSessionId,
          agentId: resolved.admission.agentId,
          storePath: prepared.context.cronSession.storePath,
          abortSignal: signal,
        },
        async () => ({ ...prepared, completed: await runPrepared(prepared.context) }),
      );
    });
  return resolved.runtimeLease
    ? await resolved.runtimeLease.run(prepareSession)
    : await prepareSession();
}
