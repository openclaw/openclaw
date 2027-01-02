import { projectChatErrorDetail } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { hasCompletionMessageSessionSpawn } from "../../agents/accepted-session-spawn.js";
import { classifyAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { sanitizeAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import {
  hasCommittedSourceReplyDeliveryEvidence,
  hasCompletedSourceReplyDeliveryEvidence,
  hasVisibleCommittedMessagingToolDeliveryEvidence,
} from "../../agents/embedded-agent-runner/delivery-evidence.js";
import { isContextOverflowError } from "../../agents/failover/context-overflow.js";
import { isProviderRequestSizeCeilingError } from "../../agents/failover/message-patterns.js";
import {
  PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE,
  renderControlUiAgentFailureCopy,
} from "../../agents/failover/user-copy.js";
import {
  isHostMissingReplyNoticeText,
  isRequiredReplyExpectation,
  resolveClaimedReplyExpectation,
  resolveReplyExpectation,
} from "../../agents/reply-completion.js";
import { hasPendingAutomationContinuation } from "../../cron/automation-result.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { defaultRuntime } from "../../runtime.js";
import { hasUnansweredSteeredUserInput } from "../../sessions/reply-operation-steered-input.js";
import { isRealtimeVoiceAgentConsultInputProvenance } from "../../talk/agent-consult-tool.js";
import { resolveDeferredLifecycleTerminal } from "./agent-lifecycle-terminal.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import { resolveSourceReplyPolicy } from "./agent-runner-core.js";
import { suppressPendingExecFailureNotice } from "./agent-runner-execution-outcome.js";
import { markAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import type { AgentFallbackCandidatesResult } from "./agent-runner-fallback-candidate.js";
import type {
  AgentFallbackCycleParams,
  AgentFallbackCycleResult,
} from "./agent-runner-fallback-cycle.types.js";
import { drainPendingToolTasks } from "./pending-tool-task-drain.js";
import { isStrandedPrivateMessageToolFinal } from "./private-message-tool-final.js";
import { resolveReplyOperationAbortReason } from "./reply-operation-abort.js";
import { resolveWaitingStatusText } from "./waiting-status.js";

export async function settleAgentFallbackCycle(params: {
  cycle: AgentFallbackCycleParams;
  fallbackResult: AgentFallbackCandidatesResult;
}): Promise<AgentFallbackCycleResult> {
  const { cycle, fallbackResult } = params;
  const turn = cycle.turn;
  const runResult = fallbackResult.result;
  const fallbackProvider = fallbackResult.provider;
  const fallbackModel = fallbackResult.model;
  const fallbackExhausted = fallbackResult.outcome === "exhausted";
  const terminalMetadata = fallbackResult.terminal.metadata;
  const terminalOutcome = fallbackResult.terminal.outcome;
  const { goalTokens, goalUsageUnavailable } = fallbackResult;
  const goalUsage = {
    ...(goalTokens !== undefined ? { goalTokens } : {}),
    ...(goalUsageUnavailable ? { goalUsageUnavailable } : {}),
  };
  const settledLifecycleTerminal =
    cycle.state.pendingLifecycleTerminal?.provider === fallbackProvider &&
    cycle.state.pendingLifecycleTerminal.model === fallbackModel
      ? cycle.state.pendingLifecycleTerminal.backstop
      : undefined;
  cycle.state.pendingLifecycleTerminal = undefined;
  const abortReason = resolveReplyOperationAbortReason(turn.replyOperation);
  if (abortReason) {
    settledLifecycleTerminal?.emit("end", runResult, terminalMetadata);
    await drainPendingToolTasks({ tasks: turn.pendingToolTasks });
    return { kind: "aborted", reason: abortReason };
  }
  cycle.commitTerminalOutcome();
  const fallbackAttempts = fallbackResult.attempts.map((attempt) => ({
    provider: attempt.provider,
    model: attempt.model,
    error: attempt.error,
    errorIsProviderDiagnostic: attempt.errorIsProviderDiagnostic,
    reason: attempt.reason ?? "unknown",
    authProfileReason: attempt.authProfileReason,
    status: attempt.status,
    code: attempt.code || undefined,
  }));
  if (!fallbackExhausted) {
    await fallbackResult.settleSessionOverride();
  }
  const embeddedError = runResult.meta?.error;
  const deferredLifecycleError = settledLifecycleTerminal?.getDeferredError();
  const userFacingErrorPayload = runResult.payloads?.find(
    (payload) => payload.isError === true && payload.text !== undefined,
  )?.text;
  const hostMissingReplyError = isHostMissingReplyNoticeText(embeddedError?.message)
    ? embeddedError?.message
    : undefined;
  const deferredTerminal = resolveDeferredLifecycleTerminal(
    runResult,
    settledLifecycleTerminal,
    terminalOutcome.status === "timeout" ? terminalOutcome.error : userFacingErrorPayload,
    terminalMetadata,
  );
  const terminalErrorMessage =
    deferredTerminal.error ??
    hostMissingReplyError ??
    (embeddedError ? "Agent run failed" : undefined);
  const emitSettledLifecycleError = (error: Error, extraData?: Record<string, unknown>) => {
    if (settledLifecycleTerminal) {
      settledLifecycleTerminal.emit("error", error, extraData);
      return;
    }
    emitAgentEvent({
      runId: cycle.runId,
      lifecycleGeneration: cycle.state.lifecycleGeneration,
      ...(turn.sessionKey ? { sessionKey: turn.sessionKey } : {}),
      stream: "lifecycle",
      data: {
        phase: "error",
        error: error.message,
        endedAt: Date.now(),
        ...extraData,
        executionSettled: true,
      },
    });
  };
  if (
    userFacingErrorPayload &&
    (embeddedError?.kind === "context_overflow" || embeddedError?.kind === "compaction_failure") &&
    isProviderRequestSizeCeilingError(embeddedError.message)
  ) {
    emitSettledLifecycleError(new Error(userFacingErrorPayload), {
      ...terminalMetadata,
      errorNotice: userFacingErrorPayload,
      summaryAsTitle: true,
    });
    turn.replyOperation?.fail("run_failed", embeddedError);
    return {
      kind: "final",
      ...goalUsage,
      payload: markAgentRunFailureReplyPayload({ text: userFacingErrorPayload }),
      postCompactionModelFailure: cycle.state.postCompactionModelAttempted || undefined,
    };
  }
  const isContextOverflow =
    embeddedError &&
    embeddedError.kind !== "compaction_failure" &&
    isContextOverflowError(embeddedError.message);
  if (isContextOverflow || embeddedError?.kind === "role_ordering") {
    emitSettledLifecycleError(new Error(terminalErrorMessage ?? "Agent run failed"));
    if (isContextOverflow) {
      defaultRuntime.error(
        `Auto-compaction failed (${embeddedError.message}). Preserving existing session mapping for ${turn.sessionKey ?? turn.followupRun.run.sessionId}.`,
      );
    }
    turn.replyOperation?.fail("run_failed", embeddedError);
    const text = isContextOverflow
      ? buildContextOverflowRecoveryText()
      : cycle.shouldSurfaceToControlUi
        ? renderControlUiAgentFailureCopy()
        : PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE;
    return {
      kind: "final",
      ...goalUsage,
      payload: markAgentRunFailureReplyPayload({ text }),
      postCompactionModelFailure: cycle.state.postCompactionModelAttempted || undefined,
    };
  }
  const sourceReplyPolicy = turn.sessionKey
    ? resolveSourceReplyPolicy({
        cfg: cycle.runtimeConfig,
        sessionCtx: turn.sessionCtx,
        sessionEntry: turn.getActiveSessionEntry(),
        sessionKey: turn.sessionKey,
        runtimePolicySessionKey: turn.runtimePolicySessionKey,
        opts: turn.opts,
      })
    : undefined;
  const successfulSourceReplyDelivery = hasCompletedSourceReplyDeliveryEvidence(runResult);
  const replyExpectation = resolveReplyExpectation({
    ...turn.followupRun.run,
    replyOperation: turn.replyOperation,
    scheduledAutomation: turn.followupRun.run.scheduledAutomation !== undefined,
  });
  const privateFinalTerminalReply =
    !hasPendingAutomationContinuation(runResult.meta) &&
    isStrandedPrivateMessageToolFinal({
      replyExpectation,
      sourceReplyDeliveryMode: sourceReplyPolicy?.sourceReplyDeliveryMode,
      sendPolicyDenied: sourceReplyPolicy?.sendPolicyDenied === true,
      successfulSourceReplyDelivery,
      isRoomEvent: turn.sessionCtx.InboundEventKind === "room_event",
      terminalReply: runResult.meta?.terminalReply,
    })
      ? ({ disposition: "empty", code: "message-tool-not-called" } as const)
      : undefined;
  const terminalRunFailed =
    fallbackExhausted ||
    Boolean(
      deferredLifecycleError ||
      embeddedError ||
      terminalOutcome.status === "timeout" ||
      classifyAgentRunTerminalOutcome(terminalOutcome) === "failure",
    );
  if (terminalRunFailed) {
    const terminalError = new Error(
      terminalErrorMessage ??
        (fallbackExhausted ? "All model fallback candidates failed" : "Agent run failed"),
    );
    if (
      !fallbackExhausted ||
      cycle.modelPatch.captureFallbackFailure(fallbackAttempts) === undefined
    ) {
      cycle.modelPatch.captureFailure(embeddedError ?? terminalError);
    }
    const failureObservation = settledLifecycleTerminal
      ? settledLifecycleTerminal.getDeferredErrorObservation(deferredTerminal.metadata)
      : projectChatErrorDetail(deferredTerminal.metadata.errorObservation);
    if (
      embeddedError?.reason === "model_not_found" &&
      !failureObservation &&
      !Object.hasOwn(deferredTerminal.metadata, "errorObservation")
    ) {
      deferredTerminal.metadata.errorObservation = { failoverReason: embeddedError.reason };
    }
    const failureReason = failureObservation?.failoverReason;
    const hostMissingFinal =
      embeddedError?.kind === "incomplete_turn" &&
      hostMissingReplyError !== undefined &&
      embeddedError.notice === undefined &&
      runResult.meta?.terminalReply?.disposition === "empty" &&
      (deferredTerminal.error === undefined || deferredTerminal.error === hostMissingReplyError);
    if (
      (((terminalOutcome.status === "timeout" || hostMissingFinal) &&
        !Object.hasOwn(deferredTerminal.metadata, "errorObservation") &&
        failureObservation === undefined) ||
        failureReason === "timeout" ||
        failureReason === "unknown") &&
      suppressPendingExecFailureNotice(turn, cycle.runId)
    ) {
      runResult.meta.suppressErrorNotice = true;
      deferredTerminal.metadata.suppressErrorNotice = true;
    }
    emitSettledLifecycleError(
      terminalError,
      embeddedError?.notice
        ? { errorNotice: embeddedError.notice, ...deferredTerminal.metadata }
        : deferredTerminal.metadata,
    );
    turn.replyOperation?.fail("run_failed", terminalError);
  } else {
    if (privateFinalTerminalReply) {
      runResult.meta.terminalReply = privateFinalTerminalReply;
    }
    const continuationPending = runResult.meta?.continuationPending === true;
    const yielded = runResult.meta?.yielded === true;
    const authoredSilence = runResult.meta?.terminalReply?.disposition === "silent";
    const claimed = resolveClaimedReplyExpectation(replyExpectation, runResult.meta);
    const hasVisibleMessageDelivery =
      hasCommittedSourceReplyDeliveryEvidence(runResult) ||
      hasVisibleCommittedMessagingToolDeliveryEvidence(runResult) ||
      runResult.didSendDeterministicApprovalPrompt === true;
    const talkConsultWaitingText =
      !privateFinalTerminalReply &&
      isRealtimeVoiceAgentConsultInputProvenance(turn.followupRun.run.inputProvenance) &&
      isRequiredReplyExpectation(claimed) &&
      (continuationPending || yielded) &&
      !(authoredSilence && !(claimed === "result-required" && continuationPending)) &&
      !hasVisibleMessageDelivery
        ? resolveWaitingStatusText({
            mediaContinuation:
              continuationPending &&
              !hasCompletionMessageSessionSpawn(runResult.acceptedSessionSpawns),
            talkConsultContinuation: true,
            yieldAcknowledgment: runResult.meta?.yieldAcknowledgment,
            yielded,
            runId: cycle.runId,
            steeredInputUnanswered: hasUnansweredSteeredUserInput(turn.replyOperation),
          })
        : undefined;
    const talkConsultTerminalReply = talkConsultWaitingText
      ? sanitizeAgentRunTerminalReply(talkConsultWaitingText)
      : undefined;
    settledLifecycleTerminal?.emit(
      "end",
      runResult,
      privateFinalTerminalReply
        ? { ...terminalMetadata, terminalReply: privateFinalTerminalReply }
        : talkConsultTerminalReply
          ? {
              ...terminalMetadata,
              terminalReply: talkConsultTerminalReply,
              continuationStatus: true,
            }
          : terminalMetadata,
    );
  }
  return {
    kind: "completed",
    ...goalUsage,
    runResult,
    fallbackProvider,
    fallbackModel,
    fallbackExhausted,
    fallbackAttempts,
    terminalRunFailed,
  };
}
