import { OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST } from "../../context-engine/host-compat.js";
import { resolveContextEngineOwnerPluginId } from "../../context-engine/registry.js";
import { buildContextEngineRuntimeSettings } from "../../context-engine/runtime-settings.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { withProviderRateLimitRetryDeadline } from "../../llm/provider-rate-limit.js";
import { withClaimingHookAdmission } from "../../plugins/hook-claim-admission.js";
import { projectMemoryBudgetForRun } from "../../plugins/project-memory-budget.js";
import {
  createInactiveAdmittedRunError,
  getAdmittedRunDelegatedAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../admitted-run-context.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { resolveSessionAgentIds } from "../agent-scope.js";
import { extractEmbeddedAssistantText } from "../embedded-agent-utils.js";
import { isStrictAgenticExecutionContractActive } from "../execution-contract.js";
import type { FailoverReason } from "../failover/signal.js";
import { runWithAgentHarnessUserInputContinuation } from "../harness/user-input-continuation.js";
import { ConversationScribeWork } from "../knowledge-conversation-scribe.js";
import { assertModelFallbackTranscriptContinuable } from "../model-fallback-transcript-continuation.js";
import { readCapturedPreparedModelRuntimeCatalog } from "../prepared-model-runtime.capture.js";
import { PreparedModelRuntimeSupersededBeforeRequestError } from "../prepared-model-runtime.errors.js";
import { resolveAgentTimeoutMs } from "../timeout.js";
import {
  persistedUserTurnKey,
  turnHoldsToolFailureInstruction,
} from "../tool-outcome-instructions.js";
import type { ToolOutcomeObservation } from "../tool-outcome-observation.js";
import { normalizeUsage } from "../usage.js";
import { resolveSourceReplyDelivery } from "./delivery-evidence.js";
import { log } from "./logger.js";
import type { EmbeddedPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import { createEmbeddedRunReplayState, replayMetadataFromState } from "./replay-state.js";
import { handleEmbeddedAssistantFailure } from "./run/assistant-failure.js";
import { normalizeEmbeddedRunAttempt } from "./run/attempt-normalization.js";
import { recoverEmbeddedRunAttempt } from "./run/attempt-recovery.js";
import { createAttemptCarryover } from "./run/attempt-result.js";
import { resolveCurrentAttemptAssistant } from "./run/attempt-terminal-evidence.js";
import { hasCodexAppServerRecoveryRetryBudget } from "./run/codex-app-server-recovery.js";
import { createEmbeddedRunCompactionRuntime } from "./run/compaction-runtime.js";
import { admitEmbeddedContextEngine } from "./run/context-engine-admission.js";
import { createEmbeddedRunContextRecoveryState } from "./run/context-recovery-state.js";
import type { PreparedEmbeddedRunInput } from "./run/execution-context.js";
import { resolveRunFailoverDecision } from "./run/failover-policy.js";
import { createEmbeddedRunFailoverRetryController } from "./run/failover-retry-controller.js";
import {
  buildErrorAgentMeta,
  resolveMaxRunRetryIterations,
  resolveReportedModelRef,
} from "./run/helpers.js";
import { createEmbeddedRunPermissionChanges } from "./run/permission-change.js";
import { measureEmbeddedAgentPreparation } from "./run/preparation-timing.js";
import { createProviderReviewRun } from "./run/provider-review-run.js";
import {
  beginRunAttempt,
  createRunRetryBudget,
  isRunRetryBudgetExhausted,
  recordRunModelProgress,
  recordRunRetry,
} from "./run/retry-budget.js";
import { handleRetryLimitExhaustion } from "./run/retry-limit.js";
import { prepareAndDispatchEmbeddedRunAttempt } from "./run/run-attempt-dispatch.js";
import { settleEmbeddedRun } from "./run/run-settlement.js";
import { prepareEmbeddedRunRuntime } from "./run/runtime.js";
import { createEmbeddedRunSessionPromptState } from "./run/session-prompt-state.js";
import {
  prepareTerminalWithSettledTurnFinalization,
  requestSettledTurnFinalizationContext,
} from "./run/settled-turn-finalization.js";
import { MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES } from "./run/superseded-runtime-recovery.js";
import {
  resolveEmbeddedRunAttemptTerminalState,
  yieldSilentTurnToOwedResult,
} from "./run/terminal-outcome.js";
import { resolveEmbeddedRunTerminal } from "./run/terminal-resolution.js";
import { createEmbeddedRunTerminalRetryState } from "./run/terminal-retry-state.js";
import { resolveEmbeddedRunTerminalTimeout } from "./run/terminal-timeout.js";
import { createTerminalToolPresentationTracker } from "./run/terminal-tool-presentation.js";
import { createAgentTurnTaintState } from "./run/turn-taint-state.js";
import type { EmbeddedAgentRunResult, TraceAttempt } from "./types.js";
import { createUsageAccumulator } from "./usage-accumulator.js";

const TEXT_TOOL_CALL_LITERAL_INTENT_SYSTEM_PROMPT =
  "Classify whether the user's request explicitly asked for a tool call as literal text or an example without executing it. Reply with exactly one word: LITERAL or EXECUTE. Reply LITERAL only if the user asked for the tool call text itself and did not ask to run the tool. Otherwise reply EXECUTE.";

export async function runPreparedEmbeddedLoop(
  refresh: EmbeddedPluginRuntimeRefresh,
  input: PreparedEmbeddedRunInput,
): Promise<EmbeddedAgentRunResult> {
  let { runParams: params, provider, modelId, preReplyGeneration } = input;
  const {
    hookRunner,
    hookContext: hookCtx,
    fallbackConfigured,
    resolvedSessionKey,
    startedAtMs: started,
    startupStages,
    lifecycleGeneration,
  } = input;
  const { notifyExecutionPhase } = input.progressController;
  let startupStagesEmitted = false;
  const preparedRuntime = await measureEmbeddedAgentPreparation(
    "runtime",
    () =>
      prepareEmbeddedRunRuntime({
        ...input,
        rateLimitRotation: refresh.providerRetries.rateLimitRotation,
        assertCurrent: input.laneController.throwIfAborted,
        getAuthDeadline: input.laneController.getExecutionDeadline,
        hookContext: preReplyGeneration?.assertCurrent
          ? withClaimingHookAdmission(
              { ...hookCtx },
              { assertCurrent: preReplyGeneration?.assertCurrent },
            )
          : hookCtx,
        markStartupStage: (stage) => startupStages.mark(stage),
        notifyExecutionPhase,
      }),
    { config: params.config },
  );
  await using _ = {
    [Symbol.asyncDispose]: () => preparedRuntime.releaseTransport(),
  };
  const abortSignal = input.laneController.abortSignal;
  params = { ...params, admittedRunContext: preparedRuntime.admittedRunContext, abortSignal };
  const accountingAuthority = getAdmittedRunDelegatedAuthority(preparedRuntime.admittedRunContext);
  const assertAdmittedActive = resolveAdmittedRunActiveAssertion(
    preparedRuntime.admittedRunContext,
    abortSignal,
  );
  const runContext = getAgentRunContext(params.runId);
  const work = params.modelWorkState ?? refresh.providerRetries;
  const admittedRunInput: PreparedEmbeddedRunInput = {
    ...input,
    runParams: params,
    toolRepeatRecovery: (work.toolRepeatRecovery ??= { recoveriesUsed: 0 }),
    modelCallSequence: runContext?.modelCallSequence ?? { value: 0 },
    projectMemoryBudget: projectMemoryBudgetForRun(runContext),
  };
  ({ provider, modelId } = preparedRuntime);
  const { model, profileCandidates, pluginHarnessOwnsAuthBootstrap, getApiKeyInfo } =
    preparedRuntime;
  const initialHarness = preparedRuntime.snapshot().agentHarness;
  if (preparedRuntime.snapshot().pluginHarnessOwnsTransport) {
    assertModelFallbackTranscriptContinuable(params.runId, `${initialHarness.id} harness`);
  }
  const transcriptContinuation = runContext?.transcriptContinuation;
  const traceAttempts: TraceAttempt[] = [];
  const resolveRuntimeFallbackReason = (): string | null =>
    traceAttempts.findLast(
      (attempt) => attempt.result === "fallback_model" && typeof attempt.reason === "string",
    )?.reason ??
    (params.modelRoutingProvenance?.stage === "fallback"
      ? (params.modelRoutingProvenance.fallbackReason ?? null)
      : null);
  const { sessionKey, config, agentId } = params;
  const { sessionAgentId } = resolveSessionAgentIds({ sessionKey, config, agentId });
  const strictAgenticActive = isStrictAgenticExecutionContractActive({
    config: params.config,
    sessionKey: params.sessionKey,
    agentId: params.agentId,
    provider,
    modelId,
  });
  const executionContract = strictAgenticActive ? "strict-agentic" : "default";

  const runRetryBudget = createRunRetryBudget(
    resolveMaxRunRetryIterations(profileCandidates.length),
  );
  const contextRecoveryState = createEmbeddedRunContextRecoveryState(
    transcriptContinuation ? true : undefined,
  );
  let bootstrapPromptWarningSignaturesSeen =
    params.bootstrapPromptWarningSignaturesSeen ??
    (params.bootstrapPromptWarningSignature ? [params.bootstrapPromptWarningSignature] : []);
  const usageAccumulator = createUsageAccumulator();
  let lastRunPromptUsage: ReturnType<typeof normalizeUsage> | undefined;
  let overloadProfileRotations = 0;
  const terminalRetryState = createEmbeddedRunTerminalRetryState(
    params.toolBindings?.knowledge_scribe,
  );
  if (
    terminalRetryState.completionCheck &&
    params.toolBindings?.knowledge_scribe === "conversations" &&
    sessionKey
  ) {
    work.conversationScribe ??= ConversationScribeWork.fromPrompt(
      sessionKey,
      params.pluginRuntimeRefreshUserPrompt ?? params.prompt,
      config?.agents?.defaults?.userTimezone,
      undefined,
      typeof params.toolBindings?.knowledge_scribe_started_at === "number"
        ? params.toolBindings.knowledge_scribe_started_at
        : undefined,
    );
    work.conversationScribe?.resumeAfterRefresh();
    terminalRetryState.completionCheck.conversationScribe = work.conversationScribe;
  }
  const terminalToolPresentation = createTerminalToolPresentationTracker();
  const turnTaintState = createAgentTurnTaintState(
    params.initialTurnTainted === true || params.inputProvenance?.mcpTask === true,
    params.replyOperation,
  );
  const observeToolOutcome = (observation: ToolOutcomeObservation): void => {
    terminalToolPresentation.observe(observation);
    turnTaintState.observe(observation);
    terminalRetryState.completionCheck?.uncheckedFileChanges?.observe(
      observation,
      terminalToolPresentation.allocatedCount(),
    );
  };
  let lastRetryFailoverReason: FailoverReason | null = null;
  let codexAppServerRecoveryRetries = 0;
  let emptyErrorRetries = 0;
  const sessionPromptState = await createEmbeddedRunSessionPromptState({
    runParams: params,
    sessionAgentId,
    resolvedSessionKey,
    lifecycleGeneration,
    onInterrupt: (reason) => input.laneController.laneTaskAbortController.abort(reason),
  });
  input.onInitialWriterPrepared(sessionPromptState);
  const providerReview = createProviderReviewRun({
    run: admittedRunInput,
    runtime: preparedRuntime,
    session: sessionPromptState,
    assertCurrent: assertAdmittedActive,
  });
  const originalCompactionTarget = { ...sessionPromptState.sessionTarget };
  const durableCompactionAccounting =
    params.sessionPersistence !== "detached" &&
    !(params.sessionManager && !params.sessionManager.getSessionTarget());
  const failoverRetryController = createEmbeddedRunFailoverRetryController({
    retryState: refresh.providerRetries,
    runInput: admittedRunInput,
    preparedRuntime,
    getSessionId: () => sessionPromptState.sessionId,
  });
  const { contextEngine, contextEngineLogicalTurnLease, ownsContextEngineLogicalTurnLease } =
    await admitEmbeddedContextEngine(admittedRunInput, initialHarness);
  const permissionChanges = createEmbeddedRunPermissionChanges(params);
  try {
    startupStages.mark("context-engine");
    notifyExecutionPhase("context_engine", { provider, model: modelId });
    await providerReview.admit();
    const compactionRuntime = createEmbeddedRunCompactionRuntime({
      runParams: params,
      contextEngine,
      hookRunner,
      hookContext: hookCtx,
      sessionPromptState,
      isTurnTainted: turnTaintState.isTainted,
    });
    let refreshedAccounts = runContext?.reactivelyRefreshedAccounts;
    const refreshAccountKey = (profileId: string | undefined) =>
      profileId ? `profile:${profileId}` : `provider:${provider}`;
    const recordAuthRefresh = (profileId: string | undefined) => {
      refreshedAccounts ??= new Set<string>();
      refreshedAccounts.add(refreshAccountKey(profileId));
      if (runContext) {
        runContext.reactivelyRefreshedAccounts = refreshedAccounts;
      }
    };
    let accumulatedReplayState = createEmbeddedRunReplayState(
      transcriptContinuation ? { replayInvalid: true, hadPotentialSideEffects: true } : undefined,
    );
    const attemptCarryover = createAttemptCarryover();
    let nextHandoff = transcriptContinuation;
    while (true) {
      abortSignal?.throwIfAborted();
      if (!assertAdmittedActive) {
        throw createInactiveAdmittedRunError(
          preparedRuntime.admittedRunContext,
          "embedded run requires an active admitted run",
        );
      }
      assertAdmittedActive();
      providerReview.beginAttempt();
      const attemptRuntimeSnapshot = preparedRuntime.snapshot();
      const {
        agentHarness,
        pluginHarnessOwnsTransport,
        effectiveModel,
        outerContextTokenMeta,
        lastProfileId,
      } = attemptRuntimeSnapshot;
      if (isRunRetryBudgetExhausted(runRetryBudget)) {
        const message =
          `Exceeded retry limit after ${runRetryBudget.attemptsDispatched} attempts ` +
          `(counted attempts=${runRetryBudget.attemptsCounted}, max=${runRetryBudget.maxAttempts}).`;
        log.error(
          `[run-retry-limit] sessionKey=${params.sessionKey ?? params.sessionId} ` +
            `provider=${provider}/${modelId} attempts=${runRetryBudget.attemptsDispatched} ` +
            `countedAttempts=${runRetryBudget.attemptsCounted} maxAttempts=${runRetryBudget.maxAttempts}`,
        );
        const canContinueToolResults =
          getAgentRunContext(params.runId)?.transcriptContinuation !== undefined &&
          contextRecoveryState.observeToolSettlement(undefined);
        const retryLimitDecision = resolveRunFailoverDecision({
          stage: "retry_limit",
          fallbackConfigured:
            fallbackConfigured &&
            (replayMetadataFromState(accumulatedReplayState).replaySafe || canContinueToolResults),
          failoverReason: lastRetryFailoverReason,
        });
        return providerReview.finish(
          handleRetryLimitExhaustion({
            message,
            decision: retryLimitDecision,
            provider,
            model: modelId,
            profileId: lastProfileId,
            durationMs: Date.now() - started,
            agentMeta: buildErrorAgentMeta({
              sessionId: sessionPromptState.sessionId,
              sessionFile: sessionPromptState.sessionFile,
              ...(attemptCarryover.modelAttempt ?? { provider, model: model.id }),
              ...outerContextTokenMeta,
              usageAccumulator,
              lastRunPromptUsage,
            }),
            replayInvalid: accumulatedReplayState.replayInvalid ? true : undefined,
          }),
        );
      }
      params.assistantErrorTranscript?.clear();
      beginRunAttempt(runRetryBudget);
      preReplyGeneration?.assertCurrent();
      preReplyGeneration?.release();
      preReplyGeneration = undefined;
      params.onAttemptStart?.();
      const runtimeAuthRetry = refreshedAccounts?.has(refreshAccountKey(lastProfileId)) === true;
      const codexAppServerRecoveryRetryAvailable = hasCodexAppServerRecoveryRetryBudget({
        alreadyRetried: codexAppServerRecoveryRetries > 0,
        runLoopIterations: runRetryBudget.attemptsCounted,
        maxRunLoopIterations: runRetryBudget.maxAttempts,
      });
      const accounting = contextRecoveryState.beginAttempt(abortSignal);
      const attemptRunInput: PreparedEmbeddedRunInput = {
        ...admittedRunInput,
        runParams: refresh.withDeliveryCallbacks({
          ...params,
          onCompactionRequestBudget: accounting.onCompactionRequestBudget,
          onContextAccountingEvent: accounting.onContextAccountingEvent,
        }),
      };
      const terminalBase = (activeErrorContext: { provider: string; model: string }) => ({
        rateLimitRetriesExhausted: failoverRetryController.rateLimitRetriesExhausted,
        mergeToolMedia: refresh.mergeToolMedia,
        runParams: params,
        provider,
        providerOwner: preparedRuntime.snapshot().providerRuntimeHandle.plugin,
        model: model.id,
        activeErrorContext,
        authProfileStore: preparedRuntime.attemptAuthProfileStore,
        authProfileId: lastProfileId,
        outerContextTokenMeta,
        usageAccumulator,
        contextRecoveryState,
        resolvedToolResultFormat: input.resolvedToolResultFormat,
      });
      let dispatch: Awaited<ReturnType<typeof prepareAndDispatchEmbeddedRunAttempt>>;
      let unconsumedUserInput: readonly string[] | undefined;
      const dispatchHandoff = nextHandoff;
      nextHandoff = undefined;
      try {
        const dispatchAttempt = () =>
          prepareAndDispatchEmbeddedRunAttempt(
            {
              permissionChange: permissionChanges.forAttempt(),
              summaryFallback: contextRecoveryState.takeSummaryFallback(),
              rejectedPrompt: contextRecoveryState.rejectedPrompt,
              runInput: attemptRunInput,
              preparedRuntime,
              contextEngine,
              sessionPromptState,
              terminalRetryState,
              replayState: accumulatedReplayState,
              startupStagesEmitted,
              bootstrapPromptWarningSignaturesSeen,
              resolveRuntimeFallbackReason,
              observeToolOutcome,
              isTurnTainted: turnTaintState.isTainted,
              allocateToolOutcomeOrdinal: terminalToolPresentation.allocateOrdinal,
            },
            async (attempt, captureContext) => {
              const assistant = resolveCurrentAttemptAssistant(attempt);
              refresh.applyDeliveryState(attempt);
              attempt.sourceReplyDeliveryState = resolveSourceReplyDelivery(
                attempt,
                params.replyOperation?.sourceReplyDelivered ? "delivered" : "missing",
              );
              await requestSettledTurnFinalizationContext(
                {
                  ...terminalBase(
                    resolveReportedModelRef({
                      provider,
                      model: modelId,
                      assistant,
                    }),
                  ),
                  attempt,
                  currentAttemptCompletedAssistant: attempt.currentAttemptCompletedAssistant,
                  sessionIdUsed: attempt.sessionIdUsed,
                  sessionFileUsed: attempt.sessionFileUsed,
                  lastRunPromptUsage,
                  terminalState: resolveEmbeddedRunAttemptTerminalState({
                    attempt,
                    assistant,
                    abortSignal: input.laneController.abortSignal,
                  }),
                },
                {
                  harness: agentHarness,
                  modelApi: effectiveModel.api,
                  executionContract,
                  hasTerminalToolPresentation: Boolean(terminalToolPresentation.read()),
                },
                captureContext,
              );
            },
          );
        dispatch = await withProviderRateLimitRetryDeadline(
          failoverRetryController.sharedTpmRetryDeadline,
          () =>
            runWithAgentHarnessUserInputContinuation(
              (acceptedInput) => {
                unconsumedUserInput = acceptedInput;
              },
              () => sessionPromptState.withSessionWriterContext(dispatchAttempt),
            ),
        );
      } catch (error) {
        accounting.close();
        providerReview.failure(error);
        const canReprepareHandoff =
          dispatchHandoff !== undefined &&
          sessionPromptState.activePrompt.persisted &&
          (sessionPromptState.activePrompt.internal ||
            sessionPromptState.activePrompt.replayCurrentTranscript) &&
          getAgentRunContext(params.runId)?.transcriptContinuation === dispatchHandoff;
        if (
          error instanceof PreparedModelRuntimeSupersededBeforeRequestError &&
          ((!transcriptContinuation && !dispatchHandoff) || canReprepareHandoff) &&
          params.pluginRuntimeRefreshContinuation !== true &&
          refresh.supersededRuntimeRetries < MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES
        ) {
          input.laneController.throwIfAborted();
          log.warn(
            `prepared model runtime publication superseded before the attempt request; refreshing runtime generation ` +
              `(${refresh.supersededRuntimeRetries + 1}/${MAX_PREPARED_RUNTIME_SUPERSEDED_RETRIES}) ` +
              `runId=${params.runId} sessionId=${params.sessionId}`,
          );
          return providerReview.finish(
            refresh.continueAfterSupersededRuntime(
              {
                runInput: admittedRunInput,
                sessionPromptState,
                usageAccumulator,
                provider,
                modelId,
              },
              assertAdmittedActive,
              turnTaintState.isTainted,
              {
                continueFromTranscript:
                  runRetryBudget.attemptsDispatched > 1 &&
                  sessionPromptState.activePrompt.persisted &&
                  params.modelRun !== true &&
                  params.promptMode !== "none",
                includeToolFailureInstruction:
                  sessionPromptState.activePrompt.includeToolFailureInstruction,
                prompt: sessionPromptState.activePrompt.override,
              },
            ),
          );
        }
        const retryTrace = await failoverRetryController.recoverThrownHarnessAuthFailure(error);
        if (!retryTrace) {
          throw error;
        }
        traceAttempts.push(retryTrace);
        lastRetryFailoverReason = retryTrace.reason;
        continue;
      } finally {
        accounting.close();
      }
      startupStagesEmitted = dispatch.startupStagesEmitted;
      {
        const { dispatchedAttempt, runtimePlan, runtime } = dispatch;
        // Ultra projects to a fixed effort. Persistent has no fixed effort,
        // so recording it as off would prevent an actual off retry.
        if (runtime.thinking.kind === "resolved") {
          runtime.attemptedThinking.add(dispatch.providerThinkingLevel ?? runtime.thinking.level);
        }
        const refusal = await providerReview.settle(dispatchedAttempt.rawAttempt);
        failoverRetryController.observeAttempt(dispatchedAttempt.rawAttempt);
        if (dispatchedAttempt.rawAttempt.hasSuccessfulModelResponse) {
          recordRunModelProgress(runRetryBudget);
        }
        const rawAttempt = refresh.applyDeliveryState(dispatchedAttempt.rawAttempt);
        attemptCarryover.apply(rawAttempt);
        rawAttempt.sourceReplyDeliveryState = resolveSourceReplyDelivery(
          rawAttempt,
          params.replyOperation?.sourceReplyDelivered ? "delivered" : "missing",
        );
        const normalization = {
          runInput: admittedRunInput,
          preparedRuntime,
          dispatchedAttempt,
          recordedCompactionCount: accounting.recordedCompactionCount,
          sessionPromptState,
          provider,
          modelId,
          bootstrapPromptWarningSignaturesSeen,
          usageAccumulator,
          lastRunPromptUsage,
          contextRecoveryState,
          replayState: accumulatedReplayState,
          lastRetryFailoverReason,
        };
        const normalizedAttempt = await normalizeEmbeddedRunAttempt(normalization);
        const continuation = refresh.continueAfterAttempt(
          normalization,
          assertAdmittedActive,
          turnTaintState.isTainted,
        );
        if (continuation) {
          return providerReview.finish(continuation);
        }
        bootstrapPromptWarningSignaturesSeen =
          normalizedAttempt.bootstrapPromptWarningSignaturesSeen;
        lastRunPromptUsage = normalizedAttempt.lastRunPromptUsage;
        accumulatedReplayState = normalizedAttempt.replayState;
        if (refusal?.category !== "misalignment" && permissionChanges.prepareRestart()) {
          input.laneController.throwIfAborted();
          sessionPromptState.continueFromCurrentTranscript({
            unsettledTail: true,
            transcript: normalizedAttempt.attempt.messagesSnapshot,
          });
          recordRunRetry(runRetryBudget, "progress_continuation");
          continue;
        }
        const {
          attempt,
          sessionIdUsed,
          sessionFileUsed,
          currentAttemptCompletedAssistant,
          attemptAssistant,
          terminalState,
          setTerminalLifecycleMeta,
          attemptCompactionCount,
          activeErrorContext,
          resolveReplayInvalidForAttempt,
        } = normalizedAttempt;
        const recovery = await recoverEmbeddedRunAttempt({
          runInput: admittedRunInput,
          unconsumedUserInput,
          preparedRuntime,
          runtime,
          normalizedAttempt,
          runtimePlan,
          sessionPromptState,
          onTranscriptContinuation: (handoff) => {
            nextHandoff = handoff;
            refresh.retainAttempt(attempt, handoff);
          },
          failoverRetryController,
          compactionRuntime,
          contextEngine,
          contextRecoveryState,
          resolveContextEnginePluginId: () =>
            contextEngineLogicalTurnLease.effectiveEnginePluginId ??
            resolveContextEngineOwnerPluginId(contextEngine),
          buildRuntimeSettings: (settingsParams) =>
            buildContextEngineRuntimeSettings({
              contextEngineHost: OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
              provider,
              requestedModel: preparedRuntime.requestedModelId,
              resolvedModel: modelId,
              selectedContextEngineId: contextEngine.info.id,
              contextEngineSelectionSource:
                contextEngine.info.id === "legacy" ? "default" : "configured",
              promptTokenBudget: settingsParams.tokenBudget,
              fallbackReason: resolveRuntimeFallbackReason(),
              degradedReason: settingsParams.degradedReason,
            }),
          usageAccumulator,
          lastRunPromptUsage,
          runtimeAuthRetry,
          codexAppServerRecoveryRetryAvailable,
          codexAppServerRecoveryRetries,
          preparedRuntimeSupersededRetries: refresh.supersededRuntimeRetries,
          lastRetryFailoverReason,
          traceAttempts,
          sessionAgentId,
        });
        if (recovery.action === "complete") {
          return providerReview.finish(recovery.result);
        }
        if (recovery.action === "refresh_runtime") {
          const supersededContinuation = refresh.continueAfterSupersededRuntime(
            normalization,
            assertAdmittedActive,
            turnTaintState.isTainted,
            {
              continueFromTranscript:
                sessionPromptState.activePrompt.persisted &&
                params.modelRun !== true &&
                params.promptMode !== "none",
              includeToolFailureInstruction:
                sessionPromptState.activePrompt.includeToolFailureInstruction &&
                !turnHoldsToolFailureInstruction(
                  attempt.messagesSnapshot,
                  persistedUserTurnKey(params.userTurnTranscriptRecorder),
                ),
            },
          );
          return providerReview.finish(supersededContinuation);
        }
        if (recovery.action === "retry") {
          if (
            unconsumedUserInput?.length ||
            (attempt.requestBoundaryCompacted && attempt.answerSegments?.length)
          ) {
            refresh.retainAttempt(attempt);
          }
          if (recovery.authRetryPending) {
            recordAuthRefresh(lastProfileId);
          }
          codexAppServerRecoveryRetries = recovery.codexAppServerRecoveryRetries;
          lastRetryFailoverReason = recovery.lastRetryFailoverReason;
          if (recovery.silentModel) {
            recordRunRetry(runRetryBudget, "progress_continuation");
          }
          continue;
        }
        const preparedModelRuntime = admittedRunInput.preparedModelRuntime;
        const assistantFailureOutcome = await handleEmbeddedAssistantFailure({
          runInput: admittedRunInput,
          providerOutcomes:
            preparedModelRuntime &&
            (
              readCapturedPreparedModelRuntimeCatalog(preparedModelRuntime) ??
              preparedModelRuntime.modelCatalog
            ).providerOutcomes,
          preparedRuntime,
          normalizedAttempt,
          runtime,
          providerOwner: preparedRuntime.snapshot().providerRuntimeHandle.plugin,
          getThinkLevel: () => preparedRuntime.snapshot().thinkLevel,
          runtimeAuthRetry,
          emptyErrorRetries,
          overloadProfileRotations,
          previousRetryFailoverReason: lastRetryFailoverReason,
          failover: failoverRetryController,
          rateLimitRetriesExhausted: failoverRetryController.rateLimitRetriesExhausted,
          traceAttempts,
          suspensionSessionId: sessionPromptState.sessionId ?? params.sessionId,
          settledToolContinuation: recovery.settledToolContinuation,
        });
        preparedRuntime.setThinkLevel(assistantFailureOutcome.thinkLevel, runtime);
        if (assistantFailureOutcome.authRetryPending) {
          recordAuthRefresh(lastProfileId);
        }
        emptyErrorRetries = assistantFailureOutcome.emptyErrorRetries;
        overloadProfileRotations = assistantFailureOutcome.overloadProfileRotations;
        lastRetryFailoverReason = assistantFailureOutcome.lastRetryFailoverReason;
        if (assistantFailureOutcome.action === "retry") {
          if (recovery.settledToolContinuation === "same_model") {
            refresh.retainAttempt(attempt);
          }
          continue;
        }
        let assistantProfileFailureReason = assistantFailureOutcome.assistantProfileFailureReason;
        const terminalToolPresentationText = terminalToolPresentation.read();
        const finalizedTerminal = await sessionPromptState.withSessionWriterContext(() =>
          prepareTerminalWithSettledTurnFinalization({
            initial: {
              ...yieldSilentTurnToOwedResult(attempt, terminalState, params),
              attemptAssistant,
              currentAttemptCompletedAssistant,
              sessionIdUsed,
              sessionFileUsed,
              attemptCompactionCount,
            },
            terminalBase: terminalBase(activeErrorContext),
            lastRunPromptUsage,
            finalization: {
              preparedAttempt: dispatchedAttempt.preparedAttempt,
              sessionTarget: sessionPromptState.sessionTarget,
              sessionWriterFence: sessionPromptState.sessionWriterFence,
              harness: agentHarness,
              modelApi: effectiveModel.api,
              executionContract,
              hasTerminalToolPresentation: Boolean(terminalToolPresentationText),
              createAttemptControls: input.laneController.createAttemptControls,
              abortSignal: input.laneController.abortSignal,
              waitForModel: failoverRetryController.maybeRetryTransient,
              onEmptyAnswer: () =>
                failoverRetryController.observeAttempt({
                  ...attempt,
                  hasSuccessfulModelResponse:
                    (attempt.providerRetryMaxRetries ?? attempt.providerRetryMaxWindowMs) !==
                    undefined,
                }),
            },
          }),
        );
        const {
          attempt: terminalAttempt,
          terminalState: resolvedTerminalState,
          prepared: terminalPrepared,
          finalizationOutcome: settledTurnFinalizationOutcome,
        } = finalizedTerminal;
        lastRunPromptUsage = finalizedTerminal.lastRunPromptUsage;
        if (settledTurnFinalizationOutcome === "answered") {
          assistantProfileFailureReason = null;
        }

        const terminalTimeoutResult = resolveEmbeddedRunTerminalTimeout({
          terminalPrepared,
          runParams: params,
          attempt: terminalAttempt,
          terminalState: resolvedTerminalState,
          resolveReplayInvalid: resolveReplayInvalidForAttempt,
          setTerminalLifecycleMeta,
          startedAtMs: started,
        });
        if (terminalTimeoutResult) {
          return providerReview.finish(terminalTimeoutResult);
        }

        const terminalAuthPlan = preparedRuntime.snapshot().activePreparedAuthPlan;
        const requestTransportOverrides =
          terminalAuthPlan.modelRoute?.requestTransportOverrides ??
          terminalAuthPlan.deferredRouteSupport?.requestTransportOverrides ??
          "none";
        const terminalResolution = await resolveEmbeddedRunTerminal({
          ...finalizedTerminal,
          runParams: params,
          retryState: terminalRetryState,
          activeErrorContext,
          modelApi: effectiveModel.api,
          executionContract,
          replayState: accumulatedReplayState,
          sessionPromptState,
          readTerminalToolPresentation: () => terminalToolPresentationText,
          resolveReplayInvalid: resolveReplayInvalidForAttempt,
          setTerminalLifecycleMeta,
          maybeMarkAuthProfileFailure: failoverRetryController.maybeMarkAuthProfileFailure,
          assistantProfileFailureReason,
          startedAtMs: started,
          provider,
          modelId,
          modelTransportId: effectiveModel.id ?? modelId,
          modelTransportApi: effectiveModel.api ?? model.api,
          ...(effectiveModel.baseUrl ? { modelTransportBaseUrl: effectiveModel.baseUrl } : {}),
          requestTransportOverrides,
          authProfileId: lastProfileId,
          profileFailureStore: preparedRuntime.profileFailureStore,
          attemptAuthProfileStore: preparedRuntime.attemptAuthProfileStore,
          apiKeyInfo: getApiKeyInfo(),
          agentHarnessId: agentHarness.id,
          settledTurnFinalizationOutcome,
          pluginHarnessOwnsTransport,
          pluginHarnessOwnsAuthBootstrap,
          traceAttempts,
          thinkLevel: assistantFailureOutcome.thinkLevel,
          contextRecoveryState,
          resolveDeliveredTextToolCallLiteralIntent: async ({ toolName, assistantText }) => {
            const auth = getApiKeyInfo();
            const agentDir = dispatchedAttempt.preparedAttempt.agentDir;
            if (
              !auth ||
              !agentDir ||
              pluginHarnessOwnsTransport ||
              !agentHarness.runIsolatedCompletionV2 ||
              !params.prompt.trim() ||
              !assistantText.trim()
            ) {
              return false;
            }
            try {
              const isolated = await agentHarness.runIsolatedCompletionV2({
                authorization: {
                  owner: "host",
                  model: dispatchedAttempt.preparedAttempt.model,
                  auth,
                },
                provider,
                modelId,
                config: params.config ?? {},
                agentId: sessionAgentId,
                agentDir,
                workspaceDir: dispatchedAttempt.preparedAttempt.workspaceDir,
                purpose: "isolated-completion",
                systemPrompt: TEXT_TOOL_CALL_LITERAL_INTENT_SYSTEM_PROMPT,
                prompt: `User request:\n${params.prompt.trim()}\n\nAssistant reply (tool "${toolName}" was not executed):\n${assistantText}`,
                timeoutMs: resolveAgentTimeoutMs({
                  cfg: params.config,
                  overrideMs: params.timeoutMs,
                }),
                streamParams: { maxTokens: 16, temperature: 0 },
                streamParamsMode: "preferred",
                thinkLevel: "off",
                outputTextPolicy: "strict-visible",
                abortSignal: input.laneController.abortSignal,
                assertCurrent: assertAdmittedActive,
              });
              if (
                isolated.assistant.stopReason === "error" ||
                isolated.assistant.stopReason === "aborted"
              ) {
                return false;
              }
              const verdict = prepareAgentRunTerminalReply({
                rawText: extractEmbeddedAssistantText(isolated.assistant),
              })
                .text.trim()
                .toUpperCase();
              return verdict === "LITERAL";
            } catch (error) {
              if (input.laneController.abortSignal.aborted) {
                throw error;
              }
              log.debug(
                `literal text-tool-call intent check failed; falling back to corrective retry: ${formatErrorMessage(error)}`,
              );
              return false;
            }
          },
        });
        if (terminalResolution.action === "retry") {
          continue;
        }
        const { result } = terminalResolution;
        return providerReview.finish({
          ...result,
          ...(terminalRetryState.completionCheck?.unfinishedPlan
            ? { unfinishedPlanSaved: true as const }
            : {}),
          meta: {
            ...result.meta,
            ...(terminalPrepared.finalAssistantMessageRawText === undefined
              ? {}
              : { finalAssistantMessageRawText: terminalPrepared.finalAssistantMessageRawText }),
            ...(recovery.providerRefusalHandoff ? { providerRefusalHandoff: true as const } : {}),
          },
        });
      }
    }
  } finally {
    permissionChanges.close();
    await settleEmbeddedRun({
      runInput: admittedRunInput,
      runtime: preparedRuntime,
      compaction: {
        state: contextRecoveryState,
        session: sessionPromptState,
        originalTarget: originalCompactionTarget,
        durable: durableCompactionAccounting,
        authority: accountingAuthority,
      },
      ownedContextEngineLease: ownsContextEngineLogicalTurnLease
        ? contextEngineLogicalTurnLease
        : undefined,
    });
  }
}
