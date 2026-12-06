import { isResponsesOutputLimitToolCallError } from "@openclaw/ai/diagnostics";
import { isContextOverflow } from "@openclaw/ai/internal/runtime";
import { isCompactionReplayCheckpoint } from "@openclaw/ai/transports";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { getAgentRunContext } from "../../../infra/agent-run-registry.js";
import { emitDiagnosticsTimelineEvent } from "../../../infra/diagnostics-timeline.js";
import { formatErrorMessage, toErrorObject } from "../../../infra/errors.js";
import { isTransientNetworkError } from "../../../infra/retryable-network-errors.js";
import { DEGENERATE_OUTPUT_ERROR_CODE } from "../../../llm/types.js";
import { isRetryableAssistantError, isTerminalAssistantError } from "../../../llm/utils/retry.js";
import { projectAgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { buildAssistantFailoverSignal } from "../../embedded-agent-helpers/assistant-message-failures.js";
import {
  findCliTerminalStopError,
  resolveFailoverClassificationFromError,
} from "../../failover-error.js";
import { failoverReasonFromClassification } from "../../failover/classification-rules.js";
import { classifyFailoverSignal } from "../../failover/classify.js";
import { getFailoverErrorCode } from "../../failover/error.js";
import { resolveRetryAfterMs } from "../../failover/retry-evidence.js";
import type { FailoverReason } from "../../failover/signal.js";
import { LiveSessionModelSwitchError } from "../../live-model-switch-error.js";
import { shouldSwitchToLiveModel, clearLiveModelSwitchPending } from "../../live-model-switch.js";
import {
  isPreparedModelRuntimePublicationSupersededAssistantError,
  isPreparedModelRuntimePublicationSupersededError,
} from "../../prepared-model-runtime.errors.js";
import { observeReplyDelivery } from "../../reply-completion.js";
import type { normalizeUsage } from "../../usage.js";
import { log } from "../logger.js";
import { isEmbeddedRunReplaySafe } from "../transcript-conflict.js";
import type { EmbeddedAgentRunResult, TraceAttempt } from "../types.js";
import type { createUsageAccumulator } from "../usage-accumulator.js";
import type { NormalizedEmbeddedRunAttempt } from "./attempt-normalization.js";
import { hasAsyncActivity, isCurrentAttemptReplaySafe } from "./attempt-terminal-evidence.js";
import { buildEmbeddedRunBlockedResult } from "./blocked-run-result.js";
import { resolveCodexAppServerRecoveryRetry } from "./codex-app-server-recovery.js";
import { resolveCompactionLiveModelSelection } from "./compaction-live-model-selection.js";
import type { createEmbeddedRunCompactionRuntime } from "./compaction-runtime.js";
import type { createEmbeddedRunContextRecoveryState } from "./context-recovery-state.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import type { createEmbeddedRunFailoverRetryController } from "./failover-retry-controller.js";
import { buildErrorAgentMeta } from "./helpers.js";
import {
  needsReplyAfterFailedModelStep,
  resolveSettledToolBatchEvidence,
} from "./incomplete-turn-recovery.js";
import { recoverEmbeddedRunOverflow } from "./overflow-context-recovery.js";
import { handleEmbeddedPromptFailure } from "./prompt-failure.js";
import type { prepareAndDispatchEmbeddedRunAttempt } from "./run-attempt-dispatch.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { createEmbeddedRunSessionPromptState } from "./session-prompt-state.js";
import { isEmbeddedRunTerminalInterrupted, isEmbeddedRunTimeoutFinal } from "./terminal-outcome.js";
import {
  MAX_TIMEOUT_COMPACTION_ATTEMPTS,
  recoverEmbeddedRunTimeout,
} from "./timeout-context-recovery.js";

type PreparedRuntime = Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;
type Dispatch = Awaited<ReturnType<typeof prepareAndDispatchEmbeddedRunAttempt>>;
type SessionPromptState = Awaited<ReturnType<typeof createEmbeddedRunSessionPromptState>>;
type FailoverRetryController = ReturnType<typeof createEmbeddedRunFailoverRetryController>;
type CompactionRuntime = ReturnType<typeof createEmbeddedRunCompactionRuntime>;

export const MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES = 2;

export async function recoverEmbeddedRunAttempt(input: {
  runInput: PreparedEmbeddedRunInput;
  preparedRuntime: PreparedRuntime;
  normalizedAttempt: NormalizedEmbeddedRunAttempt;
  runtimePlan: Dispatch["runtimePlan"];
  sessionPromptState: SessionPromptState;
  failoverRetryController: FailoverRetryController;
  compactionRuntime: CompactionRuntime;
  contextEngine: Parameters<typeof recoverEmbeddedRunTimeout>[0]["contextEngine"];
  contextRecoveryState: ReturnType<typeof createEmbeddedRunContextRecoveryState>;
  resolveContextEnginePluginId: Parameters<
    typeof recoverEmbeddedRunTimeout
  >[0]["resolveContextEnginePluginId"];
  buildRuntimeSettings: Parameters<typeof recoverEmbeddedRunTimeout>[0]["buildRuntimeSettings"];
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
      thinkLevel: ReturnType<PreparedRuntime["snapshot"]>["thinkLevel"];
    }
  | {
      action: "proceed";
      /** Hand the settled turn to the next model fallback, which continues its transcript. */
      transcriptContinuationFallback?: { unsettledTail: boolean };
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
  const runtime = preparedRuntime.snapshot();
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
    timedOut,
    timedOutDuringCompaction,
    timedOutDuringToolExecution,
    timedOutByRunBudget,
    idleTimedOut,
  } = terminal;
  const terminalInterrupted = isEmbeddedRunTerminalInterrupted(terminalState.outcome);
  const currentAttemptReplaySafe = isCurrentAttemptReplaySafe(attempt);
  const midTurnPrecheck =
    promptErrorSource === "precheck" && attempt.preflightRecovery?.source === "mid-turn";
  const settledEvidence = resolveSettledToolBatchEvidence(attempt, { midTurn: midTurnPrecheck });
  // The context-pressure owner stops for maintenance only at a boundary it proved
  // continuable, and maintenance always continues the turn.
  const boundaryMaintenance =
    promptErrorSource === "precheck" && attempt.preflightRecovery?.pressure === "maintenance";
  // Project decisions at their existing return points; diagnostics never decide
  // replay safety or imply that recorded tool results prove settled side effects.
  const recordRecoveryDecision = (
    decision: "accepted" | "rejected",
    reason:
      | "hook_block"
      | "live_model_switch"
      | "timeout_recovery"
      | "transient_retry"
      | "degenerate_output"
      | "item_conflict"
      | "replay_unsafe"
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
  const asyncActivity = hasAsyncActivity(attempt.toolMetas);
  const toolsAllowContinuation =
    !settledEvidence.intentionalTermination &&
    !asyncActivity &&
    !attempt.didSendDeterministicApprovalPrompt;
  // Embedded settings disable session retries; this owner must resume output limits.
  const recoveryAssistant = currentAttemptCompletedAssistant ?? attemptAssistant;
  // A bodyless length stop can interrupt unfinished work after a tool returned.
  // Resume its transcript before considering the terminal, tool-free finalizer.
  const emptyLengthStop =
    recoveryAssistant?.stopReason === "length" &&
    !isCompactionReplayCheckpoint(recoveryAssistant.providerReplay) &&
    recoveryAssistant.content.length === 0 &&
    !isContextOverflow(recoveryAssistant, runtime.contextTokenBudget) &&
    !attempt.lastToolError;
  const emptyLengthNeedsContinuation =
    emptyLengthStop && (await needsReplyAfterFailedModelStep(attempt, params.resolveReplyDelivery));
  if (emptyLengthStop) {
    runInput.laneController.throwIfAborted();
  }
  const outputLimitFailure = Boolean(
    recoveryAssistant &&
    (isResponsesOutputLimitToolCallError(recoveryAssistant) || emptyLengthNeedsContinuation),
  );
  const canContinueOutputLimit =
    // These modes omit history; their continuation would replay the same request.
    params.modelRun !== true &&
    params.promptMode !== "none" &&
    !runtime.pluginHarnessOwnsTransport &&
    !terminalInterrupted &&
    !promptError &&
    (currentAttemptReplaySafe || settledEvidence.allToolsProvenSettled) &&
    attempt.itemLifecycle.activeCount === 0 &&
    toolsAllowContinuation;
  // A model idle timeout after settled tools can resume their recorded results.
  // Side effects still forbid replaying the original prompt or switching models.
  const canContinueSettledIdleTimeout =
    idleTimedOut && settledEvidence.allToolsProvenSettled && toolsAllowContinuation;
  // Mid-turn overflow continues from the persisted tool results and never
  // replays the assistant call. Generic tools must still be fully settled; only
  // a batch whose exec result parked a Code Mode run (producer-recorded) may
  // continue with lifecycle items active — the nested call stays owned by the
  // code-mode run registry and resumes through `wait`, exactly as across turns.
  const midTurnBatchSettled =
    settledEvidence.allToolsProvenSettled || settledEvidence.parkedCodeModeRun;
  const canContinueSettledMidTurnOverflow =
    midTurnPrecheck && midTurnBatchSettled && !asyncActivity;
  // A provider can reject the next prompt after writes have settled. Compact
  // their recorded results under this owner without replaying the original task.
  const canContinueToolResults =
    !runtime.pluginHarnessOwnsTransport &&
    !terminalInterrupted &&
    (!promptError || promptErrorSource === "prompt") &&
    toolsAllowContinuation &&
    !attempt.yieldDetected &&
    !attempt.clientToolCalls;
  const canRecoverSettledToolResults =
    canContinueToolResults && settledEvidence.allToolsProvenSettled;
  const { signalOwnedInterruption } = terminalState;
  const assistantOverflowCandidate =
    recoveryAssistant?.stopReason === "error" || recoveryAssistant?.stopReason === "length"
      ? recoveryAssistant
      : undefined;
  const retry = (updates?: {
    authRetryPending?: boolean;
    codexAppServerRecoveryRetries?: number;
    lastRetryFailoverReason?: FailoverReason | null;
    thinkLevel?: typeof runtime.thinkLevel;
  }) => ({
    action: "retry" as const,
    authRetryPending: updates?.authRetryPending ?? false,
    codexAppServerRecoveryRetries:
      updates?.codexAppServerRecoveryRetries ?? input.codexAppServerRecoveryRetries,
    lastRetryFailoverReason:
      updates?.lastRetryFailoverReason === undefined
        ? input.lastRetryFailoverReason
        : updates.lastRetryFailoverReason,
    // Native V3 owns both explicit intent and omission across all retry paths.
    thinkLevel:
      runtime.thinking.kind === "native"
        ? runtime.thinkLevel
        : (updates?.thinkLevel ?? runtime.thinkLevel),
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

  const completeBlocked = (
    errorKind: Parameters<typeof buildEmbeddedRunBlockedResult>[0]["errorKind"],
    errorMessage: string,
    text = errorMessage,
    finalPromptText?: string,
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
      }),
    };
  };

  if (promptErrorSource === "hook:before_agent_run" && !terminalInterrupted) {
    recordRecoveryDecision("rejected", "hook_block");
    return completeBlocked("hook_block", formatErrorMessage(promptError));
  }
  // A tool-free retry has no new settlement evidence. It neither erases a
  // proven batch nor makes an earlier unproven effect safe to hand off.
  const settledRunTools = input.contextRecoveryState.observeToolSettlement(
    currentAttemptReplaySafe && attempt.itemLifecycle.startedCount === 0
      ? undefined
      : settledEvidence.allToolsProvenSettled && toolsAllowContinuation,
  );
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
    currentAuthProfileId: preparedRuntime.preferredProfileId,
    currentAuthProfileIdSource: params.authProfileIdSource,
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
    // The transport saved the repair; execution and delivery owners must both allow replay.
    input.contextRecoveryState.itemConflictRecoveryAttempted = true;
    recordRecoveryDecision("accepted", "item_conflict");
    return retry();
  }
  const assistantSignal =
    attemptAssistant?.stopReason === "error"
      ? buildAssistantFailoverSignal(attemptAssistant)
      : undefined;
  const assistantFailure = assistantSignal
    ? classifyFailoverSignal(assistantSignal, {
        providerPlugin: runtime.providerRuntimeHandle?.plugin,
      })
    : null;
  const assistantOverflowClassification =
    assistantOverflowCandidate === attemptAssistant
      ? assistantFailure
      : assistantOverflowCandidate?.stopReason === "error"
        ? classifyFailoverSignal(buildAssistantFailoverSignal(assistantOverflowCandidate), {
            providerPlugin: runtime.providerRuntimeHandle?.plugin,
          })
        : null;
  const retryFailure = promptError
    ? resolveFailoverClassificationFromError(promptError, preparedRuntime.provider)
    : assistantFailure;
  const providerTransportFailed = attemptAssistant?.diagnostics?.some(
    (diagnostic) => diagnostic.type === "provider_transport_failure",
  );
  const failureReason = promptError
    ? failoverReasonFromClassification(retryFailure)
    : assistantFailure?.kind === "reason"
      ? assistantFailure.reason
      : idleTimedOut ||
          (attemptAssistant &&
            isRetryableAssistantError(attemptAssistant) &&
            providerTransportFailed)
        ? "timeout"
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
    reason: FailoverReason | "output_limit" | typeof DEGENERATE_OUTPUT_ERROR_CODE;
  }) => {
    const event = {
      stream: "run_status",
      data: {
        phase: "retrying",
        message:
          reason === "rate_limit"
            ? `Waiting for rate limit… ${Math.ceil(delayMs / 1_000)}s (attempt ${retryAttempt + 1}/${maxRetries + 1}).`
            : reason === "output_limit" || reason === DEGENERATE_OUTPUT_ERROR_CODE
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
    await params.onAgentEvent?.(event);
  };
  if (
    (currentAttemptReplaySafe || canContinueSettledMidTurnOverflow) &&
    (await recoverEmbeddedRunTimeout({
      ...commonRecoveryInput,
      timedOut,
      signalOwnedInterruption,
      timedOutDuringCompaction,
      timedOutDuringToolExecution,
      timedOutByRunBudget,
      lastRunPromptUsage: input.lastRunPromptUsage,
    }))
  ) {
    recordRecoveryDecision("accepted", "timeout_recovery");
    await emitRetryStatus({
      attempt: input.contextRecoveryState.timeoutCompactionAttempts,
      maxRetries: MAX_TIMEOUT_COMPACTION_ATTEMPTS,
      delayMs: 0,
      reason: "timeout",
    });
    return retry();
  }
  // The failed call never ran. Resume from the settled batch, not the original
  // prompt, so a new model response can finish the task without repeating tools.
  if (
    recoveryAssistant?.errorCode === DEGENERATE_OUTPUT_ERROR_CODE &&
    !input.contextRecoveryState.degenerateOutputRetryAttempted &&
    params.retryTransientErrors !== false &&
    attempt.providerRetryMaxRetries !== 0 &&
    params.modelRun !== true &&
    params.promptMode !== "none" &&
    !promptError &&
    !externalAbort &&
    !signalOwnedInterruption &&
    canRecoverSettledToolResults &&
    (await needsReplyAfterFailedModelStep(attempt, params.resolveReplyDelivery))
  ) {
    runInput.laneController.throwIfAborted();
    input.contextRecoveryState.degenerateOutputRetryAttempted = true;
    sessionPromptState.markOwnedTranscriptRetry();
    sessionPromptState.continueFromCurrentTranscript({
      unsettledTail: true,
      includeToolFailureInstruction: Boolean(attempt.lastToolError),
    });
    await emitRetryStatus({
      attempt: 1,
      maxRetries: 1,
      delayMs: 0,
      reason: DEGENERATE_OUTPUT_ERROR_CODE,
    });
    recordRecoveryDecision("accepted", "degenerate_output");
    return retry();
  }
  const recoveryReason = outputLimitFailure ? "output_limit" : failureReason;
  const retryCode = promptError ? getFailoverErrorCode(promptError) : assistantSignal?.code;
  const retryMessage = promptError ? formatErrorMessage(promptError) : assistantSignal?.message;
  // A provider rejection that streamed nothing changed no transcript state after
  // settled tools, so the same user turn can be resent instead of continued.
  // Native harness threads take every prompt as a new turn and keep continuing.
  const rejectedWithoutOutput =
    !runtime.pluginHarnessOwnsTransport &&
    !promptError &&
    !outputLimitFailure &&
    attemptAssistant?.stopReason === "error" &&
    attemptAssistant.content.length === 0 &&
    (currentAttemptReplaySafe || settledEvidence.allToolsProvenSettled) &&
    attempt.itemLifecycle.activeCount === 0 &&
    toolsAllowContinuation;
  // The finished attempt has released its tools. Continue its transcript, including
  // partial output and uncertain effects; never resubmit the original user request.
  if (
    !boundaryMaintenance &&
    !externalAbort &&
    !terminalState.signalOwnedInterruption &&
    !timedOutByRunBudget &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution &&
    (!terminalInterrupted ||
      (!runtime.pluginHarnessOwnsTransport &&
        (currentAttemptReplaySafe || canContinueSettledIdleTimeout))) &&
    !attempt.yieldDetected &&
    !attempt.clientToolCalls &&
    !attempt.codexAppServerFailure &&
    !findCliTerminalStopError(promptError) &&
    (!promptError || promptErrorSource === "prompt") &&
    !isTerminalAssistantError(attemptAssistant) &&
    (!outputLimitFailure || canContinueOutputLimit) &&
    recoveryReason &&
    (await failoverRetryController.maybeRetryTransient({
      reason: recoveryReason,
      sameModelRetry: retryFailure?.kind === "reason" ? retryFailure.sameModelRetry : undefined,
      code: retryCode,
      message: retryMessage,
      retryAfterMs: promptError
        ? resolveRetryAfterMs(formatErrorMessage(promptError), Date.now(), promptError)
        : assistantSignal?.retryAfterMs,
      maxRetryDelayMs: attempt.providerRetryMaxDelayMs,
      // This attempt cannot be replayed unless its tools are replay-safe.
      failoverEligible: currentAttemptReplaySafe,
      onRetry: emitRetryStatus,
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
      includeToolFailureInstruction: Boolean(attempt.lastToolError),
      // Native snapshots contain only this attempt; embedded retries reload their full transcript.
      // Accumulating embedded snapshots retains another history on every provider rejection.
      messages: runtime.pluginHarnessOwnsTransport ? attempt.messagesSnapshot : undefined,
      unsettledTail: !rejectedWithoutOutput,
    });
    recordRecoveryDecision("accepted", "transient_retry");
    return retry({
      lastRetryFailoverReason: outputLimitFailure ? input.lastRetryFailoverReason : failureReason,
    });
  }
  const supersededPreparedRuntime = promptError
    ? isPreparedModelRuntimePublicationSupersededError(promptError)
    : isPreparedModelRuntimePublicationSupersededAssistantError(attemptAssistant);
  const preparedRuntimeSupersededRetries = input.preparedRuntimeSupersededRetries ?? 0;
  // A concurrent plugin/runtime reload can supersede the run's prepared model runtime
  // mid-turn. Release this generation and re-acquire the published one rather than
  // aborting a settled turn as replay-unsafe.
  if (
    supersededPreparedRuntime &&
    preparedRuntimeSupersededRetries < MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES &&
    !boundaryMaintenance &&
    !externalAbort &&
    !terminalState.signalOwnedInterruption &&
    !terminalInterrupted &&
    !timedOutByRunBudget &&
    !timedOutDuringCompaction &&
    !timedOutDuringToolExecution &&
    !runtime.pluginHarnessOwnsTransport &&
    !attempt.yieldDetected &&
    !attempt.clientToolCalls &&
    !attempt.codexAppServerFailure &&
    !findCliTerminalStopError(promptError) &&
    (!promptError || promptErrorSource === "prompt" || promptErrorSource === "precheck") &&
    !isTerminalAssistantError(attemptAssistant) &&
    attempt.itemLifecycle.activeCount === 0 &&
    toolsAllowContinuation &&
    (currentAttemptReplaySafe ||
      (settledEvidence.allToolsProvenSettled &&
        params.modelRun !== true &&
        params.promptMode !== "none"))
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
  if (
    !boundaryMaintenance &&
    !currentAttemptReplaySafe &&
    !canContinueSettledMidTurnOverflow &&
    !canRecoverSettledToolResults
  ) {
    recordRecoveryDecision("rejected", "replay_unsafe");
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
    // A provider outage during recovery compaction gets the same bounded backoff as a
    // failed model request; the retried attempt rechecks the budget and compacts again.
    retryTransientCompactionFailure: (failure) =>
      failoverRetryController.maybeRetryTransient({
        ...failure,
        maxRetryDelayMs: attempt.providerRetryMaxDelayMs,
        failoverEligible: currentAttemptReplaySafe,
        onRetry: emitRetryStatus,
      }),
  });
  if (overflowRecovery.action === "retry") {
    recordRecoveryDecision(
      "accepted",
      boundaryMaintenance ? "boundary_maintenance" : "overflow_recovery",
    );
    return retry();
  }
  if (overflowRecovery.action === "surface") {
    recordRecoveryDecision("rejected", "overflow_unrecoverable");
    return completeBlocked(
      overflowRecovery.kind,
      overflowRecovery.errorText,
      overflowRecovery.userText,
      attempt.finalPromptText,
    );
  }
  // Profile rotation and original-prompt replay still require replay-safe evidence.
  if (
    !currentAttemptReplaySafe ||
    (failureReason === "rate_limit" && !attempt.replayMetadata.replaySafe)
  ) {
    // A rate limit the same model cannot wait out may still move a settled turn to
    // the next configured model. That candidate continues this transcript with the
    // recorded tool results; it never resends the request or reruns the tools.
    if (
      failureReason === "rate_limit" &&
      !promptError &&
      !outputLimitFailure &&
      settledRunTools &&
      canContinueToolResults &&
      !signalOwnedInterruption &&
      !externalAbort &&
      attempt.itemLifecycle.activeCount === 0 &&
      !isTerminalAssistantError(attemptAssistant) &&
      // These modes omit history; their continuation would replay the same request.
      params.modelRun !== true &&
      params.promptMode !== "none" &&
      runInput.fallbackConfigured &&
      params.isFinalFallbackAttempt === false &&
      // Later candidates read the continuation from this run's registered context.
      getAgentRunContext(params.runId) !== undefined
    ) {
      recordRecoveryDecision("accepted", "settled_tools_fallback");
      return {
        action: "proceed",
        transcriptContinuationFallback: { unsettledTail: !rejectedWithoutOutput },
      };
    }
    recordRecoveryDecision("rejected", "replay_unsafe");
    return { action: "proceed" };
  }
  const hasCodexAppServerTimeoutOutcome = Boolean(
    attempt.codexAppServerFailure &&
    (attempt.promptTimeoutOutcome || isEmbeddedRunTimeoutFinal(attempt)),
  );
  if (promptError && promptErrorSource !== "compaction" && attempt.codexAppServerFailure) {
    const recoveryRetry = resolveCodexAppServerRecoveryRetry({
      attempt,
      retryAvailable: input.codexAppServerRecoveryRetryAvailable,
    });
    if (recoveryRetry.retry) {
      runInput.laneController.throwIfAborted();
      sessionPromptState.suppressNextUserMessagePersistence = true;
      log.warn(
        `codex app-server replay-safe failure; retrying once failureKind=${attempt.codexAppServerFailure?.kind} ` +
          `runId=${params.runId} sessionId=${params.sessionId}`,
      );
      recordRecoveryDecision("accepted", "harness_retry");
      return retry({ codexAppServerRecoveryRetries: input.codexAppServerRecoveryRetries + 1 });
    }
    if (!hasCodexAppServerTimeoutOutcome) {
      recordRecoveryDecision("rejected", "harness_retry_unavailable");
      throw toErrorObject(promptError, "Prompt failed");
    }
  }
  if (
    promptError &&
    !terminalInterrupted &&
    promptErrorSource !== "compaction" &&
    !hasCodexAppServerTimeoutOutcome
  ) {
    const promptFailureOutcome = await handleEmbeddedPromptFailure({
      runInput,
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
    });
    if (promptFailureOutcome.action === "complete") {
      recordRecoveryDecision("rejected", "prompt_failure");
      return { action: "complete", result: promptFailureOutcome.result };
    }
    preparedRuntime.setThinkLevel(promptFailureOutcome.thinkLevel);
    recordRecoveryDecision("accepted", "prompt_recovery");
    return retry({
      authRetryPending: promptFailureOutcome.authRetryPending,
      lastRetryFailoverReason: promptFailureOutcome.lastRetryFailoverReason,
      thinkLevel: promptFailureOutcome.thinkLevel,
    });
  }
  recordRecoveryDecision("rejected", "no_recovery");
  return { action: "proceed" };
}
