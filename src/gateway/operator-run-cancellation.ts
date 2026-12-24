import { isAgentEventLifecycleGenerationCurrent } from "../infra/agent-events.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import { captureSessionControllerSourceSettlement } from "../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  getRpcSourceLifecycleGeneration,
  isRpcSourceQueued,
  isRpcSourceRegistered,
  requestRpcSourceCancellation,
  type RpcSourceRef,
} from "../sessions/session-controller.rpc-sources.js";
import { waitForChatAbortTerminalPersistence } from "./chat-abort-lifecycle-internal.js";
import { createChatAbortOps } from "./chat-abort-ops.js";
import { abortChatRunById } from "./chat-abort.js";
import { retainGatewayDeviceRevocation } from "./device-revocation.js";
import { assertRoleOnlySignInRemains } from "./operator-admission.js";
import type { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { captureGatewayOperatorContinuation } from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";
import { formatForLog } from "./ws-log.js";

type OperatorRunCancellationContext = Pick<
  GatewayRequestContext,
  keyof Parameters<typeof createChatAbortOps>[0] | "logGateway" | "trackExecution"
>;

export async function retainGatewayOperatorRun(
  params: Parameters<typeof prepareGatewayOperatorRunAuthority>[0] & {
    context: OperatorRunCancellationContext;
    runId: string;
    entry?: RpcSourceRef;
    systemTurn?: Parameters<typeof prepareSessionSystemTurnAuthority>[0];
    inputProvenance?: InputProvenance;
  },
) {
  if (!params.systemTurn && !params.inputProvenance?.sourceTool?.startsWith("subagent_")) {
    await assertRoleOnlySignInRemains(
      params.client?.internal?.operatorRunAuthority,
      params.context,
    );
  }
  const captured = params.systemTurn
    ? await prepareSessionSystemTurnAuthority(params.systemTurn)
    : await captureGatewayOperatorContinuation(params);
  const releaseSource =
    captured?.release ?? retainGatewayDeviceRevocation(params.hasCurrentClientAuthority);
  const authority = captured?.authority;
  const signal = authority?.signal;
  try {
    if (authority && params.entry && isRpcSourceRegistered(params.entry)) {
      if (!params.systemTurn) {
        params.entry.adapter.admittedOperatorAuthority = authority;
      }
      params.entry.adapter.initiatingPersonalOperator = authority;
    }
    const cancellation =
      signal && params.entry
        ? createGatewayOperatorRunCancellation({
            signal,
            runId: params.runId,
            entry: params.entry,
            context: params.context,
          })
        : undefined;
    return {
      authority,
      armCancellation: () => cancellation?.arm(),
      retireCancellation: () => {
        cancellation?.release();
      },
      release: () => {
        cancellation?.release();
        releaseSource?.();
      },
    };
  } catch (error) {
    releaseSource?.();
    throw error;
  }
}

function createGatewayOperatorRunCancellation(params: {
  signal: AbortSignal;
  runId: string;
  entry: RpcSourceRef;
  context: OperatorRunCancellationContext;
}) {
  const { signal, runId, entry, context } = params;
  const sessionKey = getRpcSourceIdentity(entry).sessionKey;
  const lifecycleGeneration = getRpcSourceLifecycleGeneration(entry);
  let released = false;
  let armed = false;
  let cancellationStarted = false;
  const ownsLifetime = () =>
    !released &&
    (!lifecycleGeneration || isAgentEventLifecycleGenerationCurrent(lifecycleGeneration));
  const ownsActiveRun = () =>
    ownsLifetime() &&
    isRpcSourceRegistered(entry) &&
    getRpcSourceIdentity(entry).sessionKey === sessionKey &&
    entry.adapter.projectSessionTerminalPersistence === undefined &&
    entry.adapter.projectSessionTerminalPersisted !== true;
  const cancelQueuedTurn = () => {
    if (!ownsLifetime() || !isRpcSourceRegistered(entry) || !isRpcSourceQueued(entry)) {
      return false;
    }
    entry.adapter.abortStopReason = "rpc";
    entry.adapter.abortDiagnosticReason = "authority-revoked";
    return requestRpcSourceCancellation(entry, signal.reason, () => {
      if (!ownsLifetime() || !isRpcSourceRegistered(entry)) {
        throw new Error("Operator cancellation source is no longer current");
      }
    });
  };
  const cancel = async () => {
    if (isRpcSourceRegistered(entry) && isRpcSourceQueued(entry)) {
      if (cancelQueuedTurn()) {
        await captureSessionControllerSourceSettlement(entry.input);
      }
      return;
    }
    if (!ownsActiveRun()) {
      return;
    }
    const { aborted } = abortChatRunById(createChatAbortOps(context), {
      runId,
      stopReason: "rpc",
      diagnosticReason: "authority-revoked",
      expectedEntry: entry,
      assertCurrent: () => {
        if (!ownsActiveRun()) {
          throw new Error("Operator cancellation source is no longer current");
        }
      },
    });
    if (!aborted) {
      return;
    }
    const settled = await Promise.allSettled([
      waitForChatAbortTerminalPersistence(entry),
      captureSessionControllerSourceSettlement(entry.input),
    ]);
    throwIfSettledRejected(settled, "Operator access cancellation did not fully settle");
  };
  const onAbort = () => {
    if (released || cancellationStarted) {
      return;
    }
    cancellationStarted = true;
    void context.trackExecution(cancel).catch((error: unknown) => {
      context.logGateway.warn(`Operator access cancellation failed: ${formatForLog(error)}`);
    });
  };
  return {
    arm: () => {
      if (released || armed) {
        return;
      }
      armed = true;
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    },
    release: () => {
      released = true;
      signal.removeEventListener("abort", onAbort);
    },
  };
}
