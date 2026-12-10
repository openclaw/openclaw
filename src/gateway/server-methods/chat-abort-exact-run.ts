import { captureSessionMcpRuntimeRetirement } from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import type { ChatAbortDiagnosticReason } from "../../agents/run-termination.js";
import { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { throwIfSettledRejected } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceStartedAt,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { hasReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopHookContext,
} from "../../sessions/session-controller.stop.js";
import { notifySessionRunStopped } from "../../sessions/session-run-stopped.js";
import { abortChatRunById, createChatAbortSignalReason, type ChatAbortOps } from "../chat-abort.js";

type ExactClientRunStopResult = {
  aborted: boolean;
  descendants?: Awaited<ReturnType<typeof abortControlledSubagents>>;
  failure?: { error: unknown };
};

/**
 * Stops one exact Gateway RPC run through Stop source `client-run`: its source
 * input, its chat presentation, and that turn's controlled subagents.
 */
export async function stopExactClientRun(params: {
  ops: ChatAbortOps;
  cfg: OpenClawConfig;
  runId: string;
  active: RpcSourceRef;
  diagnosticReason: ChatAbortDiagnosticReason;
  /** Stop label on the aborted run; an exact chat.abort is "rpc". */
  stopReason?: string;
  lifecycleRevision?: string;
  assertCurrent?: () => void;
  hookContext: Omit<SessionStopHookContext, "sessionKey" | "sessionId">;
  /** Runs once the parent cancellation result is known. */
  afterParent?: () => void;
  /** Runs after the chat abort is prepared, before it commits. */
  onAbortPrepared?: () => (() => void) | void;
  /**
   * Explicit authorized chat Stop: announce the stopped run right before its cancellation
   * commits. Absent for non-chat callers such as realtime talk, which keep their own Stop
   * contract.
   */
  stoppedSession?: { agentId?: string; sessionKey: string };
  /** Unlike the run-stopped hook, the descendant notice only describes a chat Stop. */
  notifyStoppedSubagents?: boolean;
  /** Records only this captured run's committed cancellation. */
  onAborted?: () => void;
}): Promise<ExactClientRunStopResult> {
  const { ops, runId, active } = params;
  const accessLoss =
    params.stopReason === "access-removed" || params.stopReason === "access-reduced";
  // Capture the exact input before any await can select a successor.
  const capture = captureSessionControllerStop({ inputs: [active.input] });
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  const mcpRetirements =
    params.stoppedSession && capture.activeInputs.includes(active.input)
      ? [...(active.input.claim?.operation?.captureOwnedSessionIds() ?? [sessionId])].flatMap(
          (ownedSessionId) =>
            captureSessionMcpRuntimeRetirement({ sessionId: ownedSessionId }) ?? [],
        )
      : [];
  const result: ExactClientRunStopResult = { aborted: false };
  const markAborted = () => {
    if (!result.aborted) {
      result.aborted = true;
      params.onAborted?.();
    }
  };
  const assertCurrent = () => {
    params.assertCurrent?.();
    const replacement = getRpcSourceForGateway(runId, getGatewayContextResolver(active.input));
    if (replacement && replacement !== active) {
      throw new Error("Run changed before cancellation; retry Stop.");
    }
  };
  try {
    await stopSession({
      source: accessLoss ? "access-loss" : "client-run",
      capture,
      assertCurrent,
      reason: createChatAbortSignalReason(params.stopReason ?? "rpc", params.diagnosticReason),
      hookContext: { ...params.hookContext, sessionKey, sessionId },
      afterParent: params.afterParent,
      continueChildStop: () => result.aborted,
      onCancelled: (target) => {
        if (target === active.input) {
          markAborted();
        }
      },
      cancelInput: (_input, cancel) =>
        abortChatRunById(ops, {
          runId,
          expectedEntry: active,
          cancel,
          assertCurrent,
          stopReason: params.stopReason ?? "rpc",
          diagnosticReason: params.diagnosticReason,
          // An exact chat.abort is a deliberate cancellation of the pending input,
          // independently of the caller's userInitiated presentation flag.
          pendingInputEndCause:
            params.stoppedSession &&
            active.adapter.kind === "chat-send" &&
            active.input.phase === "injecting"
              ? "user-stop"
              : undefined,
          onAbortPrepared: () => {
            // Announce before the run commits cancellation, so consumers act before its own
            // completion arrives. The notification never fails Stop.
            if (params.stoppedSession) {
              notifySessionRunStopped({
                source: "client-run",
                sessions: [params.stoppedSession],
                runIds: [runId],
              });
            }
            return params.onAbortPrepared?.();
          },
          onAbortCommitted: markAborted,
        }).aborted,
      stopChildren: async (applyParentStop) => {
        const operation = active.input.claim?.operation;
        const stopPreparing =
          accessLoss &&
          getRpcSourceStartedAt(active) === undefined &&
          (!operation || !hasReplyOperationExecutionStarted(operation));
        let parentStop: Promise<boolean> | undefined;
        const stopParent = () => (parentStop ??= applyParentStop());
        const descendants = abortControlledSubagents({
          cfg: params.cfg,
          sessionKey,
          agentId,
          requesterTurnRunId: runId,
          sessionId,
          lifecycleRevision: params.lifecycleRevision,
          assertCurrent,
          beforeKill: stopParent,
          parentStopAccepted: () => result.aborted,
          stopSource: params.notifyStoppedSubagents ? "client-run" : undefined,
        });
        // Descendant selection has captured its owners. A preparing parent cannot wait
        // for async reservations; both paths join the same parent cancellation.
        const settled = await Promise.allSettled([descendants, stopPreparing && stopParent()]);
        if (settled[0].status === "fulfilled") {
          result.descendants = settled[0].value;
        }
        throwIfSettledRejected(settled, "Exact run cancellation failed");
        return {
          stopped: result.descendants?.killed ?? 0,
          failed: result.descendants?.status === "error" ? result.descendants.failed : 0,
        };
      },
    }).completed;
  } catch (error) {
    if (result.aborted && result.descendants?.status === "error") {
      result.descendants = {
        ...result.descendants,
        failed: result.descendants.failed + 1,
        error: `${result.descendants.error}; ${formatErrorMessage(error)}`,
      };
    } else {
      result.failure = { error };
    }
  }
  if (result.aborted) {
    const retired = await Promise.allSettled(
      mcpRetirements.map((retirement) => retirement.retire(() => {})),
    );
    const errors = retired.flatMap((entry) => (entry.status === "rejected" ? [entry.reason] : []));
    if (errors.length) {
      result.failure = {
        error: new AggregateError(
          [...(result.failure ? [result.failure.error] : []), ...errors],
          "Stopped MCP runtime cleanup failed",
        ),
      };
    }
  }
  return result;
}
