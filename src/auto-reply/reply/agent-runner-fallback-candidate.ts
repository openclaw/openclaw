import { markAutoFallbackPrimaryProbe } from "../../agents/agent-scope.js";
import { resolveBootstrapWarningSignaturesSeen } from "../../agents/bootstrap-budget.js";
import { resolveCliBackendConfig } from "../../agents/cli-backends.js";
import { runEmbeddedAgentEntry } from "../../agents/embedded-agent-runner/run-entry.js";
import type { FastModeAutoProgressState } from "../../agents/fast-mode.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import { resolveSessionSpeedModelRef } from "../../agents/session-model-ref.js";
import { resolveSessionRuntimeOverrideForProvider } from "../../agents/session-runtime-compat.js";
import { resolveCandidateAgentRuntime } from "../../agents/thinking-runtime.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import {
  assertCronCandidateSandboxPlacement,
  assertCronRuntimeAuthorityCandidate,
  resolveCronSandboxPlacement,
} from "../../cron/isolated-agent/run-admission.js";
import { revokeMessageActionTurnCapability } from "../../gateway/message-action-turn-capability.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { RUN_STALE_TAKEOVER_MS } from "../../logging/diagnostic-run-activity.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { CommandLane } from "../../process/lanes.js";
import { readUserTurnPromptReactionSource } from "../../sessions/user-turn-transcript-admission.js";
import { sameModelRoute } from "../../shared/model-key.js";
import { formatThinkingLevelClampNotice } from "../thinking.shared.js";
import type { AgentLifecycleTerminalBackstop } from "./agent-lifecycle-terminal.js";
import { runCliFallbackCandidate } from "./agent-runner-cli-candidate.js";
import {
  invalidateTurnCompactionContext,
  recordTurnCompaction,
} from "./agent-runner-compaction-accounting.js";
import { resolveFallbackOriginModel } from "./agent-runner-core.js";
import { runEmbeddedFallbackCandidate } from "./agent-runner-embedded-candidate.js";
import type { MessageToolDeliveryState } from "./agent-runner-event-handler.js";
import type { EmbeddedAgentRunResult } from "./agent-runner-execution.types.js";
import { bindReplyFallbackSteeringRoute } from "./agent-runner-fallback-authority.js";
import type {
  AgentFallbackCandidateCommonParams,
  AgentFallbackCycleParams,
} from "./agent-runner-fallback-cycle.types.js";
import { buildRunEntrySelection } from "./agent-runner-run-params.js";
import { resolveReplyCandidateRuntime } from "./agent-runner-runtime.js";
import {
  buildModelResolveContext,
  mintReplyMessageActionTurnCapability,
  resolveModelFallbackOptions,
  resolveRunFastModeForFallbackCandidate,
  resolveRunThinkingForFallbackCandidate,
} from "./agent-runner-utils.js";
import { hasBlockReplyDeliveryCustody } from "./block-reply-delivery.js";
import { beginReplyOperationFinalizationWork } from "./reply-run-finalization-lease.js";
import { resolveReplyRunTrigger } from "./reply-turn-kind.js";
import {
  bindSourceReplyDeliveryRuntime,
  createSourceReplyDeliveryRuntime,
  readSourceReplyDeliveryRuntime,
  type SourceReplyDeliveryRuntimeOptions,
} from "./source-reply-delivery-runtime.js";

/** Runs the provider/model fallback candidates while preserving cross-candidate delivery state. */
export async function runAgentFallbackCandidates(params: AgentFallbackCycleParams) {
  const turn = params.turn;
  let previousModelProfile = turn.followupRun.run.preparedModelProfile;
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
  sourceReplyDeliveryRuntime.track(turn.followupRun.run);
  if (turn.opts) {
    sourceReplyDeliveryRuntime.track(turn.opts);
  }
  bindSourceReplyDeliveryRuntime(turn.followupRun.run, sourceReplyDeliveryRuntime);
  const sourceReplyDeliveryModeOrigin = sourceReplyDeliveryRuntime.origin;
  const preserveProgressCallbackStartOrder = turn.opts?.preserveProgressCallbackStartOrder === true;
  const runLane = turn.followupRun.run.scheduledAutomation
    ? CommandLane.CronNested
    : turn.followupRun.run.internalEventExecution
      ? turn.followupRun.run.inputProvenance?.sourceTool === "restart"
        ? CommandLane.RestartRecovery
        : CommandLane.CronNested
      : CommandLane.Main;
  let queuedUserMessagePersistedAcrossFallback = false;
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
  const sessionThinkLevel = speedEntry?.thinkingLevel;
  const resolveCandidateRuntime = (
    provider: string,
    model: string,
    sessionRuntimeOverride: string | undefined,
    attemptAuthProfileId?: string,
  ) =>
    resolveReplyCandidateRuntime({
      run: params.effectiveRun,
      config: params.runtimeConfig,
      provider,
      model,
      sessionEntry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
      sessionRuntimeOverride,
      attemptAuthProfileId,
    });
  return params.timing.measure("model_fallback", () =>
    runEmbeddedAgentEntry<EmbeddedAgentRunResult>({
      preparedRunAdmission: params.preparedRunAdmission,
      implicitChildSettlement: turn.implicitChildSettlement,
      modelResolve: {
        prompt: turn.commandBody,
        onDispatch: () => turn.followupRun.run.internalEventExecution?.onStarted(params.runId),
        awaitSessionDiffBaseline: turn.opts?.awaitSessionDiffBaseline,
        images: params.currentTurnImages.images,
        cwd: turn.followupRun.run.cwd,
        modelSelectionLocked: turn.followupRun.run.modelSelectionLocked,
        context: buildModelResolveContext({
          run: turn.followupRun.run,
          replyRoute: turn.followupRun,
          sessionCtx: turn.sessionCtx,
          hasRepliedRef: turn.opts?.hasRepliedRef,
          trigger: resolveReplyRunTrigger(turn),
        }),
      },
      selection: {
        ...buildRunEntrySelection(selection, turn.followupRun.run),
        sessionEntry: turn.getActiveSessionEntry(),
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
        resolveRuntimeOverride: (provider) =>
          resolveSessionRuntimeOverrideForProvider({
            provider,
            entry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
            cfg: params.runtimeConfig,
          }),
        resolveContextEngineHost: (provider, model, runtimeOverride) => {
          const runtime = resolveCandidateRuntime(provider, model, runtimeOverride);
          if (!runtime.useCliExecution) {
            return undefined;
          }
          const backend = resolveCliBackendConfig(
            runtime.cliExecutionProvider,
            params.runtimeConfig,
            { agentId: turn.followupRun.run.agentId },
          );
          return buildGenericCliContextEngineHostSupport({
            backendId: backend?.id ?? runtime.cliExecutionProvider,
            ...(backend?.contextEngineHostCapabilities
              ? { capabilities: backend.contextEngineHostCapabilities }
              : {}),
          });
        },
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
        const runtime = params.timing.measureSync("fallback_resolve_runtime", () =>
          resolveCandidateRuntime(
            provider,
            model,
            runOptions.agentHarnessRuntimeOverride,
            runOptions.authProfileId,
          ),
        );
        const candidateRun = runtime.candidateRun;
        bindSourceReplyDeliveryRuntime(candidateRun, sourceReplyDeliveryRuntime);
        // CLI prompts are fixed to their session binding, so dispatch must publish that
        // same stable mode or a valid assistant reply can be silently suppressed.
        const candidateSourceReplyDeliveryMode =
          sourceReplyDeliveryModeOrigin === "runtime_default" && runtime.useCliExecution
            ? (candidateRun.cliSessionBindingFacts?.sourceReplyDeliveryMode ?? "automatic")
            : sourceReplyDeliveryRuntime.currentMode;
        const applySourceReplyDeliveryModeBeforeInvocation =
          sourceReplyDeliveryModeOrigin !== "runtime_default" || runtime.useCliExecution;
        if (candidateSourceReplyDeliveryMode && applySourceReplyDeliveryModeBeforeInvocation) {
          sourceReplyDeliveryRuntime.applyMode(candidateRun, candidateSourceReplyDeliveryMode);
        }
        const candidateAgentRuntime = resolveCandidateAgentRuntime({
          cfg: params.runtimeConfig,
          provider,
          modelId: model,
          agentId: turn.followupRun.run.agentId,
          sessionKey: turn.followupRun.run.runtimePolicySessionKey ?? turn.sessionKey,
          sessionEntry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
          agentRuntime: runOptions.agentHarnessRuntimeOverride,
        });
        assertCronRuntimeAuthorityCandidate({
          authority: candidateRun.scheduledAutomation?.job.runtimeAuthority,
          candidateRuntime: candidateAgentRuntime,
          cliExecution: runtime.useCliExecution,
        });
        if (candidateRun.scheduledAutomation) {
          assertCronCandidateSandboxPlacement({
            ...resolveCronSandboxPlacement({
              cfg: params.runtimeConfig,
              agentId: candidateRun.agentId,
              sessionKey: candidateRun.sessionKey,
              preparedSessionEntry: turn.getActiveSessionEntry() ?? null,
            }),
            cliExecution: runtime.useCliExecution,
            executionProvider: runtime.cliExecutionProvider,
          });
        }
        const thinkingModel = findModelInCatalog(
          turn.followupRun.run.thinkingCatalog ?? [],
          provider,
          model,
        );
        const preparedModelProfile = prepareCandidateModelProfile({
          provider,
          modelId: model,
          wireModelId: thinkingModel?.id,
          modelParams: thinkingModel?.params,
          runtime: candidateAgentRuntime,
          policy: resolveProviderModelProfilePolicy({ provider }),
          previous: previousModelProfile,
        });
        previousModelProfile = preparedModelProfile;
        const queuedRun = turn.followupRun.run;
        const candidateThinking = resolveRunThinkingForFallbackCandidate({
          cfg: params.runtimeConfig,
          provider,
          modelId: model,
          catalog: queuedRun.thinkingCatalog,
          agentId: queuedRun.agentId,
          agentRuntime: candidateAgentRuntime,
          run: queuedRun,
          sessionThinkLevel,
          preparedModelProfile,
          sessionKey: queuedRun.runtimePolicySessionKey ?? turn.sessionKey,
          sessionEntry: params.liveModelSwitchRuntimeEntry ?? turn.getActiveSessionEntry(),
          // A chain entry's reasoning level applies to this entry's attempt.
          thinkingOverride: runOptions.thinking,
        });
        const candidateThinkLevel = candidateThinking.level;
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
          cliExecution: runtime.useCliExecution,
        });
        const runStart = params.createAgentRunStartCallbacks();
        let announcedFallback = false;
        const signalExecutionPhaseForCandidate: AgentFallbackCandidateCommonParams["signalExecutionPhaseForTyping"] =
          (info) => {
            const route = runOptions.modelRoutingProvenance;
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
            preparedModelProfile,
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
                await turn.followupRun.run.internalEventExecution?.beforeScheduledStart?.(
                  params.runId,
                );
                params.runAbortSignal?.throwIfAborted();
                turn.followupRun.run.internalEventExecution?.assertCurrent?.();
                const automation = turn.followupRun.run.scheduledAutomation;
                // Embedded execution resolves its current key after admission; CLI keeps its captured key.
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
          if (runtime.useCliExecution) {
            result = await runCliFallbackCandidate({
              ...common,
              cliExecutionProvider: runtime.cliExecutionProvider,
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
              candidateThinkingExplicit: candidateThinking.thinkingExplicit,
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
          const thinking = result.meta.requestShaping?.thinking ?? candidateThinkLevel;
          const thinkingClamp = formatThinkingLevelClampNotice({
            requested: candidateThinking.requestedLevel,
            effective: thinking,
            provider: result.meta.agentMeta?.provider ?? provider,
            model: result.meta.agentMeta?.model ?? model,
          });
          if (thinkingClamp) {
            result = {
              ...result,
              meta: {
                ...result.meta,
                requestShaping: { ...result.meta.requestShaping, thinking, thinkingClamp },
              },
            };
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
    }),
  );
}

export type AgentFallbackCandidatesResult = Awaited<ReturnType<typeof runAgentFallbackCandidates>>;
