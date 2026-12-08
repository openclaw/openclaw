import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { isCompactionFailureError } from "../../agents/embedded-agent-helpers/context-overflow-observation.js";
import { findCliTimeoutError, isFailoverError } from "../../agents/failover-error.js";
import { CONTEXT_OVERFLOW_REPLY_CAUSE } from "../../agents/failover/assistant-request-failure-copy.js";
import { isClaudeCliAuthError } from "../../agents/failover/classification-rules.js";
import { isLikelyContextOverflowError } from "../../agents/failover/context-overflow.js";
import { isCliPartialOutputRejected } from "../../agents/failover/error.js";
import { findLocalWorkerTaskFailure } from "../../agents/failover/local-preparation-error.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import { isAgentHarnessPreflightError } from "../../agents/harness/errors.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { resolveReplyCompletion, resolveReplyExpectation } from "../../agents/reply-completion.js";
import { isChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { isSqliteTranscriptMutationConflict } from "../../config/sessions/session-mutation-conflict-error.js";
import { OperatorRefusalError, operatorRefusalText } from "../../gateway/operator-refusal.js";
import { logVerbose } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import { defaultRuntime } from "../../runtime.js";
import { hasReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import type { RunFailureCause } from "../../shared/run-failure-notice.js";
import { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { ReplyPayload } from "../types.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import type { AgentTurnInternalResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  isNonDirectConversationContext,
  resolveSharedProviderFailureText,
} from "./agent-runner-failure-audience.js";
import {
  buildAuthProfileFailoverFailureText,
  buildExternalRunFailureReply,
  isVerboseFailureDetailEnabled,
  markAgentRunFailureReplyPayload,
  resolveAgentRunFailureText,
  resolveReplyFailureSummary,
} from "./agent-runner-failure-reply.js";
import type { AgentFallbackCycleState } from "./agent-runner-fallback-cycle.types.js";
import type { AgentTurnTimingTracker } from "./agent-runner-turn-timing.js";
import {
  resolveReplyOperationAbortReason,
  resolveReplyOperationTerminationFields,
  resolveRestartLifecycleError,
} from "./reply-operation-abort.js";
import { resolveReplyOperationRunState } from "./reply-operation-run-state.js";

const MAX_LIVE_SWITCH_RETRIES = 2;

type ErrorAction =
  | { kind: "retry"; liveModelSwitchError?: LiveSessionModelSwitchError }
  | Extract<AgentTurnInternalResult, { kind: "final" | "aborted" }>;

export async function handleAgentExecutionError(params: {
  turn: AgentTurnParams;
  error: unknown;
  toolExecutionStarted: boolean;
  runtimeConfig: AgentTurnParams["followupRun"]["run"]["config"];
  runId: string;
  state: AgentFallbackCycleState;
  liveModelSwitchRetries: number;
  shouldSurfaceToControlUi: boolean;
  timing: AgentTurnTimingTracker;
  resolveVisibleReplyDelivery: () => Promise<boolean>;
  modelPatch: { fail: (error: unknown) => Promise<void> };
}): Promise<ErrorAction> {
  const turn = params.turn;
  const err = params.error;
  // A failed candidate leaves its backstop pending; settlement takes it before later work.
  // This keeps session-override failures from being mislabeled as model failures.
  const postCompactionModelFailure =
    params.state.postCompactionModelAttempted && params.state.pendingLifecycleTerminal
      ? true
      : undefined;
  const takePendingLifecycleTerminal = () => {
    const terminal =
      params.state.pendingLifecycleTerminal?.backstop ??
      createAgentLifecycleTerminalBackstop({
        runId: params.runId,
        sessionKey: turn.sessionKey,
        onTerminalEvent: turn.followupRun.run.internalEventExecution?.onTerminalEvent,
        startedAt: params.state.turnStartedAtMs,
        isContinuationWake: turn.isContinuationWake,
        getLifecycleGeneration: () => params.state.lifecycleGeneration,
        resolveTerminationFields: (error) =>
          resolveReplyOperationTerminationFields(
            error,
            turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal,
            turn.replyOperation,
          ),
      });
    params.state.pendingLifecycleTerminal = undefined;
    return terminal;
  };
  const settleFailure = async ({
    isGenericRunnerFailure = false,
    summaryAsTitle,
    errorObservation,
    ...payload
  }: ReplyPayload & {
    text: string;
    isGenericRunnerFailure?: boolean;
    summaryAsTitle?: true;
    errorObservation?: RunFailureCause;
  }): Promise<Extract<AgentTurnInternalResult, { kind: "final" }>> => {
    // History can persist this terminal before the rendered reply is delivered.
    takePendingLifecycleTerminal().emit(
      "error",
      err,
      isGenericRunnerFailure
        ? undefined
        : {
            errorNotice: payload.text,
            ...(summaryAsTitle ? { summaryAsTitle: true } : {}),
            ...(errorObservation ? { errorObservation } : {}),
            ...(summaryAsTitle && isFailoverError(err) && err.providerAuthoredUserMessage
              ? { providerAuthoredErrorNotice: true }
              : {}),
          },
    );
    turn.replyOperation?.fail("run_failed", err);
    await params.modelPatch.fail(err);
    const replyExpectation = resolveReplyExpectation({
      ...turn.followupRun.run,
      replyOperation: turn.replyOperation,
      scheduledAutomation: turn.followupRun.run.scheduledAutomation !== undefined,
    });
    payload.text = resolveAgentRunFailureText({
      text: payload.text,
      replyExpectation,
      isGenericRunnerFailure,
      visibleReplyDelivered:
        replyExpectation === "optional" && isGenericRunnerFailure
          ? await params.resolveVisibleReplyDelivery()
          : false,
    });
    return {
      kind: "final",
      payload: markAgentRunFailureReplyPayload(payload),
      postCompactionModelFailure,
    };
  };
  const resolveReplyOperationAbortAction = (abortError: unknown): ErrorAction | undefined => {
    const reason = resolveReplyOperationAbortReason(
      turn.replyOperation,
      abortError,
      turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal,
    );
    if (!reason) {
      return undefined;
    }
    if (reason === "restart") {
      turn.replyOperation?.abortForRestart();
    }
    if (isCliPartialOutputRejected(abortError)) {
      turn.replyOperation?.fail("run_failed", abortError);
    }
    // Preserve signal-owned timeout attribution; only normalized restart/supersession need metadata.
    const terminalMetadata = {
      ...(reason === "user" ? {} : { aborted: true, stopReason: reason }),
      ...(turn.replyOperation && !hasReplyOperationExecutionStarted(turn.replyOperation)
        ? { executionStarted: false, providerStarted: false }
        : {}),
    };
    takePendingLifecycleTerminal().emit(
      reason === "restart" ? "end" : "error",
      abortError,
      terminalMetadata,
    );
    return { kind: "aborted", reason };
  };
  const finalFailure = (text: string) => ({
    kind: "final" as const,
    payload: markAgentRunFailureReplyPayload({ text }),
  });
  if (
    turn.followupRun.run.internalEventExecution &&
    isSqliteTranscriptMutationConflict(err) &&
    turn.replyOperation?.sourceReplyDelivered === false
  ) {
    // A newer writer, such as room input, moved the transcript under this event turn (a
    // continuation wake or other background event), and its prepared reply cannot rebase over
    // it. Yield as preemption does: no failed run and no interrupted run to recover (#1475 D3a).
    // A turn that already answered its source keeps failure settlement.
    if (turn.replyOperation.supersede()) {
      logVerbose(
        `event turn yielded to a newer transcript writer: ${turn.sessionKey ?? turn.followupRun.run.sessionId}`,
      );
    }
  }
  const replyOperationAbortAction = resolveReplyOperationAbortAction(err);
  if (replyOperationAbortAction) {
    return replyOperationAbortAction;
  }
  if (err instanceof WorkerNodeLostError) {
    const runState = resolveReplyOperationRunState(turn.opts);
    if (
      err.canContinue &&
      turn.replyOperation &&
      runState?.continueStalledTurn?.(
        `${err.message} Continue the interrupted request from the transcript.`,
        turn.replyOperation,
      )
    ) {
      runState.replyCompletion = resolveReplyCompletion(
        resolveReplyExpectation({
          ...turn.followupRun.run,
          replyOperation: turn.replyOperation,
          scheduledAutomation: turn.followupRun.run.scheduledAutomation !== undefined,
        }),
        "pending",
      );
      takePendingLifecycleTerminal().emit("end", undefined, {
        yielded: true,
        terminalReply: { disposition: "empty" },
      });
      return { kind: "final", payload: { text: "" } };
    }
    delete runState?.replyCompletion;
    return settleFailure({ text: `${err.message} This turn will not be continued automatically.` });
  }
  if (err instanceof OperatorRefusalError) {
    return settleFailure({ text: err.message });
  }
  if (isChannelRunAuthorizationError(err)) {
    if (isChannelRunAuthorizationError(err, "unavailable")) {
      return settleFailure({
        text: "⚠️ OpenClaw could not verify current channel access. Please try your request again.",
      });
    }
    takePendingLifecycleTerminal().emit("error", err, {
      errorNotice: operatorRefusalText("channel-access-ended", "start this request"),
    });
    turn.replyOperation?.fail("run_failed", err);
    await params.modelPatch.fail(err);
    defaultRuntime.log("Channel request dropped: source authorization is no longer current.");
    return {
      kind: "final",
      payload: setReplyPayloadMetadata({ text: SILENT_REPLY_TOKEN }, { silentReply: true }),
    };
  }
  if (err instanceof LiveSessionModelSwitchError) {
    if (params.liveModelSwitchRetries <= MAX_LIVE_SWITCH_RETRIES) {
      params.state.pendingLifecycleTerminal = undefined;
      return { kind: "retry", liveModelSwitchError: err };
    }
    defaultRuntime.error(
      `Live model switch failed after ${MAX_LIVE_SWITCH_RETRIES} retries ` +
        `(${sanitizeForLog(err.provider)}/${sanitizeForLog(err.model)}). The requested model may be unavailable.`,
    );
    takePendingLifecycleTerminal().emit("error", err);
    const switchErrorText = params.shouldSurfaceToControlUi
      ? "⚠️ Couldn't switch models. Choose another model in the OpenClaw app, then try again."
      : isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel)
        ? "⚠️ Agent failed before reply: model switch could not be completed. " +
          "The requested model may be temporarily unavailable. Please try again shortly."
        : "⚠️ Model switch could not be completed. The requested model may be temporarily unavailable. Please try again shortly.";
    turn.replyOperation?.fail("run_failed", err);
    await params.modelPatch.fail(err);
    return finalFailure(switchErrorText);
  }
  const message = formatErrorMessage(err);
  params.timing.logIfSlow({
    runId: params.runId,
    sessionId: turn.followupRun.run.sessionId,
    sessionKey: turn.sessionKey,
    outcome: "error",
    error: message,
  });
  // The exhausted preflight is deliberate, even if its diagnostic cause looks
  // like HTTP/overload. Settle delivery and normal diagnostic policy without replay.
  if (isAgentHarnessPreflightError(err)) {
    return await settleFailure(
      buildExternalRunFailureReply(
        { message, error: err },
        {
          includeDetails: isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel),
          shouldSurfaceToControlUi: params.shouldSurfaceToControlUi,
        },
      ),
    );
  }
  const failoverFacts = resolveReplyFailoverFacts(err, message, params.runtimeConfig);
  const attempts = isFailoverError(err) ? err.attempts : undefined;
  const failureSummary = resolveReplyFailureSummary({
    error: err,
    message,
    facts: failoverFacts,
    attempts,
    config: params.runtimeConfig,
  });
  const failoverReason = failoverFacts.reason;
  const isBilling = failureSummary?.kind === "billing";
  const isContextOverflow =
    !isBilling && (failoverReason === "context_overflow" || isLikelyContextOverflowError(message));
  const isCompactionFailure = !isBilling && isCompactionFailureError(message);
  const oauthRefreshFailure =
    classifyOAuthRefreshFailureError(err) ?? classifyOAuthRefreshFailure(message);
  const hasAuthProfileFailoverFailure = buildAuthProfileFailoverFailureText(err) !== null;
  const providerRequestError =
    !isBilling &&
    !oauthRefreshFailure &&
    !hasAuthProfileFailoverFailure &&
    !params.shouldSurfaceToControlUi
      ? failoverFacts.providerRequestError
      : undefined;
  const restartLifecycleError = resolveRestartLifecycleError(err);
  if (restartLifecycleError instanceof GatewayDrainingError) {
    turn.replyOperation?.abortForRestart();
    takePendingLifecycleTerminal().emit("end", undefined, {
      aborted: true,
      stopReason: "restart",
    });
    return { kind: "aborted", reason: "restart" };
  }
  if (findLocalWorkerTaskFailure(err)) {
    // A provider-shaped wrapper does not change the work status of a local worker failure.
    return await settleFailure(buildExternalRunFailureReply({ message, error: err }));
  }
  if (isCompactionFailure) {
    takePendingLifecycleTerminal().emit("error", err);
    defaultRuntime.error(
      `Auto-compaction failed (${message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`,
    );
    turn.replyOperation?.fail("run_failed", err);
    return finalFailure(buildContextOverflowRecoveryText());
  }
  const replayPrevented = findCliTimeoutError(err)?.cliTimeout.observedActivity === true;
  const sharedText = resolveSharedProviderFailureText({
    error: err,
    facts: failoverFacts,
    sessionCtx: turn.sessionCtx,
    attempts,
    audience: turn.followupRun.providerFailureAudience,
    toolExecutionStarted: params.toolExecutionStarted,
    config: params.runtimeConfig,
  });
  if (sharedText) {
    // Keep the cause in the Gateway log; the channel gets only the shared notice.
    defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
    return await settleFailure({ text: sharedText });
  }
  if (providerRequestError) {
    return await settleFailure(
      buildExternalRunFailureReply({ message, error: err }, { failoverFacts, failureSummary }),
    );
  }
  defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
  if (isContextOverflow) {
    return await settleFailure({
      text: `⚠️ ${CONTEXT_OVERFLOW_REPLY_CAUSE}`,
    });
  }
  if (
    params.shouldSurfaceToControlUi &&
    isFailoverError(err) &&
    err.reason === "auth" &&
    !err.attempts?.length &&
    isClaudeCliAuthError(err.rawError ?? message, err.provider)
  ) {
    return await settleFailure({
      text: "Claude needs you to sign in again before it can reply.",
      summaryAsTitle: true,
      errorObservation: { provider: "anthropic", failoverReason: "auth" },
    });
  }
  return await settleFailure(
    buildExternalRunFailureReply(
      { message, error: err },
      {
        includeAuthProfileId: !isNonDirectConversationContext(turn.sessionCtx),
        includeDetails: isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel),
        replayPrevented,
        failoverFacts,
        failureSummary,
        shouldSurfaceToControlUi: params.shouldSurfaceToControlUi,
      },
    ),
  );
}
