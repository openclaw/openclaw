import { projectChatErrorDetail } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { sleepWithAbort } from "../../../packages/retry/src/index.js";
import { sanitizeForLog } from "../../../packages/terminal-core/src/ansi.js";
import {
  classifyOAuthRefreshFailure,
  classifyOAuthRefreshFailureError,
} from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { isCliSlotOnlyFailure } from "../../agents/cli-runner/cli-live-session-policy.js";
import { isCompactionFailureError } from "../../agents/embedded-agent-helpers/context-overflow-observation.js";
import { renderUserFacingText } from "../../agents/embedded-agent-helpers/user-facing-text.js";
import type { EmbeddedAgentExecutionPhase } from "../../agents/embedded-agent-runner/execution-phase.js";
import { findCliTimeoutError, isFailoverError } from "../../agents/failover-error.js";
import {
  appendFailoverErrorDetail,
  renderContextOverflowReplyCopy,
  renderSpecificProviderAccessFailureCopy,
  SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE,
} from "../../agents/failover/assistant-request-failure-copy.js";
import { isClaudeCliAuthError } from "../../agents/failover/classification-rules.js";
import { isLikelyContextOverflowError } from "../../agents/failover/context-overflow.js";
import {
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
  isCliPartialOutputRejected,
} from "../../agents/failover/error.js";
import { findLocalWorkerTaskFailure } from "../../agents/failover/local-preparation-error.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import { renderFailoverCodeUserCopy } from "../../agents/failover/user-copy.js";
import {
  AgentHarnessToolPolicyError,
  isAgentHarnessPreflightError,
  isAgentHarnessThreadBusyRefusal,
} from "../../agents/harness/errors.js";
import { LiveSessionModelSwitchError } from "../../agents/live-model-switch-error.js";
import { TranscriptContinuationUnsupportedError } from "../../agents/model-fallback-transcript-continuation.js";
import {
  createMissingReplyNotice,
  resolveReplyCompletion,
  resolveReplyExpectation,
} from "../../agents/reply-completion.js";
import { isChannelRunAuthorizationError } from "../../channels/message-access/run-authorization-error.js";
import { SessionReplayAdmissionConflictError } from "../../config/sessions/work-start-error.js";
import { OperatorRefusalError, operatorRefusalText } from "../../gateway/operator-refusal.js";
import { measureDiagnosticsTimelineSpan } from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { GatewayDrainingError } from "../../process/command-queue.js";
import { defaultRuntime } from "../../runtime.js";
import { hasReplyOperationExecutionStarted } from "../../sessions/session-controller.state.js";
import { resolveProviderFailure } from "../../shared/provider-failure-notice.js";
import { WorkerNodeLostError } from "../../worker/worker-node-loss.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { SILENT_REPLY_TOKEN } from "../tokens.js";
import type { ReplyPayload } from "../types.js";
import { createAgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import { suppressPendingExecFailureNotice } from "./agent-runner-execution-outcome.js";
import type { AgentTurnInternalResult, AgentTurnParams } from "./agent-runner-execution.types.js";
import {
  appendAudienceFailureDetail,
  isNonDirectConversationContext,
  resolveSharedProviderFailureText,
} from "./agent-runner-failure-audience.js";
import {
  buildAuthProfileFailoverFailureText,
  buildExternalRunFailureReply,
  isVerboseFailureDetailEnabled,
  markAgentRunFailureReplyPayload,
  resolveAgentRunFailure,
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
const THREAD_BUSY_RETRY_BASE_DELAY_MS = 2_000;
const THREAD_BUSY_RETRY_MAX_DELAY_MS = 60_000;
const THREAD_BUSY_RETRY_BUDGET_MS = 10 * 60_000;
const THREAD_BUSY_EXHAUSTED_TEXT =
  "⚠️ The agent was still busy with earlier work, so this message was not processed. Send it again once that work finishes.";

export type ThreadBusyRetryState = { attempts: number; firstRefusedAtMs?: number };

export function isNativeWorkExecutionPhase(phase: EmbeddedAgentExecutionPhase): boolean {
  return (
    phase === "before_agent_reply" ||
    phase === "turn_accepted" ||
    phase === "process_spawned" ||
    phase === "model_call_started" ||
    phase === "tool_execution_started" ||
    phase === "assistant_output_started"
  );
}

function resolveThreadBusyRetryDelayMs(
  state: ThreadBusyRetryState,
  nowMs: number,
  slotDeadlineMs?: number,
) {
  const firstRefusedAtMs = (state.firstRefusedAtMs ??= nowMs);
  const delayMs = Math.min(
    THREAD_BUSY_RETRY_BASE_DELAY_MS * 2 ** state.attempts,
    THREAD_BUSY_RETRY_MAX_DELAY_MS,
  );
  if (slotDeadlineMs !== undefined) {
    const remaining = slotDeadlineMs - nowMs;
    if (
      remaining > 0 &&
      remaining <= delayMs &&
      (state.attempts === 0 || remaining > THREAD_BUSY_RETRY_BASE_DELAY_MS)
    ) {
      return Math.ceil(remaining / 2);
    }
    return remaining > 0 ? Math.min(remaining, delayMs) : undefined;
  }
  return nowMs + delayMs - firstRefusedAtMs <= THREAD_BUSY_RETRY_BUDGET_MS ? delayMs : undefined;
}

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
  threadBusyRetry: ThreadBusyRetryState;
  nativeWorkStarted: boolean;
  shouldSurfaceToControlUi: boolean;
  timing: AgentTurnTimingTracker;
  resolveVisibleReplyDelivery: () => Promise<boolean>;
  modelPatch: { fail: (error: unknown) => Promise<void> };
}): Promise<ErrorAction> {
  const { turn, error: err, runtimeConfig } = params;
  const { run } = turn.followupRun;
  const measureSettlement = <T>(step: string, work: () => Promise<T>) =>
    measureDiagnosticsTimelineSpan(`reply.failure_settlement.${step}`, work, {
      config: runtimeConfig,
      attributes: { runId: params.runId },
      omitErrorMessage: true,
    });
  const failModelPatch = () => measureSettlement("model_patch", () => params.modelPatch.fail(err));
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
        onTerminalEvent: run.internalEventExecution?.onTerminalEvent,
        startedAt: params.state.turnStartedAtMs,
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
  const currentExpectation = () =>
    resolveReplyExpectation({
      ...run,
      replyOperation: turn.replyOperation,
      scheduledAutomation: run.scheduledAutomation !== undefined,
    });
  const settleFailure = async (
    {
      isGenericRunnerFailure = false,
      summaryAsTitle,
      ...payload
    }: ReplyPayload & {
      text: string;
      isGenericRunnerFailure?: boolean;
      summaryAsTitle?: true;
    },
    terminalMetadata?: { errorObservation: ReturnType<typeof projectChatErrorDetail> },
    deferPendingExec = false,
  ): Promise<Extract<AgentTurnInternalResult, { kind: "final" }>> => {
    const suppressErrorNotice =
      deferPendingExec && suppressPendingExecFailureNotice(turn, params.runId);
    const visibleReplyDelivered =
      isGenericRunnerFailure &&
      currentExpectation() === "optional" &&
      (await measureSettlement("visible_reply_delivery", params.resolveVisibleReplyDelivery));
    const { text, ...notice } = resolveAgentRunFailure({
      text: summaryAsTitle
        ? payload.text
        : appendAudienceFailureDetail(payload.text, err, turn.sessionCtx, runtimeConfig),
      inputProvenance: run.inputProvenance,
      replyExpectation: currentExpectation(),
      isGenericRunnerFailure,
      visibleReplyDelivered,
    });
    takePendingLifecycleTerminal().emit("error", err, {
      ...(isGenericRunnerFailure
        ? notice
        : {
            errorNotice: summaryAsTitle
              ? payload.text
              : appendFailoverErrorDetail(payload.text, err),
            ...(summaryAsTitle ? { summaryAsTitle: true } : {}),
            ...(summaryAsTitle && isFailoverError(err) && err.providerAuthoredUserMessage
              ? { providerAuthoredErrorNotice: true }
              : {}),
          }),
      ...terminalMetadata,
      ...(suppressErrorNotice ? { suppressErrorNotice: true } : {}),
    });
    turn.replyOperation?.fail("run_failed", err);
    await failModelPatch();
    return {
      kind: "final",
      payload: suppressErrorNotice
        ? {}
        : markAgentRunFailureReplyPayload({ ...payload, text }, isGenericRunnerFailure),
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
    const partialRejected = isCliPartialOutputRejected(abortError);
    if (partialRejected) {
      turn.replyOperation?.fail("run_failed", abortError);
    }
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
    return { kind: "aborted", reason, ...(partialRejected ? { partialRejected } : {}) };
  };
  const finalFailure = (text: string) => ({
    kind: "final" as const,
    payload: markAgentRunFailureReplyPayload({ text }),
  });
  const replyOperationAbortAction = resolveReplyOperationAbortAction(err);
  if (replyOperationAbortAction) {
    return replyOperationAbortAction;
  }
  if (err instanceof SessionReplayAdmissionConflictError) {
    defaultRuntime.error(`Embedded agent failed before reply: ${err.code}: ${err.message}`);
    return settleFailure({ text: SESSION_REPLAY_ADMISSION_CONFLICT_NOTICE, summaryAsTitle: true });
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
      runState.replyCompletion = resolveReplyCompletion(currentExpectation(), "pending");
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
    await failModelPatch();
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
    await failModelPatch();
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
  const execSlotRefused =
    run.internalEventExecution?.execCompletion === true &&
    isFailoverError(err) &&
    (err.code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE ||
      err.attempts?.some((attempt) => attempt.code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE) === true);
  const slotWaitMs =
    params.state.userCliSlotWaitMs !== undefined &&
    isFailoverError(err) &&
    (err.attempts?.length
      ? isCliSlotOnlyFailure(err.attempts)
      : err.code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE)
      ? params.state.userCliSlotWaitMs
      : undefined;
  if (
    !params.nativeWorkStarted &&
    (execSlotRefused || slotWaitMs !== undefined || isAgentHarnessThreadBusyRefusal(err))
  ) {
    const exhausted = execSlotRefused
      ? "The command finished, but all CLI sessions stayed busy. Ask the agent to check the process result."
      : slotWaitMs !== undefined
        ? (renderFailoverCodeUserCopy(CLI_LIVE_SESSION_LIMIT_ERROR_CODE) ??
          THREAD_BUSY_EXHAUSTED_TEXT)
        : THREAD_BUSY_EXHAUSTED_TEXT;
    const nowMs = Date.now();
    const slotDeadlineMs =
      slotWaitMs === undefined
        ? undefined
        : (params.state.cliSlotDeadlineMs ??= nowMs + slotWaitMs);
    const delayMs = resolveThreadBusyRetryDelayMs(params.threadBusyRetry, nowMs, slotDeadlineMs);
    if (delayMs === undefined) {
      defaultRuntime.error(
        `Agent runtime stayed busy; giving up run ${params.runId} after ${params.threadBusyRetry.attempts} retries: ${message}`,
      );
      return await settleFailure({ text: exhausted });
    }
    params.threadBusyRetry.attempts += 1;
    defaultRuntime.log(
      `Agent runtime busy before any native turn; retrying run ${params.runId} in ${delayMs}ms (retry ${params.threadBusyRetry.attempts}): ${message}`,
    );
    try {
      await sleepWithAbort(delayMs, turn.replyOperation?.abortSignal ?? turn.opts?.abortSignal);
    } catch (abortError) {
      return (
        resolveReplyOperationAbortAction(abortError) ?? (await settleFailure({ text: exhausted }))
      );
    }
    if (slotDeadlineMs !== undefined && Date.now() >= slotDeadlineMs) {
      return await settleFailure({ text: exhausted });
    }
    params.state.pendingLifecycleTerminal = undefined;
    return { kind: "retry" };
  }
  if (isAgentHarnessPreflightError(err)) {
    if (turn.followupRun.strandedReplyRetry && err instanceof AgentHarnessToolPolicyError) {
      const text = renderUserFacingText(
        `${err.runtimeLabel ?? "The selected model"} couldn't send this reply with the tools allowed in this chat. Use /model to choose a model from another provider, then ask again. To keep this model, ask an admin to review the chat's reply settings.`,
        { errorContext: true },
      );
      const failure = await settleFailure({ text, summaryAsTitle: true });
      return {
        ...failure,
        payload: markAgentRunFailureReplyPayload(createMissingReplyNotice(text)),
      };
    }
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
  if (
    params.shouldSurfaceToControlUi &&
    failoverFacts.code === "runner-offline" &&
    run.inputProvenance?.kind !== "internal_system"
  ) {
    const recorder =
      turn.followupRun.userTurnTranscriptRecorder ?? turn.opts?.userTurnTranscriptRecorder;
    await recorder?.persistFallback().catch(() => undefined);
  }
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
  if (err instanceof TranscriptContinuationUnsupportedError || findLocalWorkerTaskFailure(err)) {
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
  const cliTimeout = findCliTimeoutError(err)?.cliTimeout;
  const deferPendingExec =
    !cliTimeout && !isBilling && (failoverReason === "timeout" || failoverReason === "unknown");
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
    defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
    return await settleFailure({ text: sharedText }, undefined, deferPendingExec);
  }
  const selectedLoginCopy =
    failoverFacts.code === "selected_auth_profile_unavailable"
      ? renderFailoverCodeUserCopy(failoverFacts.code)
      : undefined;
  if (selectedLoginCopy) {
    // A missing saved login is a host selection error, not a provider rejection.
    return settleFailure({ text: selectedLoginCopy }, { errorObservation: undefined });
  }
  // The last candidate's backstop still owns execution settlement. Replace its
  // observation with the same selected attempt used for the reply, never merge resets.
  const terminalMetadata = failoverFacts.requestedAttemptObservation
    ? { errorObservation: projectChatErrorDetail(failoverFacts.requestedAttemptObservation) }
    : undefined;
  if (!providerRequestError) {
    defaultRuntime.error(`Embedded agent failed before reply: ${message}`);
    if (isContextOverflow) {
      return await settleFailure(
        { text: renderContextOverflowReplyCopy({ checkWork: params.toolExecutionStarted }) },
        terminalMetadata,
      );
    }
  }
  if (
    params.shouldSurfaceToControlUi &&
    isFailoverError(err) &&
    err.reason === "auth" &&
    !err.attempts?.length &&
    isClaudeCliAuthError(err.rawError ?? message, err.provider)
  ) {
    return await settleFailure(
      { text: "Claude needs you to sign in again before it can reply.", summaryAsTitle: true },
      { errorObservation: { provider: "anthropic", failoverReason: "auth" } },
    );
  }
  const reply = buildExternalRunFailureReply(
    { message, error: err },
    providerRequestError
      ? { failoverFacts, failureSummary }
      : {
          includeAuthProfileId: !isNonDirectConversationContext(turn.sessionCtx),
          includeDetails: isVerboseFailureDetailEnabled(turn.resolvedVerboseLevel),
          replayPrevented: cliTimeout?.observedActivity === true,
          failoverFacts,
          failureSummary,
          shouldSurfaceToControlUi: params.shouldSurfaceToControlUi,
        },
  );
  const isAuth = failoverReason === "auth" || failoverReason === "auth_permanent";
  const specificAccessCopy = !reply.summaryAsTitle
    ? renderSpecificProviderAccessFailureCopy(failoverFacts.specificProviderAccessFailure)
    : undefined;
  if (specificAccessCopy) {
    return await settleFailure({ text: specificAccessCopy }, terminalMetadata);
  }
  const failure =
    reply.isGenericRunnerFailure ||
    reply.summaryAsTitle ||
    failoverFacts.specificProviderAccessFailure ||
    (isAuth && failoverFacts.authMode === "api-key")
      ? undefined
      : resolveProviderFailure({
          // These facts already belong to the latest attempt of the requested route.
          provider: failoverFacts.provider,
          model: failoverFacts.model,
          failoverReason,
          rateLimitResetAt:
            failoverReason === "rate_limit" ? failoverFacts.rateLimitResetAt : undefined,
        });
  return await settleFailure(
    failure ? { ...reply, failure } : reply,
    terminalMetadata,
    deferPendingExec,
  );
}
