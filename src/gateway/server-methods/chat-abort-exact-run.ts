import type { captureExecRequestCancellation } from "../../agents/bash-process-control.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { getSessionControllerSourceIdentity } from "../../sessions/session-controller.identity.js";
import {
  getRpcSourceForGateway,
  getRpcSourceIdentity,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  captureSessionControllerStop,
  stopSession,
  type SessionStopHookContext,
} from "../../sessions/session-controller.stop.js";
import { notifySessionRunStopped } from "../../sessions/session-run-stopped.js";
import { abortChatRunById, createChatAbortSignalReason, type ChatAbortOps } from "../chat-abort.js";
import { canRequesterAbortChatRun, type ChatAbortRequester } from "./chat-abort-authorization.js";
import { abortControlledSubagents, descendantAbortError } from "./chat-abort-descendants.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

export function captureExactStopResponse(params: {
  runId: string;
  respond: GatewayRequestHandlerOptions["respond"];
  abortSession: { ok: true } | { ok: false; error: unknown };
  workerRunIds: ReadonlySet<string>;
  readWorkerSettlement: () => Promise<string[]> | undefined;
}) {
  const { runId, respond, abortSession, workerRunIds } = params;
  const respondWithWorkerRuns = async (localRunIds: string[], warning?: string) => {
    await params.readWorkerSettlement();
    if (!abortSession.ok) {
      throw abortSession.error;
    }
    const runIds = [...new Set([...localRunIds, ...workerRunIds])];
    respond(true, {
      ok: true,
      aborted: runIds.length > 0,
      runIds,
      ...(warning ? { warning } : {}),
    });
  };
  const respondRunStop = async (
    descendants: Awaited<ReturnType<typeof abortControlledSubagents>>,
    aborted?: boolean,
  ) => {
    const error = descendantAbortError(descendants, "Parent run");
    if (error) {
      respond(false, undefined, error);
    } else {
      await respondWithWorkerRuns(aborted ? [runId] : []);
    }
  };
  return { respondWithWorkerRuns, respondRunStop };
}

export async function stopExactRunCommands(
  params: Parameters<typeof abortControlledSubagents>[0] & {
    execCancellation: ReturnType<typeof captureExecRequestCancellation>;
    requester: ChatAbortRequester;
    authorize: (target: Parameters<typeof canRequesterAbortChatRun>[0]) => boolean;
    deny: () => void;
  },
) {
  for (const { identity } of params.execCancellation.owners) {
    const target = {
      ...identity,
      requester: { connectionId: identity.ownerConnId, deviceId: identity.ownerDeviceId },
    };
    if (
      !identity.sessionKey ||
      !identity.sessionId ||
      !canRequesterAbortChatRun(target, params.requester, { requireOwnerMatch: true })
    ) {
      params.deny();
      return undefined;
    }
    if (!params.authorize(target)) {
      return undefined;
    }
  }
  return { descendants: await abortControlledSubagents(params) };
}

type ExactClientRunStopResult = {
  aborted: boolean;
  descendants?: Awaited<ReturnType<typeof abortControlledSubagents>>;
  failure?: { error: unknown };
};

/** Retain the physical source across asynchronous Stop metadata preparation. */
export function captureSourceAssertion(input: RpcSourceRef["input"], assertCurrent?: () => void) {
  const selected = getSessionControllerSourceIdentity(input);
  return () => {
    assertCurrent?.();
    const current = getSessionControllerSourceIdentity(input);
    if (
      current.sessionKey !== selected.sessionKey ||
      current.sessionId !== selected.sessionId ||
      current.agentId !== selected.agentId
    ) {
      throw new Error("Run changed before cancellation; retry Stop.");
    }
  };
}

/**
 * Stops one exact Gateway RPC run through Stop source `client-run`: its source
 * input, its chat presentation, and that turn's controlled subagents.
 */
export async function stopExactClientRun(params: {
  ops: ChatAbortOps;
  cfg: OpenClawConfig;
  runId: string;
  active: RpcSourceRef;
  userInitiated?: boolean;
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
  /** Records only this captured run's committed cancellation. */
  onAborted?: () => void;
}): Promise<ExactClientRunStopResult> {
  const { ops, runId, active } = params;
  // Capture the exact input before any await can select a successor.
  const capture = captureSessionControllerStop({ inputs: [active.input] });
  const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(active);
  const result: ExactClientRunStopResult = { aborted: false };
  const assertSource = captureSourceAssertion(active.input, params.assertCurrent);
  const markAborted = () => {
    if (!result.aborted) {
      result.aborted = true;
      params.onAborted?.();
    }
  };
  const assertCurrent = () => {
    assertSource();
    const replacement = getRpcSourceForGateway(runId, getGatewayContextResolver(active.input));
    if (replacement && replacement !== active) {
      throw new Error("Run changed before cancellation; retry Stop.");
    }
  };
  try {
    await stopSession({
      source: "client-run",
      capture,
      assertCurrent,
      reason: createChatAbortSignalReason("rpc", params.userInitiated),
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
          sessionKey,
          expectedEntry: active,
          cancel,
          assertCurrent,
          stopReason: "rpc",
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
        result.descendants = await abortControlledSubagents({
          cfg: params.cfg,
          sessionKey,
          agentId,
          requesterTurnRunId: runId,
          sessionId,
          lifecycleRevision: params.lifecycleRevision,
          assertCurrent,
          beforeKill: applyParentStop,
          parentStopAccepted: () => result.aborted,
        });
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
  return result;
}
