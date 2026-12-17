import { scopePreparedModelRuntimeLease } from "../../agents/prepared-model-runtime-generation-scope.js";
import { readSessionWorkStartChangedReason } from "../../config/sessions/work-start-error.js";
import { OperatorRefusalError } from "../../gateway/operator-refusal.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getGroupThreadTurn } from "../group-thread-context.js";
import { markCommandReplyForDelivery } from "../reply-payload.js";
import { isDispatchReplyOperationAbortedError } from "./dispatch-from-config.abort.js";
import { createInboundMessageAuditTerminal } from "./dispatch-from-config.audit.js";
import { chooseDispatchRoute } from "./dispatch-from-config.choose-route.js";
import { executeDispatch } from "./dispatch-from-config.execute.js";
import { finalizeDispatchAndAudit } from "./dispatch-from-config.finalize.js";
import { gatherDispatchRequest } from "./dispatch-from-config.gather.js";
import { prepareDispatchOperationContext } from "./dispatch-from-config.prepare-context.js";
import { prepareDispatchDelivery } from "./dispatch-from-config.prepare-delivery.js";
import { prepareDispatchExecution } from "./dispatch-from-config.prepare-execution.js";
import { prepareDispatchOperation } from "./dispatch-from-config.prepare-operation.js";
import type {
  DispatchFromConfigParams,
  DispatchFromConfigResult,
} from "./dispatch-from-config.types.js";
import { DispatchSessionRefreshRequiredError } from "./dispatch-session-refresh-error.js";
import { prepareInternalGetReplyOptions } from "./get-reply.types.js";
import { prepareReplySourceInput, retireUnadoptedReplySource } from "./reply-source-binding.js";

export type { DispatchFromConfigResult } from "./dispatch-from-config.types.js";

type DispatchRuntimeResources = {
  stack: AsyncDisposableStack;
  lease?: ReturnType<typeof scopePreparedModelRuntimeLease>;
};

function retainDispatchRuntimeLease(
  this: DispatchRuntimeResources,
  lease: Parameters<typeof scopePreparedModelRuntimeLease>[0],
): void {
  this.lease = this.stack.use(scopePreparedModelRuntimeLease(lease));
}

function releaseDispatchRuntimeLeaseReference(this: DispatchRuntimeResources): void {
  this.lease = undefined;
}

const dispatchLog = createSubsystemLogger("auto-reply/dispatch");

export async function dispatchReplyFromConfig(
  params: DispatchFromConfigParams,
): Promise<DispatchFromConfigResult> {
  return await dispatchReplyFromConfigWithQueuePolicy(params, false);
}

export async function dispatchLowLevelChannelReplyFromConfig(
  params: DispatchFromConfigParams,
): Promise<DispatchFromConfigResult> {
  return await dispatchReplyFromConfigWithQueuePolicy(params, !getGroupThreadTurn());
}

async function dispatchReplyFromConfigWithQueuePolicy(
  inputParams: DispatchFromConfigParams,
  allowActiveQueueResolution: boolean,
): Promise<DispatchFromConfigResult> {
  const source = await prepareReplySourceInput(
    inputParams.ctx,
    inputParams.cfg,
    prepareInternalGetReplyOptions(inputParams.replyOptions, inputParams.ctx),
  );
  const params = { ...inputParams, replyOptions: source.options };
  const messageAuditTerminal = createInboundMessageAuditTerminal(params);
  let refreshedSessionSnapshot = false;
  try {
    while (true) {
      try {
        const result = await dispatchReplyFromConfigInner(
          params,
          messageAuditTerminal,
          allowActiveQueueResolution,
        );
        messageAuditTerminal?.finishSuccess(result);
        return result;
      } catch (error) {
        if (
          error instanceof DispatchSessionRefreshRequiredError &&
          !refreshedSessionSnapshot &&
          source.input?.retirementRequested !== true &&
          source.input?.claim?.releaseRequested !== true &&
          params.replyOptions?.abortSignal?.aborted !== true
        ) {
          refreshedSessionSnapshot = true;
          continue;
        }
        if (error instanceof DispatchSessionRefreshRequiredError) {
          dispatchLog.warn(
            `session refresh exhausted: ${error.message}${error.reason ? ` reason=${error.reason}` : ""}`,
          );
        }
        messageAuditTerminal?.finishError();
        throw error;
      }
    }
  } finally {
    if (source.created) {
      retireUnadoptedReplySource(source.input);
    }
  }
}

async function dispatchReplyFromConfigInner(
  params: DispatchFromConfigParams,
  messageAuditTerminal: ReturnType<typeof createInboundMessageAuditTerminal>,
  allowActiveQueueResolution: boolean,
): Promise<DispatchFromConfigResult> {
  await using runtimeResources = new AsyncDisposableStack();
  const runtime: DispatchRuntimeResources = { stack: runtimeResources };
  runtimeResources.defer(releaseDispatchRuntimeLeaseReference.bind(runtime));
  const gathered = await gatherDispatchRequest(
    params,
    messageAuditTerminal,
    allowActiveQueueResolution,
    retainDispatchRuntimeLease.bind(runtime),
    runtimeResources.defer.bind(runtimeResources),
  );
  if (gathered.status === "complete") {
    return gathered.result;
  }
  runtimeResources.defer(() => {
    gathered.state.replyOperationRunState.continueStalledTurn = undefined;
  });

  const execute = async () => {
    const delivery = await prepareDispatchDelivery(gathered.state);

    const context = await prepareDispatchOperationContext(delivery);
    if (context.status === "complete") {
      return context.result;
    }

    const errorState = context.state;
    try {
      const operation = await prepareDispatchOperation(context.state);
      if (operation.status === "complete") {
        return operation.result;
      }

      const route = await chooseDispatchRoute(operation.state);
      if (route.status === "complete") {
        return route.result;
      }

      const execution = await prepareDispatchExecution(route.state);

      const executed = await executeDispatch(execution);
      if (executed.status === "complete") {
        return executed.result;
      }

      return await finalizeDispatchAndAudit(executed.state);
    } catch (err) {
      const {
        failDispatchReplyOperation,
        finishReplyOperationAbortedDispatch,
        inboundDedupeClaim,
        markIdle,
        recordAgentDispatchCompleted,
        recordProcessed,
      } = errorState;
      if (isDispatchReplyOperationAbortedError(err)) {
        return finishReplyOperationAbortedDispatch();
      }
      if (err instanceof OperatorRefusalError) {
        const payload = { text: err.message, isError: true };
        markCommandReplyForDelivery(payload);
        let queuedFinal = false;
        let routedFinalCount = 0;
        if (!errorState.sendPolicyDenied) {
          const routed = await errorState.routeReplyToOriginating(payload, { mirror: false });
          if (routed) {
            queuedFinal = routed.ok;
            routedFinalCount = errorState.isRoutedReplyDelivered(routed) ? 1 : 0;
          } else {
            errorState.markInboundDedupeReplayUnsafe();
            queuedFinal = errorState.turnLedger.sendQueued("final", payload).queued;
          }
        }
        errorState.commitInboundDedupeIfClaimed();
        recordAgentDispatchCompleted("completed", { reason: "operator_refused" });
        recordProcessed("skipped", { reason: "operator_refused" });
        markIdle("message_completed");
        failDispatchReplyOperation(err);
        const counts = errorState.dispatcher.getQueuedCounts();
        counts.final += routedFinalCount;
        return errorState.attachSourceReplyDeliveryMode({
          queuedFinal,
          counts,
          ...(errorState.sendPolicyDenied ? { deliberateSilentTerminalReply: true as const } : {}),
        });
      }
      if (inboundDedupeClaim.status === "claimed") {
        if (errorState.turnAdoptionState?.adopted || errorState.inboundDedupeReplayUnsafe) {
          inboundDedupeClaim.commit();
        } else {
          inboundDedupeClaim.release();
        }
      }
      if (err instanceof DispatchSessionRefreshRequiredError) {
        markIdle("session_refresh");
      } else {
        const reason = readSessionWorkStartChangedReason(err);
        recordAgentDispatchCompleted("error", {
          error: String(err),
          ...(reason ? { reason } : {}),
        });
        recordProcessed("error", { error: String(err), ...(reason ? { reason } : {}) });
        markIdle("message_error");
      }
      failDispatchReplyOperation(err);
      throw err;
    }
  };
  const runWithRegistry = () =>
    withPluginRuntimeRegistryScope(gathered.state.pluginRegistry, execute);
  return runtime.lease ? await runtime.lease.run(runWithRegistry) : await runWithRegistry();
}
