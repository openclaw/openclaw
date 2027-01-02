import { isResponsesOutputLimitToolCallError } from "@openclaw/ai/diagnostics";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import type { AgentRunContext } from "../../../infra/agent-run-registry.types.js";
import { emitDiagnosticsTimelineEvent } from "../../../infra/diagnostics-timeline.js";
import { formatErrorMessage, toErrorObject } from "../../../infra/errors.js";
import { isTransientNetworkError } from "../../../infra/retryable-network-errors.js";
import { DEGENERATE_OUTPUT_ERROR_CODE, REPETITIVE_OUTPUT_ERROR_CODE } from "../../../llm/types.js";
import { isDroppedProviderConnection, isTerminalAssistantError } from "../../../llm/utils/retry.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { hasRunningCommandFromRun } from "../../bash-process-registry.js";
import {
  buildAssistantFailoverSignal,
  classifyAssistantFailoverReason,
} from "../../embedded-agent-helpers/assistant-message-failures.js";
import {
  FailoverError,
  describeFailoverError,
  findCliTerminalStopError,
  recordModelFallbackStop,
  resolveFailoverClassificationFromError,
} from "../../failover-error.js";
import {
  failoverReasonFromClassification,
  inferSignalStatus,
} from "../../failover/classification-rules.js";
import { classifyFailoverSignal } from "../../failover/classify.js";
import { getFailoverErrorCode } from "../../failover/error.js";
import {
  classifyRateLimitWindow,
  hasSharedRateLimitEvidence,
  readErrorRetrySignal,
  resolveRetryAfterMs,
} from "../../failover/retry-evidence.js";
import { isTemporaryProviderFailure, type FailoverReason } from "../../failover/signal.js";
import { AgentHarnessModelRequestPolicyError } from "../../harness/errors.js";
import { LiveSessionModelSwitchError } from "../../live-model-switch-error.js";
import { shouldSwitchToLiveModel, clearLiveModelSwitchPending } from "../../live-model-switch.js";
import { observeReplyDelivery } from "../../reply-completion.js";
import {
  persistedUserTurnKey,
  turnHoldsToolFailureInstruction,
} from "../../tool-outcome-instructions.js";
import type { normalizeUsage } from "../../usage.js";
import { isFailoverProviderRefusal } from "../embedded-cyber-failover.js";
import { log } from "../logger.js";
import { isEmbeddedRunReplaySafe } from "../transcript-conflict.js";
import type { EmbeddedAgentRunResult, TraceAttempt } from "../types.js";
import type { createUsageAccumulator } from "../usage-accumulator.js";
import type { NormalizedEmbeddedRunAttempt } from "./attempt-normalization.js";
import { didModelStaySilent, isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import { buildEmbeddedRunBlockedResult } from "./blocked-run-result.js";
import { resolveCodexAppServerRecoveryRetry } from "./codex-app-server-recovery.js";
import { resolveCompactionLiveModelSelection } from "./compaction-live-model-selection.js";
import type {
  createEmbeddedRunCompactionRuntime,
  EmbeddedRunCompactionRecoveryInput,
} from "./compaction-runtime.js";
import type { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import { createFailoverDecisionLogger } from "./failover-observation.js";
import { resolveRunFailoverDecision } from "./failover-policy.js";
import {
  isConnectionFailureCode,
  type createEmbeddedRunFailoverRetryController,
} from "./failover-retry-controller.js";
import { buildErrorAgentMeta } from "./helpers.js";
import {
  canContinueSettledTranscript,
  settledReplyStopReason,
  isEmptyLengthStop,
  resolveReplyAfterFailedModelStep,
  resolveSettledToolBatchEvidence,
  settledToolsAllowContinuation,
} from "./incomplete-turn-recovery.js";
import {
  compactForEngineRequest,
  recoverEmbeddedRunOverflow,
} from "./overflow-context-recovery.js";
import { handleEmbeddedPromptFailure, rotateAuthProfileOrDecide } from "./prompt-failure.js";
import { resolveProviderRefusal } from "./provider-refusal.js";
import type { prepareAndDispatchEmbeddedRunAttempt } from "./run-attempt-dispatch.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import {
  canRecoverSupersededPreparedRuntimeAttempt,
  MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES,
} from "./superseded-runtime-recovery.js";
import { isEmbeddedRunTerminalInterrupted, isEmbeddedRunTimeoutFinal } from "./terminal-outcome.js";
import { TRANSCRIPT_CONTINUATION_PROMPT } from "./transcript-continuation-prompt.js";

export type SettledToolContinuation =
  | "finish"
  | "same_model"
  | "profile_then_model"
  | "model_fallback";

type PreparedRuntime = Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;
type Dispatch = Awaited<ReturnType<typeof prepareAndDispatchEmbeddedRunAttempt>>;
type SessionPromptState = Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;
type FailoverRetryController = ReturnType<typeof createEmbeddedRunFailoverRetryController>;
type CompactionRuntime = ReturnType<typeof createEmbeddedRunCompactionRuntime>;

type StoppedOutputDeclinedReason =
  | "stopped_output_retry_used"
  | "retries_disabled"
  | "reply_delivered"
  | "reply_handed_off"
  | "reply_composed";

export async function recoverEmbeddedRunAttempt(input: {
  runInput: PreparedEmbeddedRunInput;
  unconsumedUserInput?: readonly string[];
  preparedRuntime: PreparedRuntime;
  runtime: ReturnType<PreparedRuntime["snapshot"]>;
  normalizedAttempt: NormalizedEmbeddedRunAttempt;
  runtimePlan: Dispatch["runtimePlan"];
  sessionPromptState: SessionPromptState;
  onTranscriptContinuation: (
    continuation: NonNullable<AgentRunContext["transcriptContinuation"]>,
  ) => void;
  failoverRetryController: FailoverRetryController;
  compactionRuntime: CompactionRuntime;
  contextEngine: EmbeddedRunCompactionRecoveryInput["contextEngine"];
  contextRecoveryState: ReturnType<typeof createEmbeddedRunContextRecoveryState>;
  resolveContextEnginePluginId: EmbeddedRunCompactionRecoveryInput["resolveContextEnginePluginId"];
  buildRuntimeSettings: EmbeddedRunCompactionRecoveryInput["buildRuntimeSettings"];
  usageAccumulator: ReturnType<typeof createUsageAccumulator>;
  lastRunPromptUsage: ReturnType<typeof normalizeUsage> | undefined;
  runtimeAuthRetry: boolean;
  codexAppServerRecoveryRetryAvailable: boolean;
  codexAppServerRecoveryRetries: number;
  preparedRuntimeSupersededRetries?: number;
  lastRetryFailoverReason: FailoverReason | null;
  traceAttempts: TraceAttempt[];
  sessionAgentId: string;
}): Promise<
  | { action: "complete"; result: EmbeddedAgentRunResult }
  | { action: "refresh_runtime" }
  | {
      action: "retry";
      authRetryPending: boolean;
      codexAppServerRecoveryRetries: number;
      lastRetryFailoverReason: FailoverReason | null;
      silentModel: boolean;
    }
  | {
      action: "proceed";
      settledToolContinuation?: SettledToolContinuation;
      providerRefusalHandoff?: true;
    }
> {
  const {
    runInput,
    preparedRuntime,
    normalizedAttempt,
    runtimePlan,
    sessionPromptState,
    failoverRetryController,
    compactionRuntime,
  } = input;
  const params = runInput.runParams;
  const { runtime } = input;
  const {
    attempt,
    sessionIdUsed,
    attemptAssistant,
    currentAttemptAssistant,
    currentAttemptCompletedAssistant,
    terminalState,
    setTerminalLifecycleMeta,
    attemptCompactionCount,
    resolveReplayInvalidForAttempt,
    assistantErrorText,
    canRestartForLiveSwitch,
  } = normalizedAttempt;
  const terminal = projectAgentRunAttemptTerminal(attempt.terminal);
  const {
    aborted,
    externalAbort,
    promptError,
    promptErrorSource,
    timedOutDuringCompaction,
    timedOutDuringToolExecution,
    timedOutByRunBudget,
    idleTimedOut,
  } = terminal;
  if (promptError instanceof AgentHarnessModelRequestPolicyError) {
    throw promptError;
  }
  const terminalInterrupted = isEmbeddedRunTerminalInterrupted(terminalState.outcome);
  const currentAttemptReplaySafe = isCurrentAttemptReplaySafe(attempt);
  const boundaryCompacted =
    promptErrorSource === "precheck" && attempt.requestBoundaryCompacted === true;
  const settledEvidence = resolveSettledToolBatchEvidence(attempt, {
    midTurn: boundaryCompacted,
    run: params,
  });
  const recordRecoveryDecision = (
    decision: "accepted" | "rejected",
    reason:
      | "hook_block"
      | "live_model_switch"
      | "transient_retry"
      | "degenerate_output"
      | typeof REPETITIVE_OUTPUT_ERROR_CODE
      | "item_conflict"
      | "replay_unsafe"
      | StoppedOutputDeclinedReason
      | "settled_tools_fallback"
      | "overflow_recovery"
      | "overflow_unrecoverable"
      | "harness_retry"
      | "harness_retry_unavailable"
      | "prompt_failure"
      | "prompt_recovery"
      | "prepared_runtime_refresh"
      | "boundary_maintenance"
      | "no_recovery",
  ) => {
    emitDiagnosticsTimelineEvent(
      {
        type: "mark",
        name: "model.recovery.decision",
        runId: params.runId,
        attributes: {
          decision,
          reason,
          replaySafe: currentAttemptReplaySafe,
          allToolCallsRecorded: settledEvidence.allToolCallsRecorded,
          allToolsProvenSettled: settledEvidence.allToolsProvenSettled,
          parkedCodeModeRun: settledEvidence.parkedCodeModeRun,
          intentionalTermination: settledEvidence.intentionalTermination,
        },
      },
      { config: params.config },
    );
  };
  const assistantSignal =
    attemptAssistant?.stopReason === "error"
      ? buildAssistantFailoverSignal(attemptAssistant)
      : undefined;
  const assistantFailure = assistantSignal
    ? classifyFailoverSignal(assistantSignal, {
        providerPlugin: runtime.providerRuntimeHandle?.plugin,
      })
    : null;
  const retryFailure = promptError
    ? resolveFailoverClassificationFromError(promptError, preparedRuntime.provider)
    : assistantFailure;
  const retryPolicy = retryFailure?.kind === "reason" ? retryFailure : undefined;
  const providerTransportFailed = attemptAssistant?.diagnostics?.some(
    (diagnostic) => diagnostic.type === "provider_transport_failure",
  );
  const failureReason = promptError
    ? failoverReasonFromClassification(retryFailure)
    : (retryPolicy?.reason ??
      (idleTimedOut || isDroppedProviderConnection(attemptAssistant) ? "timeout" : null));
  const allowSettledAsync =
    settledEvidence.allToolsProvenSettled &&
    attempt.itemLifecycle.activeCount === 0 &&
    (failureReason === "rate_limit" || failureReason === "billing" || failureReason === "auth");
  const toolsAllowContinuation = settledToolsAllowContinuation(
    attempt,
    settledEvidence,
    allowSettledAsync,
  );
  const settledTools = settledEvidence.allToolsProvenSettled && toolsAllowContinuation;
  const recoveryAssistant = currentAttemptCompletedAssistant ?? attemptAssistant;
  const emptyLengthStop = isEmptyLengthStop(recoveryAssistant, runtime.contextTokenBudget, attempt);
  const emptyLengthNeedsContinuation =
    emptyLengthStop &&
    (await resolveReplyAfterFailedModelStep(attempt, params.resolveReplyDelivery)) === "owed";
  if (emptyLengthStop) {
    runInput.laneController.throwIfAborted();
  }
  const outputLimitFailure = Boolean(
    recoveryAssistant &&
    (isResponsesOutputLimitToolCallError(recoveryAssistant) || emptyLengthNeedsContinuation),
  );
  // Raw model runs and prompt-less runs would replay the request without its history.
  const usesTranscript = params.modelRun !== true && params.promptMode !== "none";
  const canResumeStep =
    !runtime.pluginHarnessOwnsTransport &&
    !promptError &&
    canContinueSettledTranscript(attempt, settledEvidence, allowSettledAsync);
  const modelWentSilent =
    idleTimedOut &&
    !externalAbort &&
    !terminalState.signalOwnedInterruption &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution &&
    !isEmbeddedRunTimeoutFinal(attempt);
  const canRetryPrompt =
    !attempt.yieldDetected &&
    !attempt.clientToolCalls &&
    (!promptError || promptErrorSource === "prompt");
  const canContinueToolResults =
    !runtime.pluginHarnessOwnsTransport &&
    (!terminalInterrupted || modelWentSilent) &&
    canRetryPrompt &&
    toolsAllowContinuation;
  const canRecoverSettledToolResults =
    canContinueToolResults && settledEvidence.allToolsProvenSettled;
  const canContinueTranscript = usesTranscript && !externalAbort;
  const { signalOwnedInterruption } = terminalState;
  const assistantOverflowCandidate =
    recoveryAssistant?.stopReason === "error" || recoveryAssistant?.stopReason === "length"
      ? recoveryAssistant
      : undefined;
  const retry = ({
    authRetryPending = false,
    codexAppServerRecoveryRetries = input.codexAppServerRecoveryRetries,
    lastRetryFailoverReason = input.lastRetryFailoverReason,
    silentModel = false,
  }: {
    authRetryPending?: boolean;
    codexAppServerRecoveryRetries?: number;
    lastRetryFailoverReason?: FailoverReason | null;
    silentModel?: boolean;
  } = {}) => ({
    action: "retry" as const,
    authRetryPending,
    codexAppServerRecoveryRetries,
    lastRetryFailoverReason,
    silentModel,
  });
  const buildAttemptErrorMeta = () =>
    buildErrorAgentMeta({
      sessionId: sessionIdUsed,
      sessionFile: sessionPromptState.sessionFile,
      provider: preparedRuntime.provider,
      model: preparedRuntime.model.id,
      credentialSource: attempt.modelAttempt?.credentialSource,
      ...runtime.outerContextTokenMeta,
      usageAccumulator: input.usageAccumulator,
      lastRunPromptUsage: input.lastRunPromptUsage,
      currentAttemptAssistant,
    });
  if (
    input.unconsumedUserInput?.length &&
    canContinueTranscript &&
    !terminalInterrupted &&
    !promptError &&
    !attempt.yieldDetected &&
    !attempt.clientToolCalls
  ) {
    runInput.laneController.throwIfAborted();
    sessionPromptState.markOwnedTranscriptRetry();
    sessionPromptState.activateInternalPrompt(
      `${TRANSCRIPT_CONTINUATION_PROMPT}\n\nThe following user input arrived after your previous turn completed:\n${input.unconsumedUserInput.join("\n")}`,
    );
    return retry();
  }

  const completeBlocked = (
    errorKind: Parameters<typeof buildEmbeddedRunBlockedResult>[0]["errorKind"],
    errorMessage: string,
    text = errorMessage,
    finalPromptText?: string,
    providerFailure?: Parameters<typeof buildEmbeddedRunBlockedResult>[0]["providerFailure"],
  ) => {
    const replayInvalid = resolveReplayInvalidForAttempt();
    setTerminalLifecycleMeta({ replayInvalid, livenessState: "blocked" });
    return {
      action: "complete" as const,
      result: buildEmbeddedRunBlockedResult({
        text,
        errorKind,
        errorMessage,
        durationMs: Date.now() - runInput.startedAtMs,
        agentMeta: buildAttemptErrorMeta(),
        attempt,
        replayInvalid,
        finalPromptText,
        providerFailure,
      }),
    };
  };

  if (promptErrorSource === "hook:before_agent_run" && !terminalInterrupted) {
    recordRecoveryDecision("rejected", "hook_block");
    return completeBlocked("hook_block", formatErrorMessage(promptError));
  }
  if (attempt.lastToolError) {
    sessionPromptState.activePrompt.includeToolFailureInstruction = true;
  }
  const settledRunTools = input.contextRecoveryState.observeToolSettlement(
    currentAttemptReplaySafe && attempt.itemLifecycle.startedCount === 0 ? undefined : settledTools,
  );
  const currentAuthProfileId = runtime.lastProfileId ?? preparedRuntime.preferredProfileId;
  const currentAuthProfileIdSource =
    currentAuthProfileId && currentAuthProfileId === preparedRuntime.lockedProfileId
      ? "user"
      : runtime.lastProfileId
        ? "auto"
        : params.authProfileIdSource;
  const requestedSelection = await shouldSwitchToLiveModel({
    cfg: params.config,
    sessionPersistence: params.sessionPersistence,
    sessionKey: runInput.resolvedSessionKey,
    agentId: params.agentId,
    defaultProvider: preparedRuntime.provider,
    defaultModel: preparedRuntime.modelId,
    currentProvider: preparedRuntime.provider,
    currentModel: preparedRuntime.modelId,
    currentAgentRuntimeOverride: params.agentHarnessRuntimeOverride,
    currentAgentRuntime: runtime.agentHarness?.id,
    currentAuthProfileId,
    currentAuthProfileIdSource,
  });
  if (
    currentAttemptReplaySafe &&
    !signalOwnedInterruption &&
    requestedSelection &&
    canRestartForLiveSwitch
  ) {
    await clearLiveModelSwitchPending({
      cfg: params.config,
      sessionKey: runInput.resolvedSessionKey,
      agentId: params.agentId,
      defaultProvider: preparedRuntime.provider,
      defaultModel: preparedRuntime.modelId,
      expectedSelection: requestedSelection,
    });
    log.info(
      `live session model switch requested during active attempt for ${params.sessionId}: ` +
        `${preparedRuntime.provider}/${preparedRuntime.modelId} -> ${requestedSelection.provider}/${requestedSelection.model}`,
    );
    recordRecoveryDecision("accepted", "live_model_switch");
    throw new LiveSessionModelSwitchError(requestedSelection);
  }
  if (
    attemptAssistant?.itemConflictRecovery === "deferred" &&
    !input.contextRecoveryState.itemConflictRecoveryAttempted &&
    !terminalInterrupted &&
    !promptError &&
    isEmbeddedRunReplaySafe(normalizedAttempt.replayState, attempt) &&
    (await observeReplyDelivery(params.resolveReplyDelivery, 0, (error) =>
      log.warn(
        `reply delivery observation failed; retaining custody: ${formatErrorMessage(error)}`,
      ),
    )) === "missing"
  ) {
    input.contextRecoveryState.itemConflictRecoveryAttempted = true;
    recordRecoveryDecision("accepted", "item_conflict");
    return retry();
  }
  const assistantOverflowClassification =
    assistantOverflowCandidate === attemptAssistant
      ? assistantFailure
      : assistantOverflowCandidate?.stopReason === "error"
        ? classifyFailoverSignal(buildAssistantFailoverSignal(assistantOverflowCandidate), {
            providerPlugin: runtime.providerRuntimeHandle?.plugin,
          })
        : null;
  const compactionSelection = resolveCompactionLiveModelSelection({
    current: {
      provider: preparedRuntime.provider,
      model: preparedRuntime.modelId,
      authProfileId: runtime.lastProfileId,
      authProfileIdSource:
        runtime.lastProfileId && runtime.lastProfileId === preparedRuntime.lockedProfileId
          ? "user"
          : "auto",
    },
    requested: currentAttemptReplaySafe ? requestedSelection : undefined,
  });
  const commonRecoveryInput = {
    runInput,
    runParams: params,
    state: input.contextRecoveryState,
    contextEngine: input.contextEngine,
    contextTokenBudget: runtime.contextTokenBudget,
    genericCompactionRecoveryAllowed: preparedRuntime.genericCompactionRecoveryAllowed,
    attempt,
    runtimeAuthPlan: runtimePlan.auth,
    resolvedSessionKey: runInput.resolvedSessionKey,
    sessionAgentId: input.sessionAgentId,
    contextEngineAgentId: runInput.contextEngineAgentId,
    agentDir: runInput.agentDir,
    workspaceDir: runInput.workspaceDir,
    modelSelection: compactionSelection,
    harnessRuntime: runtime.agentHarness.id,
    thinkLevel: runtime.thinkLevel,
    resolveContextEnginePluginId: input.resolveContextEnginePluginId,
    buildRuntimeSettings: input.buildRuntimeSettings,
    ...compactionRuntime,
    getActiveSession: () => ({
      id: sessionPromptState.sessionId,
      file: sessionPromptState.sessionFile,
      target: sessionPromptState.sessionTarget,
    }),
    prepareCompactedTranscriptRetry: sessionPromptState.prepareCompactedTranscriptRetry,
    usageAccumulator: input.usageAccumulator,
  };
  const emitRetryStatus = async ({
    attempt: retryAttempt,
    maxRetries,
    delayMs,
    reason,
  }: {
    attempt: number;
    maxRetries: number;
    delayMs: number;
    reason:
      | FailoverReason
      | "output_limit"
      | typeof DEGENERATE_OUTPUT_ERROR_CODE
      | typeof REPETITIVE_OUTPUT_ERROR_CODE;
  }) => {
    const event = {
      stream: "run_status",
      data: {
        phase: "retrying",
        message:
          reason === "rate_limit"
            ? `Waiting for rate limit… ${Math.ceil(delayMs / 1_000)}s (attempt ${retryAttempt + 1}/${maxRetries + 1}).`
            : reason === "output_limit" ||
                reason === DEGENERATE_OUTPUT_ERROR_CODE ||
                reason === REPETITIVE_OUTPUT_ERROR_CODE
              ? `Retrying… ${retryAttempt + 1}/${maxRetries + 1}`
              : `Provider temporarily unavailable. Retrying in ${Math.ceil(delayMs / 1_000)}s (${retryAttempt}/${maxRetries}).`,
        retryAttempt,
        maxRetries,
        delayMs,
        retryAt: Date.now() + delayMs,
        attempt: retryAttempt + 1,
        maxAttempts: maxRetries + 1,
        reason,
      },
    };
    emitAgentEvent({ runId: params.runId, sessionKey: params.sessionKey, ...event });
    try {
      await params.onAgentEvent?.(event);
    } catch {
      log.warn("Retry status callback failed. Continuing recovery.");
    }
  };
  const handleSummaryFailure = async (failure: FailoverError) => {
    if (
      await preparedRuntime.maybeRefreshRuntimeAuthForAuthError(
        failure.message,
        input.runtimeAuthRetry,
      )
    ) {
      input.contextRecoveryState.handOffSummary({ retrying: true });
      return true;
    }
    const failedProfileId = runtime.lastProfileId;
    const profileFailureReason = failoverRetryController.resolveAuthProfileFailureReason(
      failure.reason,
      {
        providerStarted: true,
        transientRateLimit:
          failure.reason === "rate_limit" &&
          classifyRateLimitWindow(failure.message).kind === "short",
      },
    );
    const logFailoverDecision = createFailoverDecisionLogger({
      stage: "prompt",
      runId: params.runId,
      rawError: failure.rawError ?? failure.message,
      failoverReason: failure.reason,
      profileFailureReason,
      provider: preparedRuntime.provider,
      model: preparedRuntime.modelId,
      profileId: failedProfileId,
      fallbackConfigured: runInput.fallbackConfigured,
      aborted: false,
      retryCount: failoverRetryController.transientRetryCount,
    });
    const outcome = await rotateAuthProfileOrDecide({
      failover: failoverRetryController,
      preparedRuntime,
      failoverReason: failure.reason,
      resolveDecision: (profileRotated) =>
        resolveRunFailoverDecision({
          stage: "prompt",
          externalAbort: false,
          fallbackConfigured: runInput.fallbackConfigured,
          failoverCode: failure.code,
          failoverFailure: true,
          failoverReason: failure.reason,
          harnessOwnsTransport: runtime.pluginHarnessOwnsTransport,
          profileRotated,
        }),
      logFailoverDecision,
    }).catch((error: unknown) => {
      if (error instanceof FailoverError) {
        return { decision: { action: "fallback_model" as const }, rotated: false };
      }
      throw error;
    });
    if (outcome.rotated) {
      if (profileFailureReason) {
        await failoverRetryController
          .maybeMarkAuthProfileFailure({
            profileId: failedProfileId,
            reason: profileFailureReason,
            modelId: preparedRuntime.modelId,
            ...readErrorRetrySignal(failure.message, failure, failure.rawError ?? failure.message),
          })
          .catch((error: unknown) => {
            log.warn(`summary profile failure mark failed: ${String(error)}`);
          });
      }
      logFailoverDecision("rotate_profile", { profileRotationCount: 1 });
      input.contextRecoveryState.handOffSummary({ retrying: true });
      return false;
    }
    const fallbacksTried = outcome.decision.action === "fallback_model";
    const compacted = fallbacksTried && (await compactForEngineRequest(commonRecoveryInput));
    input.contextRecoveryState.handOffSummary(
      compacted ? undefined : { failed: failure },
      fallbacksTried && !compacted,
    );
    return false;
  };
  const emitWaitStatus = async (reason: "offline" | "silent", tellPerson?: boolean) => {
    const message = reason === "offline" ? "Waiting for network" : "Waiting for the AI service";
    const event = {
      stream: "run_status",
      data: { phase: "retrying", message, reason, ...(tellPerson ? { tellPerson } : {}) },
    };
    emitAgentEvent({ runId: params.runId, sessionKey: params.sessionKey, ...event });
    await params.onAgentEvent?.(event);
  };
  if (boundaryCompacted && !aborted && !signalOwnedInterruption) {
    const authRetryPending = attempt.boundarySummaryFailure
      ? await handleSummaryFailure(attempt.boundarySummaryFailure)
      : false;
    if (!attempt.boundarySummaryFailure && attempt.engineCompactionRequested) {
      await compactForEngineRequest(commonRecoveryInput);
    }
    sessionPromptState.markOwnedTranscriptRetry();
    sessionPromptState.continueFromCurrentTranscript({ transcript: attempt.messagesSnapshot });
    recordRecoveryDecision("accepted", "boundary_maintenance");
    return retry({ authRetryPending });
  }
  const stoppedOutputCode =
    recoveryAssistant?.errorCode === DEGENERATE_OUTPUT_ERROR_CODE &&
    !input.contextRecoveryState.degenerateOutputRetryAttempted
      ? DEGENERATE_OUTPUT_ERROR_CODE
      : recoveryAssistant?.errorCode === REPETITIVE_OUTPUT_ERROR_CODE &&
          preparedRuntime.continueAfterRepetition &&
          !input.contextRecoveryState.repetitiveOutputContinueAttempted
        ? REPETITIVE_OUTPUT_ERROR_CODE
        : undefined;
  let stoppedOutputDeclined: StoppedOutputDeclinedReason | undefined;
  if (!stoppedOutputCode) {
    const retryUsed =
      recoveryAssistant?.errorCode === DEGENERATE_OUTPUT_ERROR_CODE ||
      (recoveryAssistant?.errorCode === REPETITIVE_OUTPUT_ERROR_CODE &&
        preparedRuntime.continueAfterRepetition);
    stoppedOutputDeclined = retryUsed ? "stopped_output_retry_used" : undefined;
  } else if (params.retryTransientErrors === false || attempt.providerRetryMaxRetries === 0) {
    stoppedOutputDeclined = "retries_disabled";
  } else if (canContinueTranscript && !promptError && canRecoverSettledToolResults) {
    const reply = await resolveReplyAfterFailedModelStep(attempt, params.resolveReplyDelivery);
    if (reply === "owed") {
      runInput.laneController.throwIfAborted();
      if (stoppedOutputCode === DEGENERATE_OUTPUT_ERROR_CODE) {
        input.contextRecoveryState.degenerateOutputRetryAttempted = true;
      } else {
        input.contextRecoveryState.repetitiveOutputContinueAttempted = true;
      }
      sessionPromptState.markOwnedTranscriptRetry();
      sessionPromptState.continueFromCurrentTranscript({
        unsettledTail: true,
        transcript: attempt.messagesSnapshot,
        ...(stoppedOutputCode === REPETITIVE_OUTPUT_ERROR_CODE ? { afterRepetition: true } : {}),
      });
      await emitRetryStatus({
        attempt: 1,
        maxRetries: 1,
        delayMs: 0,
        reason: stoppedOutputCode,
      });
      recordRecoveryDecision("accepted", stoppedOutputCode);
      return retry();
    }
    stoppedOutputDeclined = `reply_${reply}`;
  }
  const runContext = getAgentRunContext(params.runId);
  const canFallback =
    runInput.fallbackConfigured &&
    runContext !== undefined &&
    (params.isFinalFallbackAttempt === false || (await params.modelWorkState?.offline) === true);
  if (
    settledRunTools &&
    !promptError &&
    attemptAssistant?.stopReason === "error" &&
    (failureReason === "rate_limit" || attempt.answerSegments?.length)
  ) {
    const stop = settledReplyStopReason(attempt, params.replyOperation);
    if (stop) {
      recordRecoveryDecision("rejected", stop);
      return { action: "proceed", settledToolContinuation: "finish" };
    }
  }
  const failoverRefusal =
    canFallback &&
    !promptError &&
    isFailoverProviderRefusal(resolveProviderRefusal(recoveryAssistant));
  const replaySafe = currentAttemptReplaySafe && attempt.replayMetadata.replaySafe;
  const providerFailureReason = promptError
    ? failureReason
    : (classifyAssistantFailoverReason(attemptAssistant, {
        providerOwner: runtime.providerRuntimeHandle?.plugin,
      }) ?? failureReason);
  const temporaryFailure = !modelWentSilent && isTemporaryProviderFailure(providerFailureReason);
  const commandStillRunning =
    canFallback &&
    (modelWentSilent || failoverRefusal || temporaryFailure) &&
    hasRunningCommandFromRun(params.runId);
  const canContinueSettledTools =
    settledRunTools &&
    canContinueTranscript &&
    canContinueToolResults &&
    attempt.itemLifecycle.activeCount === 0;
  const failedStepNeedsModel =
    failoverRefusal || (temporaryFailure && !replaySafe && canContinueSettledTools);
  const replyState =
    canFallback && !commandStillRunning && (failedStepNeedsModel || modelWentSilent)
      ? await resolveReplyAfterFailedModelStep(attempt, params.resolveReplyDelivery)
      : undefined;
  const stepCanMoveToNextModel =
    failedStepNeedsModel &&
    replyState === "owed" &&
    !attempt.toolMetas.some((entry) => entry.codeModeSuspended === true);
  const refusalHandoff = failoverRefusal && stepCanMoveToNextModel;
  const interruptedStepHandoff =
    (temporaryFailure && stepCanMoveToNextModel) ||
    (modelWentSilent && replyState !== undefined && replyState !== "delivered");
  const recoveryReason = outputLimitFailure ? "output_limit" : failureReason;
  const retryCode = promptError ? getFailoverErrorCode(promptError) : assistantSignal?.code;
  const retryMessage = promptError ? formatErrorMessage(promptError) : assistantSignal?.message;
  const silentModel = idleTimedOut || (recoveryReason === "timeout" && didModelStaySilent(attempt));
  const rejectedWithoutOutput =
    canResumeStep &&
    !outputLimitFailure &&
    attemptAssistant?.stopReason === "error" &&
    attemptAssistant.content.length === 0;
  const unsettledTail = !(
    rejectedWithoutOutput ||
    (modelWentSilent &&
      ((attemptAssistant?.stopReason === "toolUse" && settledEvidence.allToolsProvenSettled) ||
        !attemptAssistant?.content.some((part) => part.type !== "text" || part.text.trim())))
  );
  const terminalAssistantError = isTerminalAssistantError(attemptAssistant);
  const providerAnswered =
    inferSignalStatus(
      promptError ? describeFailoverError(promptError) : (assistantSignal ?? {}),
    ) !== undefined;
  if (
    !boundaryCompacted &&
    !externalAbort &&
    !signalOwnedInterruption &&
    !timedOutByRunBudget &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution &&
    (!terminalInterrupted ||
      (!runtime.pluginHarnessOwnsTransport &&
        (currentAttemptReplaySafe || (idleTimedOut && settledTools)))) &&
    canRetryPrompt &&
    !attempt.codexAppServerFailure &&
    !findCliTerminalStopError(promptError) &&
    !terminalAssistantError &&
    (!outputLimitFailure || (canResumeStep && usesTranscript && !terminalInterrupted)) &&
    recoveryReason &&
    (await failoverRetryController.maybeRetryTransient({
      reason: recoveryReason,
      rejectedWithoutOutput: rejectedWithoutOutput && usesTranscript,
      sameModelRetry: retryPolicy?.sameModelRetry,
      retryDelaysMs: retryPolicy?.retryDelaysMs,
      code: retryCode,
      message: retryMessage,
      retryAfterMs: promptError
        ? resolveRetryAfterMs(retryMessage, Date.now(), promptError)
        : assistantSignal?.retryAfterMs,
      maxRetryDelayMs: attempt.providerRetryMaxDelayMs,
      idleTimedOut: idleTimedOut || (silentModel && attempt.providerRetryMaxWindowMs === undefined),
      providerAnswered,
      failoverEligible:
        !(modelWentSilent && commandStillRunning) &&
        (currentAttemptReplaySafe || (interruptedStepHandoff && canContinueSettledTools)),
      connectionFailureReplaySafe:
        isConnectionFailureCode(retryCode) &&
        currentAttemptReplaySafe &&
        (Boolean(promptError) || providerTransportFailed === true) &&
        !providerAnswered &&
        isEmbeddedRunReplaySafe(normalizedAttempt.replayState, attempt),
      onRetry: emitRetryStatus,
      onWait: emitWaitStatus,
    }))
  ) {
    runInput.laneController.throwIfAborted();
    if (
      providerTransportFailed ||
      isTransientNetworkError(promptError ?? { code: retryCode, message: retryMessage })
    ) {
      await preparedRuntime.refreshTransportForConnectionError();
      runInput.laneController.throwIfAborted();
    }
    if (outputLimitFailure) {
      sessionPromptState.markOwnedTranscriptRetry();
      await sessionPromptState.settleOwnedTranscriptProjection(
        sessionPromptState.sessionTarget,
        params.abortSignal,
      );
      runInput.laneController.throwIfAborted();
      const terminalDetails = recoveryAssistant?.diagnostics?.find(
        (diagnostic) => diagnostic.type === "openai_responses_terminal",
      )?.details;
      const toolCallId = terminalDetails?.incompleteToolCallId;
      await sessionPromptState.withSessionWriterContext(() =>
        sessionPromptState.recordOutputLimitNotice(
          typeof toolCallId === "string" ? toolCallId : undefined,
        ),
      );
      runInput.laneController.throwIfAborted();
    }
    sessionPromptState.markOwnedTranscriptRetry();
    sessionPromptState.continueFromCurrentTranscript({
      messages: runtime.pluginHarnessOwnsTransport ? attempt.messagesSnapshot : undefined,
      unsettledTail,
      transcript: attempt.messagesSnapshot,
    });
    recordRecoveryDecision("accepted", "transient_retry");
    return outputLimitFailure
      ? retry()
      : retry({ lastRetryFailoverReason: failureReason, silentModel });
  }
  const preparedRuntimeSupersededRetries = input.preparedRuntimeSupersededRetries ?? 0;
  if (
    canRecoverSupersededPreparedRuntimeAttempt({
      terminal: attempt.terminal,
      reply: attempt,
      replyOperation: params.replyOperation,
      terminalInterrupted,
      signalOwnedInterruption,
      attemptAssistant,
      currentAttemptReplaySafe,
      allToolsProvenSettled: settledEvidence.allToolsProvenSettled,
      toolsAllowContinuation,
      activeItemCount: attempt.itemLifecycle.activeCount,
      pluginHarnessOwnsTransport: runtime.pluginHarnessOwnsTransport,
      yieldDetected: Boolean(attempt.yieldDetected),
      hasClientToolCalls: Boolean(attempt.clientToolCalls),
      hasCodexAppServerFailure: Boolean(attempt.codexAppServerFailure),
      modelRun: params.modelRun,
      promptMode: params.promptMode,
      supersededRetries: preparedRuntimeSupersededRetries,
    })
  ) {
    runInput.laneController.throwIfAborted();
    log.warn(
      `prepared model runtime publication superseded during attempt; refreshing runtime generation ` +
        `(${preparedRuntimeSupersededRetries + 1}/${MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES}) ` +
        `runId=${params.runId} sessionId=${params.sessionId}`,
    );
    recordRecoveryDecision("accepted", "prepared_runtime_refresh");
    return { action: "refresh_runtime" };
  }
  if (!currentAttemptReplaySafe && !canRecoverSettledToolResults) {
    recordRecoveryDecision("rejected", stoppedOutputDeclined ?? "replay_unsafe");
    return { action: "proceed" };
  }

  const overflowRecovery = await recoverEmbeddedRunOverflow({
    ...commonRecoveryInput,
    requestModel: preparedRuntime.model,
    aborted,
    signalOwnedInterruption,
    promptError,
    assistantErrorText:
      currentAttemptCompletedAssistant !== undefined
        ? assistantOverflowCandidate?.errorMessage
        : assistantErrorText,
    assistantOverflowCandidate: assistantOverflowCandidate
      ? { message: assistantOverflowCandidate, classification: assistantOverflowClassification }
      : undefined,
    attemptCompactionCount,
    prepareCurrentTranscriptRetry: sessionPromptState.continueFromCurrentTranscript,
    markOwnedTranscriptRetry: sessionPromptState.markOwnedTranscriptRetry,
  });
  if (overflowRecovery.action === "retry") {
    recordRecoveryDecision("accepted", "overflow_recovery");
    return retry();
  }
  if (overflowRecovery.action === "surface") {
    recordRecoveryDecision("rejected", "overflow_unrecoverable");
    if (runContext?.transcriptContinuation && (await params.modelWorkState?.offline)) {
      throw new FailoverError(overflowRecovery.errorText, {
        reason: "context_overflow",
        provider: preparedRuntime.provider,
        model: preparedRuntime.modelId,
      });
    }
    return completeBlocked(
      overflowRecovery.kind,
      overflowRecovery.errorText,
      overflowRecovery.userText,
      attempt.finalPromptText,
      overflowRecovery.loginFailure,
    );
  }
  let keepPromptFailureOnModel = false;
  const modelHandoff =
    refusalHandoff ||
    interruptedStepHandoff ||
    (canFallback && (failureReason === "rate_limit" || failureReason === "billing"));
  if (
    !replaySafe ||
    (modelHandoff && settledRunTools && canContinueTranscript && canContinueToolResults)
  ) {
    const canRepairCurrentStep =
      currentAttemptReplaySafe &&
      failureReason !== "rate_limit" &&
      (Boolean(promptError) || attemptAssistant?.stopReason === "error");
    const canRecoverRejection =
      modelHandoff ||
      (!promptError &&
        (failureReason === "auth" || failureReason === "billing") &&
        (canFallback || Boolean(runtime.lastProfileId || runtime.runtimeAuthState)));
    if (
      !(canRepairCurrentStep || canRecoverRejection) ||
      outputLimitFailure ||
      !canContinueSettledTools ||
      (canFallback && (modelWentSilent || temporaryFailure) && !interruptedStepHandoff) ||
      (terminalAssistantError && !refusalHandoff)
    ) {
      recordRecoveryDecision("rejected", stoppedOutputDeclined ?? "replay_unsafe");
      return { action: "proceed" };
    }
    const continuation = {
      unsettledTail,
      ...(sessionPromptState.activePrompt.includeToolFailureInstruction &&
      !turnHoldsToolFailureInstruction(
        attempt.messagesSnapshot,
        persistedUserTurnKey(params.userTurnTranscriptRecorder),
      )
        ? { includeToolFailureInstruction: true }
        : {}),
    };
    if (canFallback) {
      runContext.transcriptContinuation = continuation;
      input.onTranscriptContinuation(continuation);
    }
    if (refusalHandoff) {
      recordRecoveryDecision("accepted", "settled_tools_fallback");
      return { action: "proceed", providerRefusalHandoff: true };
    }
    const rotateProfile =
      canFallback &&
      failureReason === "rate_limit" &&
      rejectedWithoutOutput &&
      assistantSignal?.errorType === "usage_limit_reached" &&
      !hasSharedRateLimitEvidence(assistantSignal.message) &&
      !assistantSignal.details?.some(hasSharedRateLimitEvidence) &&
      !failoverRetryController.rateLimitProfileRotationExhausted();
    if (
      (failureReason !== "rate_limit" || Boolean(promptError) || rotateProfile) &&
      (!canRepairCurrentStep || !sessionPromptState.activePrompt.internal)
    ) {
      sessionPromptState.markOwnedTranscriptRetry();
      sessionPromptState.continueFromCurrentTranscript({
        ...continuation,
        transcript: attempt.messagesSnapshot,
      });
    }
    recordRecoveryDecision("accepted", "settled_tools_fallback");
    if (!promptError || (modelWentSilent && canFallback)) {
      return {
        action: "proceed",
        settledToolContinuation: rotateProfile
          ? "profile_then_model"
          : canFallback
            ? "model_fallback"
            : "same_model",
      };
    }
    keepPromptFailureOnModel = runInput.fallbackConfigured && !canFallback;
  }
  const promptFailed = promptError && promptErrorSource !== "compaction";
  if (promptFailed && attempt.codexAppServerFailure) {
    const recoveryRetry = resolveCodexAppServerRecoveryRetry({
      attempt,
      retryAvailable: input.codexAppServerRecoveryRetryAvailable,
    });
    if (recoveryRetry.retry) {
      runInput.laneController.throwIfAborted();
      sessionPromptState.suppressNextUserMessagePersistence = true;
      log.warn(
        `codex app-server replay-safe failure; retrying once failureKind=${attempt.codexAppServerFailure.kind} ` +
          `runId=${params.runId} sessionId=${params.sessionId}`,
      );
      recordRecoveryDecision("accepted", "harness_retry");
      return retry({ codexAppServerRecoveryRetries: input.codexAppServerRecoveryRetries + 1 });
    }
    if (!attempt.promptTimeoutOutcome && !isEmbeddedRunTimeoutFinal(attempt)) {
      recordRecoveryDecision("rejected", "harness_retry_unavailable");
      throw toErrorObject(promptError, "Prompt failed");
    }
  } else if (promptFailed && !terminalInterrupted) {
    const promptFailureOutcome = await handleEmbeddedPromptFailure({
      runInput: keepPromptFailureOnModel ? { ...runInput, fallbackConfigured: false } : runInput,
      preparedRuntime,
      normalizedAttempt,
      runtime,
      terminal,
      suspensionSessionId: sessionPromptState.sessionId ?? params.sessionId,
      runtimeAuthRetry: input.runtimeAuthRetry,
      buildErrorAgentMeta: buildAttemptErrorMeta,
      failover: failoverRetryController,
      rateLimitRetriesExhausted: failoverRetryController.rateLimitRetriesExhausted,
      getThinkLevel: () => preparedRuntime.snapshot().thinkLevel,
      traceAttempts: input.traceAttempts,
      previousRetryFailoverReason: input.lastRetryFailoverReason,
    }).catch((error: unknown) => {
      if (keepPromptFailureOnModel && error instanceof Error) {
        recordModelFallbackStop(error);
      }
      throw error;
    });
    if (promptFailureOutcome.action === "complete") {
      recordRecoveryDecision("rejected", "prompt_failure");
      return promptFailureOutcome;
    }
    preparedRuntime.setThinkLevel(promptFailureOutcome.thinkLevel, runtime);
    recordRecoveryDecision("accepted", "prompt_recovery");
    return retry(promptFailureOutcome);
  }
  recordRecoveryDecision("rejected", stoppedOutputDeclined ?? "no_recovery");
  return { action: "proceed" };
}
