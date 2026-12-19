import { createHash } from "node:crypto";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { resolveContextTokensForModel } from "../../agents/context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../../agents/defaults.js";
import { hasRunEntryGoalUsage } from "../../agents/embedded-agent-runner/run-entry-goal-usage.js";
import { resolveFastModeState } from "../../agents/fast-mode.js";
import { prepareLiveModelSwitchAfterRun } from "../../agents/live-model-switch.js";
import { areRuntimeModelRefsEquivalent } from "../../agents/model-runtime-aliases.js";
import { resolvePersistedOverrideModelRef } from "../../agents/model-selection-persisted.js";
import { prepareSessionAccessProgramRepair } from "../../agents/session-access-program.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import type { SessionGoalBudgetAdmission } from "../../config/sessions/goals-transitions.js";
import type { SessionActorReducer } from "../../config/sessions/session-actor-contract.js";
import { reduceSessionActorEntry } from "../../config/sessions/session-actor-reducers.js";
import type { InternalSessionEntry, SessionEntry } from "../../config/sessions/types.js";
import { logVerbose } from "../../globals.js";
import { emitContinuationCompactionReleasedSpan } from "../../infra/continuation-tracer.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { captureModelCostPricing } from "../../model-catalog/usage-pricing.js";
import { defaultRuntime } from "../../runtime.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../sessions/input-provenance.js";
import { isCurrentSessionControllerOperation } from "../../sessions/session-controller.identity.js";
import { resolveFollowupSessionTarget } from "../../sessions/session-controller.mailbox.js";
import { MODEL_FALLBACK_NOTICE_KIND } from "../../shared/model-fallback-notice.js";
import { isProviderErrorDetailsEnabled } from "../../shared/provider-run-failure-presentation.js";
import { estimateAggregateUsageCostAsync } from "../../utils/usage-format.js";
import { resolveFallbackTransition } from "../fallback-state.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import { normalizeVerboseLevel } from "../thinking.js";
import type { ReplyPayload } from "../types.js";
import type { AgentTurnCompletion } from "./agent-runner-completion.types.js";
import { scheduleReplyContinuation } from "./agent-runner-continuation-schedule.js";
import { createReplyContinuationController } from "./agent-runner-continuation.js";
import { resolveFallbackOriginModel } from "./agent-runner-core.js";
import type {
  AgentTurnCompaction,
  AgentTurnExecutionResult,
} from "./agent-runner-execution.types.js";
import {
  extractTurnContinuationSignal,
  recordReplyNoOpRearmOutcome,
  settleReplayUnsafeContinuationRequests,
} from "./agent-runner-result-continuation.js";
import { buildReplyDiagnosticsPayload } from "./agent-runner-result-diagnostics.js";
import type { FinalizeReplyAgentRunInput } from "./agent-runner-result.types.js";
import type { FollowupExecutionResult } from "./followup-turn-execution.js";
import { drainPendingToolTasks } from "./pending-tool-task-drain.js";
import { dispatchPostCompactionDelegates } from "./post-compaction-delegate-dispatch.js";
import { refreshQueuedFollowupSession } from "./queue.js";
import type { AdmittedFollowupTurn, FollowupRunnerParams } from "./reply-turn-admission.types.js";
import { buildReplyUsageState, recordReplyUsageState } from "./reply-usage-state.js";
import { incrementCompactionCount } from "./session-updates.js";
import { prepareSessionUsageUpdate } from "./session-usage.js";

const modelFallbackLog = createSubsystemLogger("model-fallback");

type AgentTurnAccountingContext = Pick<
  FinalizeReplyAgentRunInput,
  | "activeSessionEntry"
  | "admittedGoalBudget"
  | "activeSessionStore"
  | "blockReplyPipeline"
  | "cfg"
  | "continuation"
  | "defaultModel"
  | "followupRun"
  | "getActiveSessionEntry"
  | "noOpRearmWakeClass"
  | "opts"
  | "pendingToolTasks"
  | "preflightCompactionApplied"
  | "replySessionKey"
  | "resolvedVerboseLevel"
  | "execution"
  | "runId"
  | "runStartedAt"
  | "sessionCtx"
  | "sessionKey"
  | "shouldInjectGroupIntro"
  | "storePath"
> & {
  replyOperation?: FinalizeReplyAgentRunInput["replyOperation"];
  completion?: AgentTurnCompletion;
};

export async function accountAgentTurnCompaction(params: {
  compaction?: AgentTurnCompaction;
  sessionStore: FinalizeReplyAgentRunInput["activeSessionStore"];
  replyOperation?: FinalizeReplyAgentRunInput["replyOperation"];
}): Promise<number | undefined> {
  const operation = params.replyOperation;
  if (!operation) {
    return undefined;
  }
  const authorize = () => isCurrentSessionControllerOperation(operation);
  let count: number | undefined;
  for (const fact of params.compaction?.durable ?? []) {
    if (fact.count === 0) {
      continue;
    }
    const persistedCount = await incrementCompactionCount({
      ...fact.target,
      sessionStore: params.sessionStore,
      expectedSession: fact.target,
      amount: fact.count,
      tokensAfter: fact.currentContextSnapshot?.tokens,
      transcriptByteCompactionLatch: fact.hostCompactionCommitted ? null : undefined,
      authorize,
    });
    if (persistedCount !== undefined) {
      count = persistedCount;
    }
  }
  return count;
}

export function prepareRejectedGoalUsage(params: {
  outcome: AgentTurnExecutionResult["outcome"];
  admittedGoalBudget?: SessionGoalBudgetAdmission;
  followupRun: AgentTurnAccountingContext["followupRun"];
}): SessionActorReducer | undefined {
  if (
    params.outcome.kind !== "rejected" ||
    !hasRunEntryGoalUsage(params.outcome) ||
    !params.admittedGoalBudget ||
    params.followupRun.run.scheduledAutomation ||
    shouldPreserveUserFacingSessionStateForInputProvenance(params.followupRun.run.inputProvenance)
  ) {
    return undefined;
  }
  return {
    kind: "goal-usage",
    admitted: params.admittedGoalBudget,
    tokens: params.outcome.goalUsageUnavailable ? undefined : params.outcome.goalTokens,
    updatedAt: Date.now(),
  };
}

export async function accountAgentTurn(context: AgentTurnAccountingContext) {
  const {
    activeSessionStore,
    blockReplyPipeline,
    cfg,
    continuation,
    defaultModel,
    followupRun,
    getActiveSessionEntry,
    noOpRearmWakeClass,
    opts,
    pendingToolTasks,
    preflightCompactionApplied,
    replySessionKey,
    resolvedVerboseLevel,
    execution,
    runId,
    runStartedAt,
    sessionKey,
    sessionCtx,
    shouldInjectGroupIntro,
  } = context;
  let { activeSessionEntry } = context;
  const completion = context.completion;
  activeSessionEntry = completion?.current() ?? activeSessionEntry;
  const patchBookkeeping = (entry: SessionEntry | undefined, reducers: SessionActorReducer[]) => {
    if (completion) {
      for (const reducer of reducers) {
        completion.patch(reducer);
      }
      return completion.current();
    }
    if (entry && !context.storePath) {
      Object.assign(entry, reduceSessionActorEntry(entry, reducers));
      if (activeSessionStore && sessionKey) {
        activeSessionStore[sessionKey] = entry;
      }
    }
    return entry;
  };
  const latestCompaction = execution.compaction?.durable.at(-1);
  const currentContextSnapshot = latestCompaction
    ? latestCompaction.currentContextSnapshot
    : execution.compaction
      ? { tokens: undefined }
      : undefined;
  const expectedSession = latestCompaction?.target ?? {
    sessionId: activeSessionEntry?.sessionId ?? followupRun.run.sessionId,
    lifecycleRevision: activeSessionEntry?.lifecycleRevision,
  };
  const operation = context.replyOperation;

  const runResult = execution.result;
  const { provider: fallbackProvider, model: fallbackModel } = execution.resolved;
  const { exhausted: fallbackExhausted, attempts: fallbackAttempts } = execution.fallback;
  const hasDirectlySentBlockReply = execution.hasDirectlySentBlockReply;
  const directBlockDeliveries = execution.directBlockDeliveries;
  const terminalFailurePayload = execution.terminalFailurePayload;
  const { autoCompactionCount } = execution;

  if (
    shouldInjectGroupIntro &&
    activeSessionEntry &&
    activeSessionStore &&
    sessionKey &&
    activeSessionEntry.groupActivationNeedsSystemIntro
  ) {
    activeSessionEntry = patchBookkeeping(activeSessionEntry, [
      { kind: "group-intro", needsSystemIntro: false },
      { kind: "activity", updatedAt: Date.now() },
    ]);
  }

  const payloadArray = runResult.payloads ?? [];

  if (blockReplyPipeline) {
    await blockReplyPipeline.flush({ force: true });
    blockReplyPipeline.stop();
  }
  if (pendingToolTasks.size > 0) {
    await drainPendingToolTasks({
      tasks: pendingToolTasks,
    });
  }

  recordReplyNoOpRearmOutcome({ noOpRearmWakeClass, opts, replySessionKey, runId, runResult });

  // --- Continuation signal extraction (docs/design/continue-work-signal-v2.md §3.1) ---
  // Tool-based `continue_work` elections arrive on the run outcome as
  // `continueWorkRequests`; bracket signals live in the payload text.
  const replayUnsafeIncompleteTurn =
    runResult.meta?.error?.kind === "incomplete_turn" && runResult.meta?.replayInvalid === true;
  const effectiveContinueWorkRequests = await settleReplayUnsafeContinuationRequests({
    continueWorkRequests: execution.continueWorkRequests ?? [],
    replayUnsafeIncompleteTurn,
    sessionKey,
    runId,
    runStartedAt,
  });
  // Recheck after inference so a disabled -> enabled hot reload cannot revive
  // stale depth, cost, or chain identity at the next enforcement point.
  await continuation.resetContinuationChainForFreshTurn();
  // The completion owner holds this turn's staged bookkeeping; re-read through it
  // so a chain reset is visible without discarding the owner's projection.
  activeSessionEntry = completion
    ? await completion.refresh()
    : (getActiveSessionEntry() ?? activeSessionEntry);
  const { extraction: continuationExtraction, internalBracketTraceparent } =
    extractTurnContinuationSignal({
      cfg,
      payloads: payloadArray,
      firstWorkRequest: effectiveContinueWorkRequests[0],
      rawContinuationText: replayUnsafeIncompleteTurn ? undefined : execution.rawContinuationText,
      sessionKey,
      inheritedTraceparent: followupRun.run.traceparent,
    });
  const effectiveContinuationSignal = continuationExtraction.signal;
  const continuationWorkReason = continuationExtraction.workReason;

  const usage = runResult.meta?.agentMeta?.usage;
  const promptTokens = runResult.meta?.agentMeta?.promptTokens;
  const modelUsed = runResult.meta?.agentMeta?.model ?? fallbackModel ?? defaultModel;
  const providerUsed =
    runResult.meta?.agentMeta?.provider ?? fallbackProvider ?? followupRun.run.provider;
  const runtimeModelSelection = runResult.meta?.agentMeta?.runtimeModelSelection;
  const sessionModel = runtimeModelSelection ?? { provider: providerUsed, model: modelUsed };

  const winnerProvider = fallbackExhausted
    ? undefined
    : (runResult.meta?.executionTrace?.winnerProvider ?? providerUsed);
  const winnerModel = fallbackExhausted
    ? undefined
    : (runResult.meta?.executionTrace?.winnerModel ?? modelUsed);
  const ctxTokens = runResult.meta?.agentMeta?.contextTokens;
  const compactions = runResult.meta?.agentMeta?.compactionCount;
  const lastCallUsage = runResult.meta?.agentMeta?.lastCallUsage;
  let pricing: ReturnType<typeof captureModelCostPricing> | undefined;
  const preparePricing = () => (pricing ??= captureModelCostPricing(cfg, followupRun.run.agentDir));
  const turnUsd = await estimateAggregateUsageCostAsync({
    usage,
    prepareCost: async () => (await preparePricing()).resolve(providerUsed, modelUsed),
  });
  const replyUsageState = buildReplyUsageState({
    config: cfg,
    turnUsd,
    provider: providerUsed,
    model: modelUsed,
    fallbackExhausted,
    winnerProvider,
    winnerModel,
    reasoningEffort: followupRun.run.thinkLevel,
    fastMode:
      runResult.meta.agentMeta?.requestedFastMode !== undefined
        ? runResult.meta.agentMeta.requestedFastMode !== false
        : resolveFastModeState({
            cfg,
            provider: providerUsed ?? "",
            model: modelUsed ?? "",
            agentId: followupRun.run.agentId,
            sessionEntry: activeSessionEntry,
            sessionModel: resolveSessionSpeedModelRef(
              cfg,
              activeSessionEntry,
              followupRun.run.agentId,
            ),
          }).enabled,
    fallbackUsed: runResult.meta?.executionTrace?.fallbackUsed === true,
    agentId: followupRun.run.agentId,
    sessionId: followupRun.run.sessionId,
    chatType: sessionCtx.ChatType,
    authMode: runResult.meta?.requestShaping?.authMode,
    overrideSource: activeSessionEntry?.modelOverrideSource,
    requestedProvider: followupRun.run.provider,
    requestedModel: followupRun.run.model,
    durationMs: Date.now() - runStartedAt,
    compactionCount: compactions,
    contextTokenBudget: ctxTokens,
    contextUsedTokens: promptTokens,
    promptTokens,
    usage,
    lastCallUsage,
  });
  recordReplyUsageState(runId, replyUsageState);
  const verboseEnabled = resolvedVerboseLevel !== "off";
  const preserveUserFacingSessionState = shouldPreserveUserFacingSessionStateForInputProvenance(
    followupRun.run.inputProvenance,
  );
  const fallbackStateEntry: InternalSessionEntry | undefined =
    (completion ? await completion.refresh() : activeSessionEntry) ??
    (sessionKey ? activeSessionStore?.[sessionKey] : undefined);
  const configuredFallbackModel = resolveFallbackOriginModel({
    run: followupRun.run,
    fallbackStateEntry,
    runtimeModelSelection,
  });
  const selectedProvider = configuredFallbackModel.provider;
  const selectedModel = configuredFallbackModel.model;
  const chatType = normalizeChatType(sessionCtx.ChatType);
  const fallbackTransition = resolveFallbackTransition({
    selectedProvider,
    selectedModel,
    activeProvider: sessionModel.provider,
    activeModel: sessionModel.model,
    attempts: fallbackAttempts,
    state: fallbackStateEntry,
    cfg,
    includeErrorDetails: isProviderErrorDetailsEnabled(
      cfg,
      chatType === "group" || chatType === "channel" ? "group" : "direct",
    ),
  });
  if (fallbackTransition.fallbackCleared) {
    const agentMeta = runResult.meta?.agentMeta;
    const selectedRunSucceeded =
      execution.status === "ok" &&
      !fallbackExhausted &&
      runResult.meta?.aborted !== true &&
      !runResult.meta?.error &&
      !runResult.meta?.replayInvalid &&
      !runResult.meta?.failureSignal &&
      !payloadArray.some((payload) => payload.isError) &&
      operation?.abortSignal.aborted !== true &&
      agentMeta !== undefined &&
      areRuntimeModelRefsEquivalent(
        buildModelCatalogRef(sessionModel.provider, sessionModel.model),
        fallbackTransition.selectedModelRef,
        { config: cfg },
      );
    const selectionUnchanged = (entry: SessionEntry) => {
      const override =
        entry.modelOverrideSource !== "auto"
          ? resolvePersistedOverrideModelRef({
              defaultProvider: selectedProvider,
              overrideProvider: entry.providerOverride,
              overrideModel: entry.modelOverride,
              routeResolution: "resolved",
            })
          : null;
      return (
        entry.fallbackNotice?.selectedModel === fallbackTransition.selectedModelRef &&
        (!override ||
          areRuntimeModelRefsEquivalent(
            buildModelCatalogRef(override.provider, override.model),
            fallbackTransition.selectedModelRef,
            { config: cfg },
          ))
      );
    };
    if (!selectedRunSucceeded) {
      fallbackTransition.fallbackCleared = false;
      fallbackTransition.stateChanged = false;
    } else if (!fallbackStateEntry || !selectionUnchanged(fallbackStateEntry)) {
      fallbackTransition.fallbackCleared = false;
    } else if (completion && sessionKey && context.storePath && !preserveUserFacingSessionState) {
      const fromModel = fallbackTransition.previousState.activeModel!;
      const agentId = followupRun.run.agentId;
      const storePath = context.storePath;
      const toModel = fallbackTransition.selectedModelRef;
      let recorded =
        toModel !== undefined && runResult.meta.modelFallbackTranscriptToModel === toModel;
      if (
        !recorded &&
        runId &&
        runId.length <= 4096 &&
        fromModel &&
        fromModel.length <= 512 &&
        toModel &&
        toModel.length <= 512 &&
        fromModel !== toModel
      ) {
        const assertCurrent = () => {
          operation?.abortSignal.throwIfAborted();
          completion.assertCurrent();
        };
        try {
          assertCurrent();
          const { appendAssistantMessageToSessionTranscript } =
            await import("../../config/sessions/transcript.js");
          assertCurrent();
          const transition = createHash("sha256").update(runId).digest("hex");
          const result = await appendAssistantMessageToSessionTranscript({
            agentId,
            sessionKey,
            storePath,
            expectedSessionId: fallbackStateEntry.sessionId,
            expectedLifecycleRevision: fallbackStateEntry.lifecycleRevision ?? null,
            expectedWriterRunId: fallbackStateEntry.activeWriterRunId,
            runId,
            config: cfg,
            assertCurrent,
            idempotencyKey: `model-fallback-restored:${transition}`,
            text: `Selected model ${toModel} restored (was ${fromModel}).`,
            deliveryMirror: {
              kind: MODEL_FALLBACK_NOTICE_KIND,
              phase: "restored",
              runId,
              fromModel,
              toModel,
              ...(agentMeta.requestedFastMode !== undefined
                ? { requestedFastMode: agentMeta.requestedFastMode }
                : {}),
            },
          });
          recorded = result.ok;
          if (!result.ok && result.code !== "session-rebound") {
            modelFallbackLog.warn("Model restoration transcript notice was not persisted.");
          }
        } catch {
          modelFallbackLog.warn("Model restoration transcript notice was not persisted.");
        }
      }
      if (recorded) {
        runResult.meta.modelFallbackTranscriptToModel = toModel;
      } else {
        fallbackTransition.fallbackCleared = false;
        fallbackTransition.stateChanged = false;
      }
    }
  }
  if (fallbackTransition.stateChanged && !fallbackExhausted && !preserveUserFacingSessionState) {
    const fallbackNotice = fallbackTransition.nextState.selectedModel
      ? {
          kind: "active" as const,
          selectedModel: fallbackTransition.nextState.selectedModel,
          activeModel: fallbackTransition.nextState.activeModel!,
          ...(fallbackTransition.nextState.reason
            ? { reason: fallbackTransition.nextState.reason }
            : {}),
        }
      : undefined;
    activeSessionEntry = patchBookkeeping(fallbackStateEntry, [
      { kind: "fallback-notice", notice: fallbackNotice },
      { kind: "activity", updatedAt: Date.now() },
    ]);
  }
  const runtimeContextTokens =
    ctxTokens !== undefined && Number.isFinite(ctxTokens) && ctxTokens > 0
      ? Math.floor(ctxTokens)
      : undefined;
  const resolvedContextTokens =
    runtimeContextTokens === undefined
      ? resolveContextTokensForModel({
          cfg,
          provider: sessionModel.provider,
          model: sessionModel.model,
          allowAsyncLoad: false,
        })
      : undefined;
  const contextTokensUsed =
    runtimeContextTokens ??
    resolvedContextTokens ??
    activeSessionEntry?.contextTokens ??
    DEFAULT_CONTEXT_TOKENS;
  const contextTokensSource =
    runResult.meta?.agentMeta?.contextTokensSource ??
    (runtimeContextTokens !== undefined
      ? "runtime"
      : resolvedContextTokens !== undefined
        ? "resolved-v1"
        : undefined);

  const compactionCount = await accountAgentTurnCompaction({
    compaction: execution.compaction,
    sessionStore: activeSessionStore,
    replyOperation: operation,
  });
  if (completion) {
    activeSessionEntry = await completion.refresh();
  }
  const hadPendingLiveModelSwitch = activeSessionEntry?.liveModelSwitchPending === true;
  const usageParams = {
    estimatedCostUsd: turnUsd,
    usage,
    lastCallUsage,
    promptCacheExpiresAt: runResult.meta?.agentMeta?.promptCacheExpiresAt,
    currentContextSnapshot,
    promptTokens,
    preserveRuntimeModel:
      fallbackExhausted ||
      (fallbackTransition.stateChanged
        ? fallbackTransition.nextState
        : fallbackTransition.previousState
      ).selectedModel !== undefined,
    preserveUserFacingSessionModelState: preserveUserFacingSessionState,
    modelUsed,
    providerUsed,
    runtimeModelSelection,
    contextTokensUsed,
    contextTokensSource,
    contextBudgetStatus:
      compactionCount === undefined ? runResult.meta?.agentMeta?.contextBudgetStatus : undefined,
    systemPromptReport: runResult.meta?.systemPromptReport,
    preserveFreshTotalTokensOnStaleUsage: preflightCompactionApplied,
    agentHarnessId: runResult.meta?.agentMeta?.agentHarnessId,
  } satisfies Parameters<typeof prepareSessionUsageUpdate>[0];
  if (completion) {
    const { admittedGoalBudget } = context;
    if (
      admittedGoalBudget &&
      hasRunEntryGoalUsage(execution) &&
      !preserveUserFacingSessionState &&
      !followupRun.run.scheduledAutomation
    ) {
      completion.patch({
        kind: "goal-usage",
        admitted: admittedGoalBudget,
        tokens: execution.goalUsageUnavailable ? undefined : execution.goalTokens,
        updatedAt: Date.now(),
      });
    }
    if (
      !usageParams.preserveRuntimeModel &&
      !preserveUserFacingSessionState &&
      followupRun.run.scheduledAutomation?.job.cyberAccessProgram === undefined
    ) {
      const repair = prepareSessionAccessProgramRepair({
        config: cfg,
        agentId: followupRun.run.agentId,
        entry: context.activeSessionEntry,
        meta: runResult.meta?.agentMeta,
      });
      if (repair) {
        completion.patch(repair);
      }
    }
    completion.patch((entry) => {
      try {
        const prepared = prepareSessionUsageUpdate(usageParams);
        return prepared
          ? {
              kind: "usage",
              update: prepared,
              updatedAt: entry.updatedAt,
            }
          : undefined;
      } catch (error) {
        logVerbose(`failed to prepare usage update: ${String(error)}`);
        return undefined;
      }
    });
  }
  if (!preserveUserFacingSessionState && !fallbackExhausted) {
    if (completion && sessionKey && hadPendingLiveModelSwitch) {
      const reducer = prepareLiveModelSwitchAfterRun({
        cfg,
        sessionKey,
        agentId: followupRun.run.agentId,
        providerUsed: sessionModel.provider,
        modelUsed: sessionModel.model,
        entry: completion.current(),
      });
      if (reducer) {
        completion.patch(reducer);
      }
    }
  }

  if (!completion && compactionCount !== undefined && sessionKey) {
    activeSessionEntry = activeSessionStore?.[sessionKey] ?? activeSessionEntry;
  }
  activeSessionEntry = completion?.current() ?? activeSessionEntry;

  let compactionNotice;
  if (verboseEnabled && autoCompactionCount > 0) {
    const suffix = compactionCount !== undefined ? ` (count ${compactionCount})` : "";
    compactionNotice = setReplyPayloadMetadata(
      { text: `🧹 Auto-compaction complete${suffix}.` },
      { hostNotice: true },
    );
  }
  return {
    activeSessionEntry,
    autoCompactionCount,
    compactionCount,
    compactionNotice,
    expectedSession,
    configuredFallbackModel,
    contextTokensUsed,
    continuationExtractionFromBracket: continuationExtraction.fromBracket,
    continuationWorkReason,
    hasDirectlySentBlockReply,
    directBlockDeliveries,
    effectiveContinuationSignal,
    effectiveContinueWorkRequests,
    fallbackAttempts,
    fallbackExhausted,
    fallbackTransition,
    internalBracketTraceparent,
    modelUsed,
    payloadArray,
    preserveUserFacingSessionState,
    promptTokens,
    providerUsed,
    replyUsageState,
    preparePricing,
    runId,
    runResult,
    selectedModel,
    selectedProvider,
    sessionModel,
    terminalFailurePayload,
    usage,
    verboseEnabled,
  };
}

export type AccountedAgentTurn = Awaited<ReturnType<typeof accountAgentTurn>>;

export async function accountFollowupTurn(params: {
  turn: AdmittedFollowupTurn;
  defaults: FollowupRunnerParams;
  execution: FollowupExecutionResult;
  admittedGoalBudget?: SessionGoalBudgetAdmission;
  completion?: AgentTurnCompletion;
}) {
  const { turn, defaults, execution, completion } = params;
  const settled = execution.execution.outcome;
  const sessionKey = turn.session.kind === "session" ? turn.session.key : undefined;
  if (settled.kind !== "settled") {
    await accountAgentTurnCompaction({
      compaction: settled.compaction,
      sessionStore: turn.sessionStore,
      replyOperation: turn.operation,
    });
    const goalUsage = prepareRejectedGoalUsage({
      outcome: settled,
      admittedGoalBudget: params.admittedGoalBudget,
      followupRun: turn.queued,
    });
    if (goalUsage) {
      completion?.patch(goalUsage);
    }
    return undefined;
  }
  if (turn.queued.goalContinuation) {
    completion?.patch({ kind: "goal-continuation", goalId: turn.queued.goalContinuation.goalId });
  }
  const storePath = turn.session.kind === "session" ? turn.session.storePath : undefined;
  const getActiveSessionEntry = () => turn.session.current();
  const continuation = createReplyContinuationController({
    cfg: turn.config,
    sessionKey,
    storePath,
    isContinuationWake: false,
    activeSessionStore: turn.sessionStore,
    getActiveSessionEntry,
    setActiveSessionEntry: (entry) => turn.session.publish(entry),
  });
  const resolvedVerboseLevel =
    normalizeVerboseLevel(
      turn.queued.run.verboseLevelOverride ??
        turn.session.current()?.verboseLevel ??
        turn.queued.run.verboseLevel,
    ) ?? "off";
  const accounting = await accountAgentTurn({
    activeSessionEntry: turn.session.current(),
    admittedGoalBudget: params.admittedGoalBudget,
    activeSessionStore: turn.sessionStore,
    blockReplyPipeline: null,
    cfg: turn.config,
    continuation,
    defaultModel: defaults.defaultModel,
    followupRun: turn.queued,
    getActiveSessionEntry,
    noOpRearmWakeClass: undefined,
    opts: defaults.opts,
    pendingToolTasks: execution.pendingToolTasks,
    replyOperation: turn.operation,
    completion,
    preflightCompactionApplied: turn.preflightCompactionApplied,
    replySessionKey: turn.queued.run.sessionKey ?? defaults.sessionKey ?? sessionKey,
    resolvedVerboseLevel,
    execution: settled,
    runId: execution.execution.runId,
    runStartedAt: execution.runStartedAt,
    sessionCtx: execution.sessionCtx,
    sessionKey,
    shouldInjectGroupIntro: false,
    storePath,
  });
  const queueKey = turn.queued.run.sessionKey ?? defaults.sessionKey ?? sessionKey;
  const entry = accounting.activeSessionEntry;
  const refreshModel =
    accounting.fallbackTransition.stateChanged &&
    !accounting.fallbackExhausted &&
    !accounting.preserveUserFacingSessionState;
  if (queueKey?.trim() && (refreshModel || (accounting.autoCompactionCount > 0 && entry))) {
    refreshQueuedFollowupSession({
      target: resolveFollowupSessionTarget(
        queueKey,
        turn.queued.run,
        turn.session.kind === "session" ? turn.session.storePath : undefined,
        turn.operation,
      ),
      previousSessionId: turn.queued.run.sessionId,
      nextSessionId: entry?.sessionId ?? turn.queued.run.sessionId,
      nextSessionFile: queueKey,
      ...(refreshModel
        ? {
            nextProvider: accounting.sessionModel.provider,
            nextModel: accounting.sessionModel.model,
            nextModelOverrideSource:
              entry?.modelOverrideSource === "default" ? undefined : entry?.modelOverrideSource,
            nextAuthProfileId: entry?.authProfileOverride,
            nextAuthProfileIdSource: resolveCollapsedSessionAuthPinSource(entry),
          }
        : {}),
    });
  }
  let compactionNotice: ReplyPayload | undefined;
  if (accounting.autoCompactionCount > 0) {
    const count = accounting.compactionCount;
    const refreshed = accounting.activeSessionEntry;
    if (sessionKey) {
      const { queuedDelegates } = await dispatchPostCompactionDelegates({
        cfg: turn.config,
        compactionCount: count,
        continuationSignalKind: accounting.effectiveContinuationSignal?.kind,
        followupRun: turn.queued,
        postCompactionDelegatesToPreserve: continuation.postCompactionDelegatesToPreserve,
        releaseTraceparent: settled.compactionTraceparent,
        sessionEntry: refreshed,
        sessionKey,
        sessionStore: turn.sessionStore,
        storePath,
      });
      emitContinuationCompactionReleasedSpan({
        releasedCount: queuedDelegates,
        compactionId: count,
        traceparent: settled.compactionTraceparent,
        log: (message) => defaultRuntime.log(message),
      });
    }
    if (accounting.verboseEnabled) {
      const suffix = count !== undefined ? ` (count ${count})` : "";
      compactionNotice = setReplyPayloadMetadata(
        { text: `🧹 Auto-compaction complete${suffix}.` },
        { hostNotice: true },
      );
    }
  }
  // The caller runs this after the terminal completion commits, so a wake is never
  // armed for a turn whose bookkeeping rolled back or failed to settle.
  const scheduleContinuation = async () => {
    await scheduleReplyContinuation({
      cfg: turn.config,
      sessionKey,
      followupRun: turn.queued,
      runId: execution.execution.runId,
      usage: accounting.usage,
      effectiveContinuationSignal: accounting.effectiveContinuationSignal,
      continuationExtractionFromBracket: accounting.continuationExtractionFromBracket,
      effectiveContinueWorkRequests: accounting.effectiveContinueWorkRequests,
      continuationWorkReason: accounting.continuationWorkReason,
      internalBracketTraceparent: accounting.internalBracketTraceparent,
      continuation,
      getActiveSessionEntry,
    });
    turn.session.publish(getActiveSessionEntry());
  };
  const diagnosticsPayload = await buildReplyDiagnosticsPayload({
    activeSessionEntry: accounting.activeSessionEntry,
    followupRun: turn.queued,
    accounting,
    cfg: turn.config,
    storePath,
    userText: turn.queued.prompt,
    resolvedVerboseLevel,
    resolvedBlockStreamingBreak: turn.queued.run.blockReplyBreak,
    preflightCompactionApplied: turn.preflightCompactionApplied,
  });
  return { ...accounting, compactionNotice, diagnosticsPayload, scheduleContinuation };
}
