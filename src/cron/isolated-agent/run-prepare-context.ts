import { isPreparedModelRuntimePublicationSupersededError } from "../../agents/prepared-model-runtime.errors.js";
import { restoreCronOperatorSource } from "../../gateway/cron-operator-source.js";
import { waitForAbortSignal } from "../../infra/abort-signal.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getGatewayRestartDrainSignal } from "../../process/gateway-work-admission.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { captureSessionControllerSettlement } from "../../sessions/session-controller.lifecycle.js";
import { removeCronRunContinuationSessionIfIdle } from "../run-continuation-cleanup.js";
import { resolveCronRunPreparation, type PreparedCronRunContext } from "./run-prepare.js";
import { withCronSessionPreparation } from "./run-session-state.js";
import { logWarn } from "./run.runtime.js";
import type { RunCronAgentTurnResult } from "./run.types.js";

export async function prepareCronRunContext(
  params: Parameters<typeof resolveCronRunPreparation>[0] & {
    runPrepared?: (context: PreparedCronRunContext) => Promise<RunCronAgentTurnResult>;
  },
) {
  const resolved = await resolveCronRunPreparation(params).catch((error: unknown) => {
    if (
      !isPreparedModelRuntimePublicationSupersededError(error) ||
      (params.input.abortSignal ?? params.input.signal)?.aborted
    ) {
      throw error;
    }
    return resolveCronRunPreparation(params);
  });
  if (!resolved.ok) {
    return resolved;
  }
  await using resources = resolved.resources;
  await using runtimeResources = new AsyncDisposableStack();
  const prepareSession = () =>
    withCronSessionPreparation(resolved.admission, async (signal) => {
      let operator: Awaited<ReturnType<typeof restoreCronOperatorSource>>;
      using _ = { [Symbol.dispose]: () => operator?.release() };
      const prepared = await resolved.prepare(signal, async (wait) => {
        if (wait) {
          operator?.release();
          operator = undefined;
          await wait();
        }
        operator = await restoreCronOperatorSource({
          job: params.input.job,
          target: resolved.admission,
          signal,
          deliveryAttemptFence: params.input.deliveryAttemptFence,
        });
        return operator?.authority;
      });
      const runPrepared = params.runPrepared;
      if (!prepared.ok) {
        return prepared;
      }
      if (!runPrepared) {
        return { ...prepared, completed: undefined };
      }
      const preparedRuntimeLease = runtimeResources.use(prepared.context.preparedModelRuntimeLease);
      if (prepared.context.runContinuationSession) {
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
            logWarn(
              `[cron:${params.input.job.id}] Failed to remove unused run continuation: ${String(error)}`,
            );
          }
        });
      }
      await resources.disposeAsync();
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
