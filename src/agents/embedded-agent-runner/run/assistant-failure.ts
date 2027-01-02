import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import { isPromptCachePrewarmRefusal } from "@openclaw/ai/transports";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { classifyGatewayStorageFailure } from "../../../infra/sqlite-error-diagnostics.js";
import { isDroppedProviderConnection, isTerminalAssistantError } from "../../../llm/utils/retry.js";
import {
  isModelInCredentialListing,
  type ProviderCatalogOutcome,
} from "../../../plugins/provider-catalog-outcome.js";
import { captureApiRejection } from "../../../shared/assistant-error-format.js";
import { HISTORY_SUMMARY_FAILED_MESSAGE } from "../../../shared/run-failure-notice.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { withAgentTerminalSnapshot } from "../../agent-terminal-snapshot.js";
import type { AuthProfileFailureReason } from "../../auth-profiles.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
  isAuthAssistantError,
  isBillingAssistantError,
  isFailoverAssistantError,
  isRateLimitAssistantError,
} from "../../embedded-agent-helpers/assistant-message-failures.js";
import {
  formatUserFacingAssistantError,
  GENERIC_ASSISTANT_ERROR_TEXT,
} from "../../embedded-agent-helpers/error-text.js";
import { parseImageDimensionError } from "../../embedded-agent-helpers/image-errors.js";
import { pickFallbackThinkingLevel } from "../../embedded-agent-helpers/thinking.js";
import {
  FailoverError,
  isTimeoutError,
  recordModelFallbackStop,
  resolveFailoverStatus,
} from "../../failover-error.js";
import { inferSignalStatus, isRefusedProviderRoute } from "../../failover/classification-rules.js";
import { MODEL_CHAT_REJECTED_CODE, MODEL_CHAT_REJECTED_TEXT } from "../../failover/error.js";
import type { PreparedProviderFailoverOwner } from "../../failover/provider-patterns.js";
import {
  classifyRateLimitWindow,
  isRetryableProviderHttpStatus,
  shouldRetryFailoverSignal,
} from "../../failover/retry-evidence.js";
import type { FailoverReason } from "../../failover/signal.js";
import {
  formatBillingErrorMessage,
  renderRateLimitRetryExhaustion,
} from "../../failover/user-copy.js";
import { isListedModelChatRejection } from "../../live-model-errors.js";
import { resolveSessionSuspensionReason } from "../../session-suspension.js";
import { isSessionTranscriptTurnMismatchErrorMessage } from "../../sessions/transcript-turn-error.js";
import { log } from "../logger.js";
import { markRejectedThinkingRequest } from "../provider-prompt-state.js";
import type { TraceAttempt } from "../types.js";
import type { NormalizedEmbeddedRunAttempt } from "./attempt-normalization.js";
import type { SettledToolContinuation } from "./attempt-recovery.js";
import { didModelStaySilent, isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import { createFailoverDecisionLogger } from "./failover-observation.js";
import { mergeRetryFailoverReason, resolveRunFailoverDecision } from "./failover-policy.js";
import type { EmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";
import { shouldRetrySilentErrorAssistantTurn } from "./incomplete-turn-recovery.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";
import { isEmbeddedRunTerminalInterrupted, isEmbeddedRunTimeoutFinal } from "./terminal-outcome.js";

const MAX_EMPTY_ERROR_RETRIES = 3;

type EmbeddedRunAssistantFailureOutcome = {
  action: "retry" | "proceed";
  thinkLevel: ThinkLevel | undefined;
  authRetryPending: boolean;
  emptyErrorRetries: number;
  overloadProfileRotations: number;
  lastRetryFailoverReason: FailoverReason | null;
  assistantProfileFailureReason: AuthProfileFailureReason | null;
};

type PreparedRuntime = Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;

export async function handleEmbeddedAssistantFailure(input: {
  runInput: Pick<
    PreparedEmbeddedRunInput,
    "runParams" | "fallbackConfigured" | "suspendForFailure" | "agentDir" | "isProbeSession"
  >;
  providerOutcomes?: readonly ProviderCatalogOutcome[];
  preparedRuntime: Pick<
    PreparedRuntime,
    "provider" | "modelId" | "attemptAuthProfileStore" | "maybeRefreshRuntimeAuthForAuthError"
  > & { model: Pick<PreparedRuntime["model"], "id"> };
  normalizedAttempt: Pick<
    NormalizedEmbeddedRunAttempt,
    | "attempt"
    | "attemptAssistant"
    | "currentAttemptAssistant"
    | "terminalState"
    | "activeErrorContext"
  >;
  runtime: Pick<
    ReturnType<PreparedRuntime["snapshot"]>,
    "thinkLevel" | "lastProfileId" | "pluginHarnessOwnsTransport" | "attemptedThinking"
  > &
    Partial<
      Pick<
        ReturnType<PreparedRuntime["snapshot"]>,
        "thinking" | "canRetryThinkingLevel" | "retryOnLevel" | "effectiveModel"
      >
    >;
  providerOwner: PreparedProviderFailoverOwner | undefined;
  getThinkLevel: () => ThinkLevel | undefined;
  runtimeAuthRetry: boolean;
  failover: Pick<
    EmbeddedRunFailoverRetryController,
    | "resolveAuthProfileFailureReason"
    | "maybeMarkAuthProfileFailure"
    | "advanceAuthProfile"
    | "transientRetryCount"
    | "rateLimitProfileRotations"
    | "overloadProfileRotationLimit"
  >;
  emptyErrorRetries: number;
  overloadProfileRotations: number;
  previousRetryFailoverReason: FailoverReason | null;
  traceAttempts: TraceAttempt[];
  suspensionSessionId: string;
  rateLimitRetriesExhausted?: number;
  settledToolContinuation?: SettledToolContinuation;
}): Promise<EmbeddedRunAssistantFailureOutcome> {
  const { runInput, preparedRuntime, normalizedAttempt, runtime } = input;
  const { attempt, terminalState, activeErrorContext } = normalizedAttempt;
  const { attemptAssistant, currentAttemptAssistant } = normalizedAttempt;
  const { provider, modelId, model } = preparedRuntime;
  const failedAssistant = attemptAssistant?.stopReason === "error" ? attemptAssistant : undefined;
  const transcriptError = failedAssistant?.errorMessage;
  if (failedAssistant && log.isEnabled("debug")) {
    log.debug("Assistant attempt failed", {
      provider: failedAssistant.provider,
      model: failedAssistant.model,
      runId: runInput.runParams.runId,
      responseId: failedAssistant.responseId,
      code: failedAssistant.errorCode,
      type: failedAssistant.errorType,
    });
  }
  if (isSessionTranscriptTurnMismatchErrorMessage(transcriptError)) {
    throw new Error(transcriptError);
  }
  if (isPromptCachePrewarmRefusal(transcriptError ?? "")) {
    return buildOutcome(input, { action: "proceed", assistantProfileFailureReason: null });
  }
  if (classifyGatewayStorageFailure(failedAssistant)) {
    return buildOutcome(input, { action: "proceed", assistantProfileFailureReason: null });
  }
  const {
    aborted,
    externalAbort: projectedExternalAbort,
    idleTimedOut,
    promptError,
    timedOut,
  } = projectAgentRunAttemptTerminal(attempt.terminal);
  const terminalInterrupted = isEmbeddedRunTerminalInterrupted(terminalState.outcome);
  const { signalOwnedInterruption } = terminalState;
  const rejection =
    runtime.thinking?.kind === "native"
      ? undefined
      : captureApiRejection(failedAssistant?.errorMessage, failedAssistant);
  const fallbackThinking =
    rejection &&
    pickFallbackThinkingLevel({
      ...rejection,
      responseApi: failedAssistant?.api,
      thinkingExplicit: runInput.runParams.thinkingExplicit,
      attempted: runtime.attemptedThinking,
      model: runtime.effectiveModel,
      canRetry: runtime.canRetryThinkingLevel,
      retryOnLevel: runtime.retryOnLevel,
    });
  const authFailure = isAuthAssistantError(failedAssistant);
  const rateLimitFailure = isRateLimitAssistantError(failedAssistant);
  const billingFailure = isBillingAssistantError(failedAssistant);
  const failoverFailure = isFailoverAssistantError(failedAssistant, {
    providerOwner: input.providerOwner,
  });
  const assistantFailoverReason = classifyAssistantFailoverReason(failedAssistant, {
    providerOwner: input.providerOwner,
  });
  const assistantProviderStarted =
    Boolean(currentAttemptAssistant?.provider) || terminalState.outcome.providerStarted === true;
  const assistantProfileFailoverReason =
    assistantFailoverReason ??
    (assistantProviderStarted && (timedOut || idleTimedOut) ? "timeout" : null);
  let assistantProfileFailureReason = input.failover.resolveAuthProfileFailureReason(
    assistantProfileFailoverReason,
    {
      providerStarted: assistantProviderStarted,
      transientRateLimit:
        assistantProfileFailoverReason === "rate_limit" &&
        classifyRateLimitWindow({
          message: failedAssistant?.errorMessage,
          errorType: failedAssistant?.errorType,
        }).kind === "short",
    },
  );
  const terminalAssistantError = isTerminalAssistantError(attemptAssistant);
  const continuation = input.settledToolContinuation;
  const rateLimitHandoff = continuation && assistantFailoverReason === "rate_limit";
  const currentAttemptReplaySafe = isCurrentAttemptReplaySafe(attempt);
  if (
    continuation === "finish" ||
    (!continuation &&
      (terminalAssistantError ||
        isEmbeddedRunTimeoutFinal(attempt) ||
        !currentAttemptReplaySafe ||
        !attempt.replayMetadata.replaySafe))
  ) {
    return buildOutcome(input, {
      action: "proceed",
      assistantProfileFailureReason: terminalAssistantError ? null : assistantProfileFailureReason,
    });
  }
  if (fallbackThinking && !terminalInterrupted && currentAttemptReplaySafe && !rateLimitHandoff) {
    markRejectedThinkingRequest({
      runId: runInput.runParams.runId,
      level: fallbackThinking,
      route: runtime.attemptedThinking,
      ...rejection,
      errorBody: failedAssistant?.errorBody,
      responseApi: failedAssistant?.api,
    });
    log.warn(
      `unsupported thinking level for ${provider}/${modelId}; retrying with ${fallbackThinking}`,
    );
    return buildOutcome(input, {
      action: "retry",
      thinkLevel: fallbackThinking,
      assistantProfileFailureReason,
    });
  }
  const cloudCodeAssistFormatError = attempt.cloudCodeAssistFormatError;
  const imageDimensionError = parseImageDimensionError(failedAssistant?.errorMessage ?? "");
  const unclassifiedError =
    assistantFailoverReason === null ||
    assistantFailoverReason === "no_error_details" ||
    assistantFailoverReason === "unclassified" ||
    assistantFailoverReason === "unknown";
  const assistantSignal = failedAssistant
    ? buildAssistantFailoverSignal(failedAssistant)
    : undefined;
  const assistantStatus = assistantSignal?.status;
  const listedModelRejection =
    assistantSignal !== undefined &&
    isListedModelChatRejection(inferSignalStatus(assistantSignal), assistantSignal.message ?? "") &&
    isModelInCredentialListing(input.providerOutcomes, {
      provider,
      modelId,
      profileId: runtime.lastProfileId,
    });
  const nonRetryableClientError =
    assistantSignal !== undefined &&
    assistantStatus !== undefined &&
    assistantStatus >= 400 &&
    assistantStatus < 500 &&
    !isRetryableProviderHttpStatus(assistantStatus) &&
    !shouldRetryFailoverSignal({ classification: null, signal: assistantSignal });
  const replaySafeSilentErrorFailure =
    !authFailure &&
    !rateLimitFailure &&
    !billingFailure &&
    !cloudCodeAssistFormatError &&
    !imageDimensionError &&
    !terminalInterrupted &&
    !promptError &&
    !nonRetryableClientError &&
    shouldRetrySilentErrorAssistantTurn({
      attempt,
      assistant: failedAssistant,
    });
  const historySummaryFailed = failedAssistant?.errorMessage === HISTORY_SUMMARY_FAILED_MESSAGE;
  if (
    runInput.runParams.retryTransientErrors !== false &&
    replaySafeSilentErrorFailure &&
    unclassifiedError &&
    !historySummaryFailed &&
    input.emptyErrorRetries < MAX_EMPTY_ERROR_RETRIES
  ) {
    const emptyErrorRetries = input.emptyErrorRetries + 1;
    log.warn(
      `[empty-error-retry] stopReason=error non-visible-output; resubmitting ` +
        `attempt=${emptyErrorRetries}/${MAX_EMPTY_ERROR_RETRIES} ` +
        `provider=${failedAssistant?.provider ?? provider} ` +
        `model=${failedAssistant?.model ?? model.id} ` +
        `sessionKey=${runInput.runParams.sessionKey ?? runInput.runParams.sessionId}`,
    );
    return buildOutcome(input, {
      action: "retry",
      emptyErrorRetries,
      assistantProfileFailureReason,
    });
  }

  const exhaustedUnclassifiedSilentError =
    runInput.fallbackConfigured &&
    assistantFailoverReason === null &&
    replaySafeSilentErrorFailure &&
    (historySummaryFailed || input.emptyErrorRetries >= MAX_EMPTY_ERROR_RETRIES);
  const droppedConnectionHandoff =
    continuation === "model_fallback" &&
    assistantFailoverReason === null &&
    isDroppedProviderConnection(failedAssistant);
  const effectiveFailoverReason = exhaustedUnclassifiedSilentError
    ? ("unknown" as const)
    : listedModelRejection
      ? ("format" as const)
      : droppedConnectionHandoff
        ? ("timeout" as const)
        : assistantFailoverReason;

  let overloadProfileRotations = input.overloadProfileRotations;
  const profileRotationCount = () =>
    effectiveFailoverReason === "rate_limit"
      ? input.failover.rateLimitProfileRotations
      : overloadProfileRotations;
  const logFailoverDecision = createFailoverDecisionLogger({
    stage: "assistant",
    runId: runInput.runParams.runId,
    rawError: failedAssistant?.errorMessage?.trim(),
    errorCode: failedAssistant?.errorCode,
    failoverReason: effectiveFailoverReason,
    profileFailureReason: assistantProfileFailureReason,
    provider: activeErrorContext.provider,
    model: activeErrorContext.model,
    sourceProvider: failedAssistant?.provider ?? provider,
    sourceModel: failedAssistant?.model ?? modelId,
    profileId: runtime.lastProfileId,
    fallbackConfigured: runInput.fallbackConfigured,
    timedOut,
    aborted,
    retryCount: input.failover.transientRetryCount,
    profileRotationCount: profileRotationCount(),
    attemptCount: input.traceAttempts.length + 1,
  });
  if (
    !signalOwnedInterruption &&
    assistantFailoverReason === "auth" &&
    !listedModelRejection &&
    (await preparedRuntime.maybeRefreshRuntimeAuthForAuthError(
      failedAssistant?.errorMessage ?? "",
      input.runtimeAuthRetry,
    ))
  ) {
    return buildOutcome(input, {
      action: "retry",
      thinkLevel: input.getThinkLevel(),
      authRetryPending: true,
      assistantProfileFailureReason,
    });
  }
  if (imageDimensionError && runtime.lastProfileId) {
    const details = [
      imageDimensionError.messageIndex !== undefined
        ? `message=${imageDimensionError.messageIndex}`
        : null,
      imageDimensionError.contentIndex !== undefined
        ? `content=${imageDimensionError.contentIndex}`
        : null,
      imageDimensionError.maxDimensionPx !== undefined
        ? `limit=${imageDimensionError.maxDimensionPx}px`
        : null,
    ]
      .filter(Boolean)
      .join(" ");
    log.warn(
      `Profile ${runtime.lastProfileId} rejected image payload${details ? ` (${details})` : ""}.`,
    );
  }

  const resolveDecision = (profileRotated: boolean) =>
    resolveRunFailoverDecision({
      stage: "assistant",
      allowFormatRetry: cloudCodeAssistFormatError,
      terminal: attempt.terminal,
      signalOwnedInterruption,
      fallbackConfigured: runInput.fallbackConfigured,
      failoverFailure,
      failoverReason: assistantFailoverReason,
      failoverCode: failedAssistant?.errorCode,
      errorMessage: failedAssistant?.errorMessage,
      harnessOwnsTransport: runtime.pluginHarnessOwnsTransport,
      listedModelRejected: listedModelRejection,
      profileRotated,
    });
  const initialDecision =
    rateLimitHandoff && continuation !== "profile_then_model"
      ? ({ action: "fallback_model", reason: "rate_limit" } as const)
      : exhaustedUnclassifiedSilentError
        ? ({ action: "fallback_model", reason: "unknown" } as const)
        : droppedConnectionHandoff
          ? ({ action: "fallback_model", reason: "timeout" } as const)
          : resolveDecision(false);
  const authMode = runtime.lastProfileId
    ? preparedRuntime.attemptAuthProfileStore.profiles?.[runtime.lastProfileId]?.type
    : undefined;
  const terminalOutcome = terminalState.outcome;
  const externalAbort = projectedExternalAbort || signalOwnedInterruption;
  let decision = initialDecision;
  const logDecision = (
    action: Parameters<typeof logFailoverDecision>[0],
    extra?: { status?: number },
  ) =>
    logFailoverDecision(action, {
      ...extra,
      retryCount: input.failover.transientRetryCount,
      profileRotationCount: profileRotationCount(),
    });
  const recordTrace = (result: TraceAttempt["result"], status?: number) => {
    input.traceAttempts.push({
      provider: activeErrorContext.provider,
      model: activeErrorContext.model,
      result: effectiveFailoverReason === "timeout" ? "timeout" : result,
      ...(runInput.runParams.modelRun && runtime.lastProfileId
        ? { authProfileIdHash: redactIdentifier(runtime.lastProfileId) }
        : {}),
      ...(effectiveFailoverReason ? { reason: effectiveFailoverReason } : {}),
      stage: "assistant",
      ...(status !== undefined ? { status } : {}),
    });
  };
  const errorCopy =
    !listedModelRejection && failedAssistant
      ? formatUserFacingAssistantError(failedAssistant, {
          cfg: runInput.runParams.config,
          sessionKey: runInput.runParams.sessionKey ?? runInput.runParams.sessionId,
          agentId: runInput.runParams.agentId,
          provider: activeErrorContext.provider,
          providerOwner: input.providerOwner,
          model: activeErrorContext.model,
          authMode,
        })
      : undefined;
  const throwFailure = (
    message: string,
    details: ConstructorParameters<typeof FailoverError>[1],
  ): never => {
    const error = new FailoverError(message, {
      ...details,
      ...(errorCopy?.providerAuthored
        ? { userMessage: errorCopy.text, providerAuthoredUserMessage: true }
        : errorCopy &&
            (errorCopy.modelLoadFailure ||
              isRefusedProviderRoute(assistantFailoverReason, assistantSignal))
          ? { userMessage: errorCopy.text }
          : {}),
    });
    if (decision.action === "surface_error" && error.reason === "format") {
      recordModelFallbackStop(error);
    }
    recordTrace(
      initialDecision.action === "fallback_model" ? "fallback_model" : "error",
      error.status,
    );
    if (error.suspend) {
      runInput.suspendForFailure({
        cfg: runInput.runParams.config,
        agentDir: runInput.agentDir,
        sessionId: input.suspensionSessionId,
        reason: resolveSessionSuspensionReason(error.reason),
        failedProvider: error.provider ?? provider,
        failedModel: error.model ?? modelId,
      });
    }
    throw withAgentTerminalSnapshot(
      error,
      !terminalInterrupted && failedAssistant ? attempt.agentTerminal : undefined,
    );
  };

  const failedProfileId = runtime.lastProfileId;
  const markFailedProfile = async () => {
    if (!assistantProfileFailureReason) {
      return;
    }
    try {
      await input.failover.maybeMarkAuthProfileFailure({
        ...assistantSignal,
        profileId: failedProfileId,
        reason: assistantProfileFailureReason,
        modelId,
      });
    } catch (err) {
      log.warn(`profile failure mark failed: ${String(err)}`);
    }
  };
  if (decision.action === "rotate_profile") {
    if (assistantFailoverReason === "overloaded") {
      overloadProfileRotations += 1;
      if (
        overloadProfileRotations > input.failover.overloadProfileRotationLimit &&
        runInput.fallbackConfigured
      ) {
        const status = assistantStatus ?? resolveFailoverStatus("overloaded");
        log.warn(
          `overload profile rotation cap reached for ${sanitizeForLog(provider)}/${sanitizeForLog(modelId)} after ${overloadProfileRotations} rotations; escalating to model fallback`,
        );
        await markFailedProfile();
        logDecision("fallback_model", { status });
        throwFailure("The AI service is temporarily overloaded. Please try again in a moment.", {
          reason: "overloaded",
          provider: activeErrorContext.provider,
          model: activeErrorContext.model,
          profileId: runtime.lastProfileId,
          status,
          rawError: failedAssistant?.errorMessage?.trim(),
        });
      }
    }

    const rotated = await input.failover.advanceAuthProfile(assistantFailoverReason, {
      failoverProvider: activeErrorContext.provider,
      failoverModel: activeErrorContext.model,
      logFallbackDecision: logFailoverDecision,
    });

    if (assistantProfileFailureReason === "timeout" && !rotated && !runInput.fallbackConfigured) {
      assistantProfileFailureReason = null;
    }
    const markFailedProfilePromise = rotated || !continuation ? markFailedProfile() : undefined;
    if (timedOut && !runInput.isProbeSession && failedProfileId) {
      const timeoutLabel = idleTimedOut ? "idle timeout (model silent)" : "timed out";
      const recoveryHint = rotated
        ? "Trying next account..."
        : runInput.fallbackConfigured
          ? "No further authorized account for this provider; trying the next configured model."
          : assistantProfileFailureReason
            ? "No further authorized account for this provider; create a backup auth profile and add its id to auth.order to enable failover."
            : "No failover target is available; leaving the profile available for the next turn.";
      log.warn(`Profile ${failedProfileId} ${timeoutLabel}. ${recoveryHint}`);
    }
    if (cloudCodeAssistFormatError && failedProfileId) {
      log.warn(
        `Profile ${failedProfileId} hit Cloud Code Assist format error. Tool calls will be sanitized on retry.`,
      );
    }
    if (rotated) {
      logDecision("rotate_profile");
      recordTrace("rotate_profile");
      return buildOutcome(input, {
        action: "retry",
        thinkLevel: input.getThinkLevel(),
        overloadProfileRotations,
        lastRetryFailoverReason: mergeRetryFailoverReason({
          previous: input.previousRetryFailoverReason,
          failoverReason: assistantFailoverReason,
          timedOut,
        }),
        assistantProfileFailureReason,
      });
    }
    await markFailedProfilePromise;
    decision = resolveDecision(true);
  }

  if (decision.action === "surface_error") {
    logDecision("surface_error");
  }
  if (
    decision.action === "fallback_model" ||
    (decision.action === "surface_error" &&
      !externalAbort &&
      !timedOut &&
      !didModelStaySilent(attempt) &&
      (failoverFailure || listedModelRejection || errorCopy?.providerAuthored))
  ) {
    const message =
      (listedModelRejection ? MODEL_CHAT_REJECTED_TEXT : undefined) ||
      (errorCopy?.providerAuthored ? undefined : errorCopy?.text) ||
      failedAssistant?.errorMessage?.trim() ||
      (timedOut
        ? "LLM request timed out."
        : rateLimitFailure
          ? "LLM request rate limited."
          : billingFailure
            ? formatBillingErrorMessage(
                activeErrorContext.provider,
                activeErrorContext.model,
                authMode,
              )
            : authFailure
              ? "LLM request unauthorized."
              : GENERIC_ASSISTANT_ERROR_TEXT);
    const reason =
      decision.reason ??
      (billingFailure
        ? "billing"
        : authFailure
          ? "auth"
          : rateLimitFailure
            ? "rate_limit"
            : "unknown");
    const status =
      assistantStatus ??
      resolveFailoverStatus(
        reason,
        failedAssistant?.errorCode,
        terminalOutcome.status === "timeout" ? undefined : transcriptError,
      ) ??
      (isTimeoutError(transcriptError) ? 408 : undefined);
    if (continuation) {
      if (
        continuation === "same_model" ||
        !getAgentRunContext(runInput.runParams.runId)?.transcriptContinuation ||
        decision.action !== "fallback_model"
      ) {
        return buildOutcome(input, { action: "proceed", assistantProfileFailureReason });
      }
      await markFailedProfile();
    }
    if (decision.action === "fallback_model") {
      logDecision("fallback_model", { status });
    }
    throwFailure(renderRateLimitRetryExhaustion(input.rateLimitRetriesExhausted) ?? message, {
      reason,
      rateLimitRetriesExhausted: input.rateLimitRetriesExhausted,
      rateLimitResetAt:
        assistantSignal?.retryAfterMs === undefined
          ? undefined
          : Date.now() + assistantSignal.retryAfterMs,
      provider: activeErrorContext.provider,
      model: activeErrorContext.model,
      profileId: runtime.lastProfileId,
      authMode,
      status,
      code: listedModelRejection ? MODEL_CHAT_REJECTED_CODE : failedAssistant?.errorCode,
      rawError: failedAssistant?.errorMessage?.trim(),
      timeout:
        terminalOutcome.status === "timeout"
          ? {
              timeoutPhase: terminalOutcome.timeoutPhase,
              providerStarted: terminalOutcome.providerStarted,
              retryCount: input.failover.transientRetryCount,
            }
          : undefined,
      suspend:
        Boolean(runInput.runParams.sessionKey ?? runInput.runParams.sessionId) &&
        (reason === "rate_limit" || reason === "billing"),
    });
  }

  logDecision("continue_normal");
  return buildOutcome(input, {
    action: "proceed",
    overloadProfileRotations,
    assistantProfileFailureReason,
  });
}

function buildOutcome(
  input: Parameters<typeof handleEmbeddedAssistantFailure>[0],
  override: Partial<EmbeddedRunAssistantFailureOutcome> &
    Pick<EmbeddedRunAssistantFailureOutcome, "action" | "assistantProfileFailureReason">,
): EmbeddedRunAssistantFailureOutcome {
  return {
    action: override.action,
    thinkLevel: override.thinkLevel ?? input.runtime.thinkLevel,
    authRetryPending: override.authRetryPending ?? false,
    emptyErrorRetries: override.emptyErrorRetries ?? input.emptyErrorRetries,
    overloadProfileRotations: override.overloadProfileRotations ?? input.overloadProfileRotations,
    lastRetryFailoverReason: override.lastRetryFailoverReason ?? input.previousRetryFailoverReason,
    assistantProfileFailureReason: override.assistantProfileFailureReason,
  };
}
