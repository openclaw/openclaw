import { projectChatErrorDetail } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { classifyAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import { FailoverError } from "../../agents/failover-error.js";
import { isContextOverflowError } from "../../agents/failover/context-overflow.js";
import { isProviderRequestSizeCeilingError } from "../../agents/failover/message-patterns.js";
import { resolveReplyFailoverFacts } from "../../agents/failover/request-error-facts.js";
import {
  PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE,
  renderControlUiAgentFailureCopy,
} from "../../agents/failover/user-copy.js";
import {
  isHostMissingReplyNoticeText,
  resolveReplyExpectation,
} from "../../agents/reply-completion.js";
import { defaultRuntime } from "../../runtime.js";
import {
  readRunFailurePresentation,
  type RunFailurePresentation,
} from "../../shared/run-failure-notice.js";
import { getReplyPayloadMetadata } from "../reply-payload.js";
import {
  createAgentLifecycleTerminalBackstop,
  resolveDeferredLifecycleTerminal,
} from "./agent-lifecycle-terminal.js";
import { buildContextOverflowRecoveryText } from "./agent-runner-context-recovery.js";
import { resolveSourceReplyPolicy } from "./agent-runner-core.js";
import {
  markAgentRunFailureReplyPayload,
  resolveReplyFailureSummary,
} from "./agent-runner-failure-reply.js";
import type { AgentFallbackCandidatesResult } from "./agent-runner-fallback-candidate.js";
import type {
  AgentFallbackCycleParams,
  AgentFallbackCycleResult,
} from "./agent-runner-fallback-cycle.types.js";
import { drainPendingToolTasks } from "./pending-tool-task-drain.js";
import { isStrandedPrivateMessageToolFinal } from "./private-message-tool-final.js";
import { resolveReplyOperationAbortReason } from "./reply-operation-abort.js";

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
  const failurePayload = runResult.payloads?.find(
    (payload) =>
      payload.isError === true &&
      payload.text !== undefined &&
      !getReplyPayloadMetadata(payload)?.toolErrorWarning,
  );
  const userFacingErrorPayload = failurePayload?.text;
  const payloadFailure = failurePayload && getReplyPayloadMetadata(failurePayload)?.providerFailure;
  const hostMissingReplyError = isHostMissingReplyNoticeText(embeddedError?.message)
    ? embeddedError?.message
    : undefined;
  const deferredTerminal = resolveDeferredLifecycleTerminal(
    runResult,
    deferredLifecycleError,
    terminalOutcome.status === "timeout" ? terminalOutcome.error : userFacingErrorPayload,
    terminalMetadata,
  );
  const terminalErrorMessage =
    deferredTerminal.error ??
    hostMissingReplyError ??
    (embeddedError ? "Agent run failed" : undefined);
  let failurePresentation: RunFailurePresentation | undefined;
  const emitSettledLifecycleError = (error: Error, metadata?: Record<string, unknown>) => {
    let extraData = metadata;
    failurePresentation = readRunFailurePresentation(extraData?.errorPresentation);
    if (!extraData?.errorObservation || !failurePresentation) {
      const rawError = payloadFailure?.rawError ?? embeddedError?.message ?? error.message;
      const returnedFailure = payloadFailure?.reason
        ? new FailoverError(rawError, {
            reason: payloadFailure.reason,
            provider: fallbackProvider,
            model: fallbackModel,
            rawError,
            rateLimitResetAt: payloadFailure.rateLimitResetAt,
            rateLimitRetriesExhausted: payloadFailure.rateLimitRetriesExhausted,
          })
        : (embeddedError ?? error);
      const classified = resolveReplyFailoverFacts(returnedFailure, rawError, cycle.runtimeConfig);
      const facts = {
        ...classified,
        provider: classified.provider ?? fallbackProvider,
        model: classified.model ?? fallbackModel,
      };
      if (!extraData?.errorObservation && facts.reason) {
        extraData = {
          ...extraData,
          errorObservation: projectChatErrorDetail({
            provider: facts.provider,
            model: facts.model,
            failoverReason: facts.reason,
            rateLimitResetAt: facts.rateLimitResetAt,
            providerErrorCode: facts.specificProviderAccessFailure,
          }),
        };
      }
      if (!failurePresentation) {
        const summary = resolveReplyFailureSummary({
          error: returnedFailure,
          message: rawError,
          facts,
          attempts: fallbackResult.attempts.map((attempt) => ({
            provider: attempt.provider,
            model: attempt.model,
            error: attempt.error,
            errorIsProviderDiagnostic: attempt.errorIsProviderDiagnostic,
            reason: attempt.reason ?? "unknown",
            status: attempt.status,
            code: attempt.code,
            authMode: attempt.authMode,
            rateLimitRetriesExhausted: attempt.rateLimitRetriesExhausted,
            rateLimitResetAt: attempt.rateLimitResetAt,
            rateLimitAccounts: attempt.rateLimitAccounts,
          })),
          config: cycle.runtimeConfig,
        });
        failurePresentation = summary?.presentation;
        if (summary && failurePresentation) {
          const hasDecidedNotice = extraData?.errorNotice !== undefined;
          extraData = {
            ...extraData,
            errorPresentation: failurePresentation,
            ...(!hasDecidedNotice && { errorNotice: summary.text, summaryAsTitle: true }),
          };
          if (failurePayload && !hasDecidedNotice) {
            failurePayload.text = summary.text;
          }
        }
      }
    }
    const terminal =
      settledLifecycleTerminal ??
      createAgentLifecycleTerminalBackstop({
        runId: cycle.runId,
        sessionKey: turn.sessionKey,
        getLifecycleGeneration: () => cycle.state.lifecycleGeneration,
        resolveTerminationFields: () => ({}),
      });
    const contextFailure =
      embeddedError?.kind === "context_overflow" || embeddedError?.kind === "compaction_failure";
    const suppressErrorNotice = terminal.emit(
      "error",
      error,
      contextFailure || embeddedError?.kind === "role_ordering"
        ? {
            ...extraData,
            errorObservation: {
              ...projectChatErrorDetail(extraData?.errorObservation),
              failoverReason: contextFailure ? "context_overflow" : "format",
            },
          }
        : extraData,
    );
    runResult.meta.suppressErrorNotice ||= suppressErrorNotice;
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
  const hasPendingContinuation =
    runResult.meta?.yielded === true ||
    runResult.meta?.continuationPending === true ||
    (runResult.meta?.pendingToolCalls?.length ?? 0) > 0;
  const privateFinalTerminalReply =
    !hasPendingContinuation &&
    isStrandedPrivateMessageToolFinal({
      replyExpectation: resolveReplyExpectation({
        ...turn.followupRun.run,
        replyOperation: turn.replyOperation,
        scheduledAutomation: turn.followupRun.run.scheduledAutomation !== undefined,
      }),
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
    settledLifecycleTerminal?.emit(
      "end",
      runResult,
      privateFinalTerminalReply
        ? { ...terminalMetadata, terminalReply: privateFinalTerminalReply }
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
    failurePresentation,
  };
}
