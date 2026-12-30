import {
  captureSessionMcpRuntimeRetirement,
  startSessionMcpRuntimeRetirement,
} from "../../agents/agent-bundle-mcp-manager-cleanup.js";
import type { ChatAbortDiagnosticReason } from "../../agents/run-termination.js";
import { abortControlledSubagents } from "../../agents/subagents/cancel-descendants.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { throwIfSettledRejected } from "../../infra/error-graph-internal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { holdSessionControllerSourceWithdrawal } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  getRpcSourceStartedAt,
  isRpcSourceWaitingForTurn,
  isRpcSourceRegistered,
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

export async function stopExactClientRun(params: {
  ops: ChatAbortOps;
  cfg: OpenClawConfig;
  runId: string;
  active: RpcSourceRef;
  diagnosticReason: ChatAbortDiagnosticReason;
  stopReason?: string;
  lifecycleRevision?: string;
  assertCurrent?: () => void;
  hookContext: Omit<SessionStopHookContext, "sessionKey" | "sessionId">;
  afterParent?: () => void;
  onAbortPrepared?: () => (() => void) | void;
  stoppedSession?: { agentId?: string; sessionKey: string };
  notifyStoppedSubagents?: boolean;
  onAborted?: () => void;
}): Promise<ExactClientRunStopResult> {
  const { ops, runId, active } = params;
  const accessLoss =
    params.stopReason === "access-removed" || params.stopReason === "access-reduced";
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
  const assertCurrent = (requireQueued = false) => {
    params.assertCurrent?.();
    const replacement = getRpcSourceForGateway(runId, getGatewayContextResolver(active.input));
    if (
      (replacement && replacement !== active) ||
      (requireQueued && (!isRpcSourceRegistered(active) || !isRpcSourceWaitingForTurn(active)))
    ) {
      throw new Error("Run changed before cancellation; retry Stop.");
    }
  };
  let hold: ReturnType<typeof holdSessionControllerSourceWithdrawal> | undefined;
  try {
    if (
      params.stoppedSession &&
      !accessLoss &&
      active.adapter.stopQueuedInput &&
      isRpcSourceWaitingForTurn(active)
    ) {
      hold = holdSessionControllerSourceWithdrawal(active.input);
      if (!(await active.adapter.stopQueuedInput(() => assertCurrent(true)))) {
        return result;
      }
      assertCurrent();
      markAborted();
    }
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
      cancelInput: (_input, cancel) => {
        hold?.release();
        return abortChatRunById(ops, {
          runId,
          expectedEntry: active,
          cancel,
          assertCurrent,
          stopReason: params.stopReason ?? "rpc",
          diagnosticReason: params.diagnosticReason,
          pendingInputEndCause:
            params.stoppedSession &&
            active.adapter.kind === "chat-send" &&
            active.input.phase === "injecting"
              ? "user-stop"
              : undefined,
          onAbortPrepared: () => {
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
        }).aborted;
      },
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
          stopSource: accessLoss
            ? undefined
            : params.notifyStoppedSubagents
              ? "client-run"
              : "talk",
        });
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
  } finally {
    hold?.release();
  }
  if (result.aborted && !accessLoss) {
    mcpRetirements.forEach(startSessionMcpRuntimeRetirement);
  } else if (result.aborted) {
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
