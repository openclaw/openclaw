import { markAutoFallbackPrimaryProbe } from "../../agents/agent-scope.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { isExplicitCliSelection } from "../../agents/embedded-agent-runner/run-entry-runtime.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import {
  assertCronCandidateSandboxPlacement,
  assertCronRuntimeAuthorityCandidate,
  resolveCronSandboxPlacement,
} from "../../cron/isolated-agent/run-admission.js";
import { revokeMessageActionTurnCapability } from "../../gateway/message-action-turn-capability.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { scheduledNoticeStarts, withScheduledNoticePrompt } from "../../infra/scheduled-notice.js";
import { RUN_STALE_TAKEOVER_MS } from "../../logging/diagnostic-run-activity.js";
import { CommandLane } from "../../process/lanes.js";
import { resolveSessionPinnedHarnessId } from "../../sessions/agent-harness-session-key.js";
import { shouldPreserveUserFacingSessionStateForInputProvenance } from "../../sessions/input-provenance.js";
import { markReplyRunStep } from "../../sessions/session-controller.watchdog-step.js";
import { readUserTurnPromptReactionSource } from "../../sessions/user-turn-transcript-admission.js";
import { sameModelRoute } from "../../shared/model-key.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import {
  buildFallbackNotice,
  resolveFallbackNoticeAudience,
  resolveFallbackTransition,
} from "../fallback-state.js";
import { markReplyPayloadForSourceSuppressionDelivery } from "../reply-payload.js";
import type { AgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { resolveFallbackCandidateRun, resolveRunAuthProfile } from "./agent-runner-auth-profile.js";
import { runCliFallbackCandidate } from "./agent-runner-cli-candidate.js";
import {
  invalidateTurnCompactionContext,
  recordTurnCompaction,
} from "./agent-runner-compaction-accounting.js";
import { resolveFallbackOriginModel } from "./agent-runner-core.js";
import { runEmbeddedFallbackCandidate } from "./agent-runner-embedded-candidate.js";
import type { MessageToolDeliveryState } from "./agent-runner-event-handler.js";
import type {
  ContinuationWrappedRunResult,
  EmbeddedAgentRunResult,
} from "./agent-runner-execution.types.js";
import { bindReplyFallbackSteeringRoute } from "./agent-runner-fallback-authority.js";
import type {
  AgentFallbackCandidateCommonParams,
  AgentFallbackCycleParams,
} from "./agent-runner-fallback-cycle.types.js";
import { buildRunEntrySelection } from "./agent-runner-run-params.js";
import {
  buildModelResolveContext,
  buildRunEntryThinking,
  mintReplyMessageActionTurnCapability,
  resolveModelFallbackOptions,
  resolveRunFastModeForFallbackCandidate,
} from "./agent-runner-utils.js";
import { deliverBlockReply, hasBlockReplyDeliveryCustody } from "./block-reply-delivery.js";
import { beginReplyOperationFinalizationWork } from "./reply-run-finalization-lease.js";
import { resolveReplyRunTrigger } from "./reply-turn-kind.js";
import {
  bindSourceReplyDeliveryRuntime,
  createSourceReplyDeliveryRuntime,
  readSourceReplyDeliveryRuntime,
  type SourceReplyDeliveryRuntimeOptions,
} from "./source-reply-delivery-runtime.js";

type FallbackContinuationMetadata = Omit<ContinuationWrappedRunResult, "result">;

type FallbackContinuationRecord = FallbackContinuationMetadata & {
  result: EmbeddedAgentRunResult;
};

const continuationMetadataKey = Symbol("fallback-continuation-metadata");

type ResultWithContinuation = EmbeddedAgentRunResult & {
  [continuationMetadataKey]?: FallbackContinuationMetadata;
};

export function recordFallbackContinuation(
  records: FallbackContinuationRecord[],
  record: FallbackContinuationRecord,
): void {
  const { result, ...metadata } = record;
  Object.assign(result, { [continuationMetadataKey]: metadata });
  records.push(record);
}

export function selectFallbackContinuationMetadata(
  selectedResult: ResultWithContinuation,
  records: readonly FallbackContinuationRecord[],
): FallbackContinuationMetadata {
  const selectedRecord =
    records.findLast((record) => record.result === selectedResult) ??
    (selectedResult.payloads
      ? records.findLast((record) => record.result.payloads === selectedResult.payloads)
      : undefined) ??
    (selectedResult.meta.error
      ? records.findLast((record) => record.result.meta.error === selectedResult.meta.error)
      : undefined) ??
    selectedResult[continuationMetadataKey];
  return {
    continueWorkRequests: selectedRecord?.continueWorkRequests,
    compactionTraceparent: selectedRecord?.compactionTraceparent,
    rawContinuationText: selectedRecord?.rawContinuationText,
  };
}

export async function runAgentFallbackCandidates(params: AgentFallbackCycleParams) {
  const turn = params.turn;
  const sourceReplyDeliveryRuntimeOptions = turn.opts as
    | SourceReplyDeliveryRuntimeOptions
    | undefined;
  const inheritedDeliveryRuntime =
    readSourceReplyDeliveryRuntime(turn.followupRun.run) ??
    createSourceReplyDeliveryRuntime({
      origin: sourceReplyDeliveryRuntimeOptions?.sourceReplyDeliveryModeOrigin ?? "stable_policy",
      initialMode:
        turn.followupRun.run.sourceReplyDeliveryMode ??
        turn.opts?.sourceReplyDeliveryMode ??
        "automatic",
      projections: [turn.followupRun.run, ...(turn.opts ? [turn.opts] : [])],
      promptComponentByMode: { automatic: "", message_tool_only: "" },
      promptComponentOffset: undefined,
      onModeResolved: sourceReplyDeliveryRuntimeOptions?.onSourceReplyDeliveryModeResolved,
    });
  const sourceReplyDeliveryRuntime = turn.followupRun.strandedReplyRetry
    ? inheritedDeliveryRuntime.withFixedMode(turn.followupRun.run, "message_tool_only")
    : inheritedDeliveryRuntime;
  using _ = sourceReplyDeliveryRuntime.trackTurn(turn.followupRun.run, turn.opts);
  bindSourceReplyDeliveryRuntime(turn.followupRun.run, sourceReplyDeliveryRuntime);
  const sourceReplyDeliveryModeOrigin = sourceReplyDeliveryRuntime.origin;
  const preserveProgressCallbackStartOrder = turn.opts?.preserveProgressCallbackStartOrder === true;
  const queuedRun = turn.followupRun.run;
  const eventExecution = queuedRun.internalEventExecution;
  const runLane = queuedRun.scheduledAutomation
    ? CommandLane.CronNested
    : eventExecution && queuedRun.inputProvenance?.sourceTool === "restart"
      ? CommandLane.RestartRecovery
      : (eventExecution?.handoffLane ?? CommandLane.Main);
  const runContext = getAgentRunContext(params.runId);
  if (runContext) {
    runContext.replyLane = runLane;
  }
  let queuedUserMessagePersistedAcrossFallback = false;
  const continuationRecords: FallbackContinuationRecord[] = [];
  const messageToolDeliveryState: MessageToolDeliveryState = {
    toolCallIds: new Set(),
    completed: false,
  };
  const userTurnTranscriptRecorder =
    turn.followupRun.userTurnTranscriptRecorder ?? turn.opts?.userTurnTranscriptRecorder;
  const fastModeStartedAtMs = Date.now();
  const fastModeAutoProgressState: FastModeAutoProgressState = {
    offAnnounced: false,
    resetAnnounced: false,
  };
  const bootstrapContextRunKind = turn.followupRun.run.scheduledAutomation
    ? ("cron" as const)
    : ("default" as const);

  params.timing.logMilestoneIfSlow({
    runId: params.runId,
    sessionId: turn.followupRun.run.sessionId,
    sessionKey: turn.sessionKey,
    milestone: "before_model_fallback",
  });
  const selection = resolveModelFallbackOptions(params.effectiveRun, params.runtimeConfig);
  const speedEntry = turn.getActiveSessionEntry();
  const speedModel = resolveSessionSpeedModelRef(
    params.runtimeConfig,
    speedEntry,
    params.effectiveRun.agentId,
  );
  const fallbackOrigin = params.effectiveRun.hasAutoFallbackProvenance
    ? resolveFallbackOriginModel({ run: params.effectiveRun, fallbackStateEntry: speedEntry })
    : undefined;
  const beforePrompt =
    eventExecution &&
    scheduledNoticeStarts.get(eventExecution.onStarted)?.bind(undefined, params.runId);
  const runtimeSessionEntry = params.liveModelSwitchRuntimeEntry ?? speedEntry;
  const { effectiveRun, runtimeConfig } = params;
  const trigger = resolveReplyRunTrigger(turn);
  const pinnedHarnessId = resolveSessionPinnedHarnessId(runtimeSessionEntry);
  const resolveRuntimeOverride = (provider: string) =>
    resolveSessionRuntimeOverrideForProvider({
      provider,
      entry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
      cfg: runtimeConfig,
    });
  const explicitCli =
    trigger === "user" &&
    isExplicitCliSelection({
      modelOverrideSource: effectiveRun.modelOverrideSource,
      runtimeOverrideSource: params.liveModelSwitchRuntimeEntry
        ? "user"
        : speedEntry?.agentRuntimeOverrideSource,
      config: runtimeConfig,
      provider: effectiveRun.provider,
      model: effectiveRun.model,
      agentId: effectiveRun.agentId,
      authProfileId: effectiveRun.authProfileId,
      sessionRuntimeOverride: resolveRuntimeOverride(effectiveRun.provider),
      pinnedHarnessId,
    });
  const runCandidates = () =>
    runEmbeddedAgentEntry<EmbeddedAgentRunResult>({
      goalUsage: params.state.goalUsage,
      preparedRunAdmission: params.preparedRunAdmission,
      implicitChildSettlement: turn.implicitChildSettlement,
      modelResolve: {
        prompt: turn.commandBody,
        onDispatch: () => eventExecution?.onStarted(params.runId),
        awaitSessionDiffBaseline: turn.opts?.awaitSessionDiffBaseline,
        images: params.currentTurnImages.images,
        cwd: turn.followupRun.run.cwd,
        modelSelectionLocked: explicitCli || queuedRun.modelSelectionLocked,
        context: buildModelResolveContext({
          run: turn.followupRun.run,
          replyRoute: turn.followupRun,
          sessionCtx: turn.sessionCtx,
          hasRepliedRef: turn.opts?.hasRepliedRef,
          trigger,
        }),
      },
      selection: {
        ...buildRunEntrySelection(selection, turn.followupRun.run),
        sessionEntry: turn.getActiveSessionEntry(),
        pinnedHarnessId,
        onCliSlotSuspension: eventExecution?.execCompletion
          ? (suspension) => {
              params.state.cliSlotSuspension = suspension;
            }
          : undefined,
      },
      thinking: {
        ...buildRunEntryThinking(queuedRun, speedEntry?.thinkingLevel),
        runtimeSessionEntry,
      },
      identity: {
        runId: params.runId,
        agentId: turn.followupRun.run.agentId,
        sessionId: turn.followupRun.run.sessionId,
        sessionKey: turn.sessionKey,
        sessionLifecycleRevision: turn.getActiveSessionEntry()?.lifecycleRevision ?? null,
        lane: runLane,
      },
      harness: {
        workspaceDir: turn.followupRun.run.workspaceDir,
        sessionKey: turn.followupRun.run.runtimePolicySessionKey ?? turn.sessionKey,
        preparation: {
          kind: "measured",
          run: (prepare) => params.timing.measure("fallback_prepare_harness", prepare),
        },
        resolveRuntimeOverride,
        resolveAuthProfileId: (provider, model) =>
          resolveRunAuthProfile(
            resolveFallbackCandidateRun(params.effectiveRun, provider, model),
            provider,
            { config: params.runtimeConfig },
          ).authProfileId,
      },
      behavior: {
        kind: "channel-delivery",
        readDeliveryEvidence: () => ({
          hasRetryBlockedDelivery:
            turn.blockReplyPipeline?.hasRetryBlockedDelivery() === true ||
            params.directBlockDeliveries.some(hasBlockReplyDeliveryCustody),
          hasDirectlySentBlockReply: params.directBlockDeliveries.some(
            (delivery) => delivery.terminalDeliveryConfirmed === true,
          ),
          hasBlockReplyPipelineOutput: Boolean(
            turn.blockReplyPipeline?.hasBuffered() || turn.blockReplyPipeline?.didStream(),
          ),
        }),
      },
      sessionOverride: {
        kind: "reconcile-completed",
        reconcile: params.clearRecoveredAutoFallbackPrimaryProbe,
      },
      onAcceptedTerminal: () => {
        markReplyRunStep(turn.replyOperation, "accepted-turn-finalization");
        params.commitTerminalOutcome();
        return turn.replyOperation
          ? beginReplyOperationFinalizationWork(turn.replyOperation, RUN_STALE_TAKEOVER_MS)
          : undefined;
      },
      abortSignal: params.runAbortSignal,
      onFallbackStep: (step) => {
        emitAgentEvent({
          runId: params.runId,
          ...(turn.sessionKey ? { sessionKey: turn.sessionKey } : {}),
          stream: "lifecycle",
          data: { phase: "fallback_step", ...step },
        });
      },
      runCandidate: async (provider, model, runOptions) => {
        bindReplyFallbackSteeringRoute({
          operation: turn.replyOperation,
          provenance: runOptions.modelRoutingProvenance,
          route: { provider, model },
          config: params.runtimeConfig,
          workspaceDir: turn.followupRun.run.workspaceDir,
        });
        params.state.maintenanceAuthProfile = undefined;
        invalidateTurnCompactionContext(params.state.compaction);
        params.state.attemptedRuntimeProvider = provider;
        params.state.attemptedRuntimeModel = model;
        const useCliExecution = runOptions.route.kind === "cli";
        const candidateRun = resolveFallbackCandidateRun(params.effectiveRun, provider, model);
        bindSourceReplyDeliveryRuntime(candidateRun, sourceReplyDeliveryRuntime);
        const candidateSourceReplyDeliveryMode =
          sourceReplyDeliveryModeOrigin === "runtime_default" && useCliExecution
            ? (candidateRun.cliSessionBindingFacts?.sourceReplyDeliveryMode ?? "automatic")
            : sourceReplyDeliveryRuntime.currentMode;
        const applySourceReplyDeliveryModeBeforeInvocation =
          sourceReplyDeliveryModeOrigin !== "runtime_default" || useCliExecution;
        if (candidateSourceReplyDeliveryMode && applySourceReplyDeliveryModeBeforeInvocation) {
          sourceReplyDeliveryRuntime.applyMode(candidateRun, candidateSourceReplyDeliveryMode);
        }
        const { plan } = runOptions;
        const candidateAgentRuntime = plan.runtime;
        assertCronRuntimeAuthorityCandidate({
          authority: candidateRun.scheduledAutomation?.job.runtimeAuthority,
          candidateRuntime: candidateAgentRuntime,
          cliExecution: useCliExecution,
        });
        if (candidateRun.scheduledAutomation) {
          assertCronCandidateSandboxPlacement({
            ...resolveCronSandboxPlacement({
              cfg: params.runtimeConfig,
              agentId: candidateRun.agentId,
              sessionKey: candidateRun.sessionKey,
              preparedSessionEntry: turn.getActiveSessionEntry() ?? null,
            }),
            cliExecution: useCliExecution,
            executionProvider:
              runOptions.route.kind === "cli" ? runOptions.route.backend : provider,
          });
        }
        const candidateThinkLevel = plan.thinkLevel;
        const candidateFastMode = resolveRunFastModeForFallbackCandidate({
          run: candidateRun,
          config: params.runtimeConfig,
          provider,
          model,
          sessionEntry: speedEntry,
          sessionModel: speedModel,
        });
        const activeProbe = params.effectiveRun.autoFallbackPrimaryProbe;
        if (activeProbe && provider === activeProbe.provider && model === activeProbe.model) {
          markAutoFallbackPrimaryProbe({ probe: activeProbe, sessionKey: turn.sessionKey });
        }
        turn.opts?.onModelSelected?.({
          provider,
          model,
          thinkLevel: candidateThinkLevel,
          agentRuntime: candidateAgentRuntime,
          cliExecution: useCliExecution,
        });
        const route = runOptions.modelRoutingProvenance;
        const onBlockReply = turn.opts?.onBlockReply;
        if (
          onBlockReply &&
          !isInternalMessageChannel(turn.opts?.providerNoticeDeliveryChannel) &&
          route.stage === "fallback" &&
          !route.selectionChanged &&
          runOptions.previousAttempts?.length &&
          ((!useCliExecution && candidateAgentRuntime === "openclaw") ||
            !getAgentRunContext(params.runId)?.transcriptContinuation) &&
          !shouldPreserveUserFacingSessionStateForInputProvenance(queuedRun.inputProvenance)
        ) {
          const audience = resolveFallbackNoticeAudience(runtimeConfig, turn);
          if (audience.visible) {
            const notice = {
              selectedProvider: fallbackOrigin?.provider ?? route.requestedProvider,
              selectedModel: fallbackOrigin?.model ?? route.requestedModel,
              activeProvider: provider,
              activeModel: model,
              attempts: runOptions.previousAttempts.map((attempt) => ({
                ...attempt,
                reason: attempt.reason ?? ("unknown" as const),
              })),
              cfg: runtimeConfig,
              includeErrorDetails: audience.includeErrorDetails,
            };
            const transition = resolveFallbackTransition({
              ...notice,
              state: turn.getActiveSessionEntry(),
            });
            const text =
              transition.fallbackActive && transition.stateChanged && buildFallbackNotice(notice);
            if (text && text !== params.state.liveFallbackNotice) {
              try {
                const payload = markReplyPayloadForSourceSuppressionDelivery({
                  text,
                  isFallbackNotice: true,
                });
                const delivery = await deliverBlockReply(() => onBlockReply(payload));
                if (delivery.outcome === "delivered" || hasBlockReplyDeliveryCustody(delivery)) {
                  params.state.liveFallbackNotice = text;
                }
              } catch {
                params.runAbortSignal?.throwIfAborted();
              }
            }
          }
        }
        const runStart = params.createAgentRunStartCallbacks();
        let announcedFallback = false;
        const signalExecutionPhaseForCandidate: AgentFallbackCandidateCommonParams["signalExecutionPhaseForTyping"] =
          (info) => {
            runOptions.observeMeteredPhase?.(info.phase);
            const origin = fallbackOrigin ?? {
              provider: route.requestedProvider,
              model: route.requestedModel,
            };
            if (
              !announcedFallback &&
              !route.selectionChanged &&
              info.phase === "model_call_started" &&
              sameModelRoute({ provider, model }, info) &&
              (route.stage === "fallback" || fallbackOrigin?.persistedAutoFallback) &&
              !sameModelRoute(origin, info)
            ) {
              announcedFallback = true;
              emitAgentEvent({
                runId: params.runId,
                sessionKey: turn.sessionKey,
                stream: "lifecycle",
                data: {
                  phase: "fallback",
                  selectedProvider: origin.provider,
                  selectedModel: origin.model,
                  activeProvider: provider,
                  activeModel: model,
                  requestedFastMode: candidateFastMode.fastMode,
                  reason: route.fallbackReason,
                },
              });
            }
            if (
              params.state.compaction.count > 0 &&
              (info.phase === "model_call_started" || info.phase === "process_spawned")
            ) {
              params.state.postCompactionModelAttempted = true;
            }
            runStart.signalExecutionPhaseForTyping(info);
          };
        await turn.opts?.dashboardReadAdmission?.prepare?.();
        await readUserTurnPromptReactionSource(
          turn.followupRun.userTurnTranscriptRecorder,
        )?.prepare?.();
        const messageActionTurnCapability = turn.followupRun.run.scheduledAutomation
          ? params.scheduledMessageActionTurnCapability
          : mintReplyMessageActionTurnCapability(turn, params.runId);
        try {
          const common = {
            ...runOptions,
            ...params,
            turn,
            messageActionTurnCapability,
            candidateRun,
            preparedModelProfile: plan.preparedModelProfile,
            provider,
            model,
            candidateThinkLevel,
            candidateFastMode,
            runLane,
            suppressQueuedUserPersistenceForCandidate:
              (turn.followupRun.run.suppressNextUserMessagePersistence ?? false) ||
              queuedUserMessagePersistedAcrossFallback,
            userTurnTranscriptRecorder,
            notifyUserMessagePersisted: () => {
              queuedUserMessagePersistedAcrossFallback = true;
            },
            fastModeStartedAtMs,
            fastModeAutoProgressState,
            bootstrapContextRunKind,
            bootstrapPromptWarningSignaturesSeen: params.state.bootstrapPromptWarningSignaturesSeen,
            signalExecutionPhaseForTyping: signalExecutionPhaseForCandidate,
            prepareAgentRunStart: runStart.prepareAgentRunStart,
            notifyAgentRunStart: runStart.notifyAgentRunStart,
            notifyScheduledExecutionStarted: async (lifecycleBackstop, resolveSessionKey) => {
              try {
                if (beforePrompt) {
                  await eventExecution?.beforeStart?.();
                } else {
                  await eventExecution?.beforeScheduledStart?.(params.runId);
                }
                params.runAbortSignal?.throwIfAborted();
                turn.followupRun.run.internalEventExecution?.assertCurrent?.();
                const automation = turn.followupRun.run.scheduledAutomation;
                const sessionKey = resolveSessionKey();
                if (automation && sessionKey) {
                  automation.onExecutionStarted?.({
                    runId: params.runId,
                    sessionId: turn.followupRun.run.sessionId,
                    sessionKey,
                    provider,
                    model,
                    ...(runOptions.isFallbackRetry ? { isFallback: true } : {}),
                  });
                }
              } catch (error) {
                if (!runStart.hasAgentRunStarted()) {
                  lifecycleBackstop.note({
                    stream: "lifecycle",
                    data: { phase: "finishing", executionStarted: false, providerStarted: false },
                  });
                }
                throw error;
              }
            },
            preserveProgressCallbackStartOrder,
            onLifecycleBackstop: (backstop: AgentLifecycleTerminalBackstop) => {
              params.state.pendingLifecycleTerminal = { provider, model, backstop };
            },
            deferredLifecycle: params.state.deferredLifecycle,
          } satisfies AgentFallbackCandidateCommonParams;
          let result: EmbeddedAgentRunResult;
          if (runOptions.route.kind === "cli") {
            result = await runCliFallbackCandidate({
              ...common,
              cliExecutionProvider: runOptions.route.backend,
              lifecycleGeneration: params.state.lifecycleGeneration,
              onCompactionAccounting: (fact) => {
                if (fact.kind === "durable") {
                  params.state.sessionWriter = fact.target;
                }
                recordTurnCompaction(params.state.compaction, fact);
              },
            });
          } else {
            const candidate = await runEmbeddedFallbackCandidate({
              ...common,
              candidateAgentRuntime,
              candidateThinkingExplicit: plan.thinkingExplicit,
              getLifecycleGeneration: () => params.state.lifecycleGeneration,
              onLifecycleGeneration: (generation) => {
                params.state.lifecycleGeneration = generation;
              },
              messageToolDeliveryState,
              onCompactionFacts: ({ accounting, postCompactionModelAttempted }) => {
                if (accounting) {
                  if (accounting.kind === "durable") {
                    params.state.sessionWriter = accounting.target;
                  }
                  recordTurnCompaction(params.state.compaction, accounting);
                }
                params.state.postCompactionModelAttempted ||= postCompactionModelAttempted;
              },
            });
            params.state.maintenanceAuthProfile = candidate.maintenanceAuthProfile;
            params.state.compactionRequestBudget = candidate.compactionRequestBudget;
            // Continuation metadata is selected per winning candidate after all
            // candidates settle, so record this attempt's before returning it.
            recordFallbackContinuation(continuationRecords, {
              result: candidate.result,
              continueWorkRequests: candidate.continueWorkRequests,
              compactionTraceparent: candidate.compactionTraceparent,
              rawContinuationText: candidate.rawContinuationText,
            });
            result = candidate.result;
          }
          if (
            result.meta.agentMeta &&
            sameModelRoute({ provider, model }, result.meta.agentMeta) &&
            result.meta.providerStarted !== false &&
            candidateFastMode.fastMode !== undefined
          ) {
            result.meta.agentMeta.requestedFastMode = candidateFastMode.fastMode;
          }
          params.state.bootstrapPromptWarningSignaturesSeen = resolveBootstrapWarningSignaturesSeen(
            result.meta?.systemPromptReport,
          );
          return result;
        } finally {
          runStart.close();
          if (!params.scheduledMessageActionTurnCapability) {
            revokeMessageActionTurnCapability(messageActionTurnCapability);
          }
        }
      },
    });
  const entryResult = await params.timing.measure("model_fallback", () =>
    withScheduledNoticePrompt(params.runId, beforePrompt, runCandidates),
  );
  const continuation = selectFallbackContinuationMetadata(entryResult.result, continuationRecords);
  return {
    ...entryResult,
    result: {
      result: entryResult.result,
      continueWorkRequests: continuation.continueWorkRequests,
      compactionTraceparent: continuation.compactionTraceparent,
      rawContinuationText: continuation.rawContinuationText,
    } satisfies ContinuationWrappedRunResult,
  };
}

export type AgentFallbackCandidatesResult = Awaited<ReturnType<typeof runAgentFallbackCandidates>>;
