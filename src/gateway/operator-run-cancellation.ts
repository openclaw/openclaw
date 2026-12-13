import { isAgentEventLifecycleGenerationCurrent } from "../infra/agent-events.js";
import { throwIfSettledRejected } from "../infra/error-graph-internal.js";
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
import type { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { captureGatewayOperatorContinuation } from "./operator-run-recovery.js";
import { resolveAuthenticatedPersonalGatewayProfileId } from "./server-methods/gateway-personal-caller.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import { prepareSessionSystemTurnAuthority } from "./session-sharing-authorization-async.js";
import { formatForLog } from "./ws-log.js";

type OperatorRunCancellationContext = Pick<
  GatewayRequestContext,
  keyof Parameters<typeof createChatAbortOps>[0] | "logGateway" | "trackExecution"
>;

/** Retain authority before its execution or queue owner can arm cancellation. */
export async function retainGatewayOperatorRun(
  params: Parameters<typeof prepareGatewayOperatorRunAuthority>[0] & {
    context: OperatorRunCancellationContext;
    runId: string;
    entry?: RpcSourceRef;
    /** Present only for a trusted host-originated input with no explicit human requester. */
    systemTurn?: Parameters<typeof prepareSessionSystemTurnAuthority>[0];
  },
) {
  const captured = params.systemTurn
    ? await prepareSessionSystemTurnAuthority(params.systemTurn)
    : // The requester's turn ending or chat edit does not revoke accepted work.
      await captureGatewayOperatorContinuation(params);
  const releaseSource =
    captured?.release ?? retainGatewayDeviceRevocation(params.hasCurrentClientAuthority);
  const authority = captured?.authority;
  const signal = authority?.signal;
  try {
    if (!params.systemTurn && authority && params.entry && isRpcSourceRegistered(params.entry)) {
      // Direct agent inputs can reach model preparation before binding tool participants.
      // Their existing source owner retains the actual caller, never a session-owner fallback.
      params.entry.adapter.admittedOperatorAuthority = authority;
    }
    if (
      !params.systemTurn &&
      authority &&
      params.entry &&
      isRpcSourceRegistered(params.entry) &&
      resolveAuthenticatedPersonalGatewayProfileId(params.client) === authority.profileId
    ) {
      // Retain human initiation across live queue handoffs. System-turn authority
      // can come from the current session owner and must not mint this fact.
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

/** Queue retirement detaches cancellation while the original authority can still settle work. */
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
  // chat-send admission hides progress-card refreshes while execution is live.
  // Pending lifecycle errors can still retry; persistence and the execution
  // owner's abortability, not sidebar projection, distinguish terminal work.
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
    // Queue custody supersedes the source admission even before its active entry
    // is removed. A collected source cannot fall back to aborting another owner.
    if (isRpcSourceRegistered(entry) && isRpcSourceQueued(entry)) {
      if (cancelQueuedTurn()) {
        await captureSessionControllerSourceSettlement(entry.input);
      }
      return;
    }
    if (!ownsActiveRun()) {
      return;
    }
    // A provider can settle and release its run during source abortion. Stop this exact
    // owner before yielding; its producer saves the partial, and children keep their source.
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
    // Listener release cannot revoke already accepted terminal persistence.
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
