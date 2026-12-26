import { projectProviderError } from "@openclaw/ai/internal/shared";
import { redactIdentifier } from "@openclaw/normalization-core/node-crypto";
import type { ThinkLevel } from "../../../auto-reply/thinking.js";
import { formatErrorMessage, toErrorObject } from "../../../infra/errors.js";
import {
  captureApiRejection,
  formatRoleOrderingError,
} from "../../../shared/assistant-error-format.js";
import {
  buildAgentRunTerminalOutcomeFromAttempt,
  projectAgentRunAttemptTerminal,
} from "../../agent-run-terminal-outcome.js";
import { withAgentTerminalSnapshot } from "../../agent-terminal-snapshot.js";
import { parseImageSizeError } from "../../embedded-agent-helpers/image-errors.js";
import { pickFallbackThinkingLevel } from "../../embedded-agent-helpers/thinking.js";
import {
  coerceToFailoverError,
  describeFailoverError,
  FailoverError,
  hasRecordedModelFallbackStop,
  isCliTerminalStopCode,
  isNonProviderRuntimeCoordinationError,
  resolveFailoverStatus,
} from "../../failover-error.js";
import { classifyFailoverReason } from "../../failover/classify.js";
import { classifyRateLimitWindow, readErrorRetrySignal } from "../../failover/retry-evidence.js";
import type { FailoverReason } from "../../failover/signal.js";
import { resolveSessionSuspensionReason } from "../../session-suspension.js";
import { log } from "../logger.js";
import { markRejectedThinkingRequest } from "../provider-prompt-state.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult, TraceAttempt } from "../types.js";
import type { NormalizedEmbeddedRunAttempt } from "./attempt-normalization.js";
import { buildEmbeddedRunBlockedResult } from "./blocked-run-result.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import { createFailoverDecisionLogger } from "./failover-observation.js";
import { mergeRetryFailoverReason, resolveRunFailoverDecision } from "./failover-policy.js";
import type { EmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";

type PromptFailureOutcome =
  | {
      action: "retry";
      thinkLevel: ThinkLevel | undefined;
      authRetryPending: boolean;
      lastRetryFailoverReason: FailoverReason | null;
    }
  | { action: "complete"; result: EmbeddedAgentRunResult };

type PreparedRuntime = Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;

export async function rotateAuthProfileOrDecide<Decision extends { action: string }>(params: {
  failover: Pick<
    EmbeddedRunFailoverRetryController,
    "advanceAuthProfile" | "maybeMarkAuthProfileFailure"
  >;
  preparedRuntime: Pick<PreparedRuntime, "provider" | "modelId">;
  failoverReason: FailoverReason | null;
  resolveDecision: (profileRotated: boolean) => Decision;
  logFailoverDecision: Parameters<
    EmbeddedRunFailoverRetryController["advanceAuthProfile"]
  >[1]["logFallbackDecision"];
  profileFailure:
    | Parameters<EmbeddedRunFailoverRetryController["maybeMarkAuthProfileFailure"]>[0]
    | undefined;
  onMarkFailure: (error: unknown) => void;
}): Promise<{ decision: Decision; rotated: boolean; markFailedProfile?: Promise<void> }> {
  let decision = params.resolveDecision(false);
  let rotated = false;
  if (decision.action === "rotate_profile") {
    rotated = await params.failover.advanceAuthProfile(params.failoverReason, {
      failoverProvider: params.preparedRuntime.provider,
      failoverModel: params.preparedRuntime.modelId,
      logFallbackDecision: params.logFailoverDecision,
    });
    if (!rotated) {
      decision = params.resolveDecision(true);
    }
  }
  const markFailedProfile = params.profileFailure
    ? params.failover.maybeMarkAuthProfileFailure(params.profileFailure).catch(params.onMarkFailure)
    : undefined;
  return { decision, rotated, ...(markFailedProfile ? { markFailedProfile } : {}) };
}

export async function handleEmbeddedPromptFailure(input: {
  runInput: Pick<
    PreparedEmbeddedRunInput,
    | "runParams"
    | "globalLane"
    | "agentDir"
    | "suspendForFailure"
    | "startedAtMs"
    | "fallbackConfigured"
  >;
  preparedRuntime: Pick<
    PreparedRuntime,
    "provider" | "modelId" | "attemptAuthProfileStore" | "maybeRefreshRuntimeAuthForAuthError"
  >;
  normalizedAttempt: Pick<
    NormalizedEmbeddedRunAttempt,
    | "attempt"
    | "activeErrorContext"
    | "sessionIdUsed"
    | "resolveReplayInvalidForAttempt"
    | "setTerminalLifecycleMeta"
  >;
  runtime: Pick<
    ReturnType<PreparedRuntime["snapshot"]>,
    "lastProfileId" | "thinkLevel" | "pluginHarnessOwnsTransport" | "attemptedThinking"
  > &
    Partial<
      Pick<
        ReturnType<PreparedRuntime["snapshot"]>,
        "thinking" | "canRetryThinkingLevel" | "retryOnLevel" | "effectiveModel"
      >
    >;
  terminal: Pick<
    ReturnType<typeof projectAgentRunAttemptTerminal>,
    "promptError" | "promptErrorSource" | "aborted" | "externalAbort" | "timedOutByRunBudget"
  >;
  suspensionSessionId: string;
  runtimeAuthRetry: boolean;
  buildErrorAgentMeta: () => EmbeddedAgentMeta;
  failover: Pick<
    EmbeddedRunFailoverRetryController,
    | "resolveAuthProfileFailureReason"
    | "advanceAuthProfile"
    | "maybeMarkAuthProfileFailure"
    | "transientRetryCount"
  >;
  getThinkLevel: () => ThinkLevel | undefined;
  traceAttempts: TraceAttempt[];
  previousRetryFailoverReason: FailoverReason | null;
  rateLimitRetriesExhausted?: number;
}): Promise<PromptFailureOutcome> {
  const { runInput, preparedRuntime, normalizedAttempt, runtime, terminal } = input;
  if (
    isNonProviderRuntimeCoordinationError(terminal.promptError) ||
    hasRecordedModelFallbackStop(terminal.promptError)
  ) {
    throw terminal.promptError;
  }
  const promptAuthMode = runtime.lastProfileId
    ? preparedRuntime.attemptAuthProfileStore.profiles?.[runtime.lastProfileId]?.type
    : undefined;
  const terminalOutcome = buildAgentRunTerminalOutcomeFromAttempt({
    terminal: normalizedAttempt.attempt.terminal,
    promptTimeoutOutcome: normalizedAttempt.attempt.promptTimeoutOutcome,
  });
  const failoverContext = {
    provider: normalizedAttempt.activeErrorContext.provider,
    model: normalizedAttempt.activeErrorContext.model,
    profileId: runtime.lastProfileId,
    authMode: promptAuthMode,
    sessionId: normalizedAttempt.sessionIdUsed,
    lane: runInput.globalLane,
    timeout:
      terminalOutcome.status === "timeout"
        ? {
            timeoutPhase: terminalOutcome.timeoutPhase,
            providerStarted: terminalOutcome.providerStarted,
            retryCount: input.failover.transientRetryCount,
          }
        : undefined,
  };
  const normalizedPromptFailover = coerceToFailoverError(terminal.promptError, failoverContext);
  const promptErrorDetails = describeFailoverError(
    normalizedPromptFailover ?? terminal.promptError,
  );
  if (normalizedPromptFailover?.suspend) {
    runInput.suspendForFailure({
      cfg: runInput.runParams.config,
      agentDir: runInput.agentDir,
      sessionId: input.suspensionSessionId,
      reason: resolveSessionSuspensionReason(normalizedPromptFailover.reason),
      failedProvider: normalizedPromptFailover.provider ?? preparedRuntime.provider,
      failedModel: normalizedPromptFailover.model ?? preparedRuntime.modelId,
    });
  }
  const errorText = promptErrorDetails.message || formatErrorMessage(terminal.promptError);
  const recordedTerminalStop = isCliTerminalStopCode(promptErrorDetails.code);
  if (
    !recordedTerminalStop &&
    (await preparedRuntime.maybeRefreshRuntimeAuthForAuthError(errorText, input.runtimeAuthRetry))
  ) {
    return {
      action: "retry",
      thinkLevel: input.getThinkLevel(),
      authRetryPending: true,
      lastRetryFailoverReason: input.previousRetryFailoverReason,
    };
  }

  const blockedResult = recordedTerminalStop
    ? undefined
    : resolveBlockedPromptResult(input, errorText);
  if (blockedResult) {
    return blockedResult;
  }

  const promptFailoverReason =
    promptErrorDetails.reason ??
    classifyFailoverReason(errorText, { provider: preparedRuntime.provider });
  const promptProfileFailureReason = input.failover.resolveAuthProfileFailureReason(
    promptFailoverReason,
    {
      providerStarted: terminal.promptErrorSource === "prompt",
      transientRateLimit:
        promptFailoverReason === "rate_limit" &&
        classifyRateLimitWindow(errorText).kind === "short",
    },
  );
  const promptTimeoutFallbackSafe =
    terminal.promptErrorSource === "prompt" &&
    promptFailoverReason === "timeout" &&
    !normalizedAttempt.attempt.codexAppServerFailure &&
    normalizedAttempt.attempt.promptTimeoutOutcome?.replayInvalid !== true &&
    normalizedAttempt.attempt.replayMetadata.replaySafe;
  const failedProfileId = runtime.lastProfileId;
  const logFailoverDecision = createFailoverDecisionLogger({
    stage: "prompt",
    runId: runInput.runParams.runId,
    rawError: errorText,
    failoverReason: promptFailoverReason,
    profileFailureReason: promptProfileFailureReason,
    provider: preparedRuntime.provider,
    model: preparedRuntime.modelId,
    sourceProvider: preparedRuntime.provider,
    sourceModel: preparedRuntime.modelId,
    profileId: failedProfileId,
    fallbackConfigured: runInput.fallbackConfigured,
    aborted: terminal.aborted,
    retryCount: input.failover.transientRetryCount,
    attemptCount: input.traceAttempts.length + 1,
  });
  const recordFailoverDecision = (
    decision: "rotate_profile" | "fallback_model" | "surface_error",
    reason = promptFailoverReason,
    status?: number,
  ) => {
    input.traceAttempts.push({
      provider: preparedRuntime.provider,
      model: preparedRuntime.modelId,
      result: promptFailoverReason === "timeout" ? "timeout" : decision,
      ...(runInput.runParams.modelRun && failedProfileId
        ? { authProfileIdHash: redactIdentifier(failedProfileId) }
        : {}),
      ...(reason ? { reason } : {}),
      stage: "prompt",
      ...(status !== undefined ? { status } : {}),
    });
    logFailoverDecision(decision, {
      ...(decision === "fallback_model" ? { status } : {}),
      retryCount: input.failover.transientRetryCount,
      profileRotationCount: decision === "rotate_profile" ? 1 : 0,
    });
  };
  const resolveDecision = (profileRotated: boolean) =>
    resolveRunFailoverDecision({
      stage: "prompt",
      externalAbort: terminal.externalAbort,
      fallbackConfigured: runInput.fallbackConfigured,
      failoverCode: promptErrorDetails.code,
      failoverFailure: promptFailoverReason !== null,
      failoverReason: promptFailoverReason,
      harnessOwnsTransport: runtime.pluginHarnessOwnsTransport,
      promptTimeoutFallbackSafe,
      timedOutByRunBudget: terminal.timedOutByRunBudget,
      profileRotated,
    });
  const {
    decision: failoverDecision,
    rotated,
    markFailedProfile: markFailedProfilePromise,
  } = await rotateAuthProfileOrDecide({
    failover: input.failover,
    preparedRuntime,
    failoverReason: promptFailoverReason,
    resolveDecision,
    logFailoverDecision,
    profileFailure: promptProfileFailureReason
      ? {
          profileId: failedProfileId,
          reason: promptProfileFailureReason,
          modelId: preparedRuntime.modelId,
          ...readErrorRetrySignal(
            formatErrorMessage(terminal.promptError),
            terminal.promptError,
            promptErrorDetails.rawError ?? errorText,
          ),
        }
      : undefined,
    onMarkFailure: (error) => {
      log.warn(`prompt profile failure mark failed: ${String(error)}`);
    },
  });
  if (rotated) {
    recordFailoverDecision("rotate_profile");
    const lastRetryFailoverReason = mergeRetryFailoverReason({
      previous: input.previousRetryFailoverReason,
      failoverReason: promptFailoverReason,
    });
    return {
      action: "retry",
      thinkLevel: input.getThinkLevel(),
      authRetryPending: false,
      lastRetryFailoverReason,
    };
  }
  if (markFailedProfilePromise) {
    await markFailedProfilePromise;
  }
  if (!recordedTerminalStop && runtime.thinking?.kind !== "native") {
    // Use the same bounded provider projection for field matching and replay.
    const projection = projectProviderError(terminal.promptError);
    const rejection = captureApiRejection(errorText, terminal.promptError, projection);
    const fallbackThinking = pickFallbackThinkingLevel({
      ...rejection,
      thinkingExplicit: runInput.runParams.thinkingExplicit,
      attempted: runtime.attemptedThinking,
      model: runtime.effectiveModel,
      canRetry: runtime.canRetryThinkingLevel,
      retryOnLevel: runtime.retryOnLevel,
    });
    if (fallbackThinking) {
      markRejectedThinkingRequest({
        errorBody: projection.errorBody,
        ...rejection,
        message: projection.errorMessage,
        runId: runInput.runParams.runId,
        level: fallbackThinking,
        route: runtime.attemptedThinking,
      });
      log.warn(
        `unsupported thinking level for ${preparedRuntime.provider}/${preparedRuntime.modelId}; retrying with ${fallbackThinking}`,
      );
      logFailoverDecision("retry_thinking_level", {
        retryCount: input.failover.transientRetryCount,
      });
      return {
        action: "retry",
        thinkLevel: fallbackThinking,
        authRetryPending: false,
        lastRetryFailoverReason: input.previousRetryFailoverReason,
      };
    }
  }
  const retryExhaustionFailure =
    input.rateLimitRetriesExhausted !== undefined && promptFailoverReason === "rate_limit"
      ? coerceToFailoverError(normalizedPromptFailover ?? terminal.promptError, {
          ...failoverContext,
          rateLimitRetriesExhausted: input.rateLimitRetriesExhausted,
        })
      : undefined;
  if (failoverDecision.action === "fallback_model") {
    const fallbackReason = failoverDecision.reason;
    const status = resolveFailoverStatus(fallbackReason, promptErrorDetails.code);
    recordFailoverDecision("fallback_model", fallbackReason, status);
    throw withAgentTerminalSnapshot(
      retryExhaustionFailure ??
        (normalizedPromptFailover?.reason === fallbackReason ? normalizedPromptFailover : null) ??
        new FailoverError(errorText, {
          ...failoverContext,
          reason: fallbackReason,
          provider: preparedRuntime.provider,
          model: preparedRuntime.modelId,
          status,
        }),
      terminalOutcome.status === "error" && terminal.promptErrorSource === "prompt"
        ? normalizedAttempt.attempt.agentTerminal
        : undefined,
    );
  }
  if (failoverDecision.action === "surface_error") {
    recordFailoverDecision("surface_error");
  }
  if (failoverContext.timeout) {
    throw (
      normalizedPromptFailover ??
      new FailoverError(errorText, {
        ...failoverContext,
        reason: "timeout",
        cause: terminal.promptError,
      })
    );
  }
  throw withAgentTerminalSnapshot(
    retryExhaustionFailure ?? toErrorObject(terminal.promptError, "Prompt failed"),
    terminalOutcome.status === "error" && terminal.promptErrorSource === "prompt"
      ? normalizedAttempt.attempt.agentTerminal
      : undefined,
  );
}

function resolveBlockedPromptResult(
  input: Parameters<typeof handleEmbeddedPromptFailure>[0],
  errorText: string,
): PromptFailureOutcome | undefined {
  let text: string;
  let errorKind: "role_ordering" | "image_size";
  const roleOrderingError = formatRoleOrderingError(errorText);
  if (roleOrderingError) {
    text = roleOrderingError;
    errorKind = "role_ordering";
  } else {
    const imageSizeError = parseImageSizeError(errorText);
    if (!imageSizeError) {
      return undefined;
    }
    const maxMb = imageSizeError.maxMb;
    const maxMbLabel = Number.isFinite(maxMb) ? `${maxMb}` : null;
    const maxBytesHint = maxMbLabel ? ` (max ${maxMbLabel}MB)` : "";
    text =
      `Image too large for the model${maxBytesHint}. ` +
      "Please compress or resize the image and try again.";
    errorKind = "image_size";
  }
  return completeBlockedPromptFailure(input, { text, errorKind, errorMessage: errorText });
}

function completeBlockedPromptFailure(
  input: Parameters<typeof handleEmbeddedPromptFailure>[0],
  copy: Pick<
    Parameters<typeof buildEmbeddedRunBlockedResult>[0],
    "text" | "errorKind" | "errorMessage"
  >,
): PromptFailureOutcome {
  const replayInvalid = input.normalizedAttempt.resolveReplayInvalidForAttempt();
  input.normalizedAttempt.setTerminalLifecycleMeta({ replayInvalid, livenessState: "blocked" });
  return {
    action: "complete",
    result: buildEmbeddedRunBlockedResult({
      ...copy,
      durationMs: Date.now() - input.runInput.startedAtMs,
      agentMeta: input.buildErrorAgentMeta(),
      attempt: input.normalizedAttempt.attempt,
      replayInvalid,
      finalPromptText: input.normalizedAttempt.attempt.finalPromptText,
    }),
  };
}
