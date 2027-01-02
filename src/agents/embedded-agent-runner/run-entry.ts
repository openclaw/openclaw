import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { formatThinkingLevelClampNotice } from "../../auto-reply/thinking.shared.js";
import { assertRequiredWorkerSelection } from "../../config/required-worker-profile.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { buildGenericCliContextEngineHostSupport } from "../../context-engine/host-compat.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  captureAgentRunLifecycleGeneration,
  emitAgentEvent,
  emitAgentEventForRunContext,
} from "../../infra/agent-events.js";
import { readAutomationDisplayState } from "../../infra/agent-run-registry.automation.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import { isSubagentSessionKey } from "../../sessions/session-key-utils.js";
import { modelKey } from "../../shared/model-key.js";
import { mergeAcceptedSessionSpawnsForRun } from "../accepted-session-spawn.js";
import {
  assertRunModelAllowed,
  readPreparedRunOperatorAuthority,
  readRunAccessProgramPolicy,
} from "../admitted-run-context.js";
import { createAssistantErrorTranscript } from "../assistant-error-transcript.js";
import { resolveCliBackendConfig } from "../cli-backends.js";
import { isFailoverError, resolveModelFallbackError } from "../failover-error.js";
import { isFallbackCandidateSkipped } from "../fallback-skip-cache.js";
import { createContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import {
  finalizeAcceptedContextEngineTurn,
  type ContextEngineTurnAttemptFacts,
} from "../harness/context-engine-turn-attempt.js";
import { resolveAgentHarnessPolicy } from "../harness/policy.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { selectAgentHarness } from "../harness/selection.js";
import { clearLiveModelSwitchPending, LiveSessionModelSwitchError } from "../live-model-switch.js";
import { resolveModelCandidateChain } from "../model-fallback-candidates.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { forgetStickyRefusalFallback } from "../model-fallback-sticky.js";
import {
  isProviderRefusalFailoverCode,
  PROVIDER_REFUSAL_FAILOVER_LABEL,
  type FallbackAttempt,
  type ModelFallbackResultClassification,
} from "../model-fallback.types.js";
import { isOperatorAccessProgramAllowed } from "../operator-access-program.js";
import { withAgentPromptProjects } from "../prompt-projects.js";
import { settleFailedRequesterRun, settleRequesterRun } from "../requester-run-settlement.js";
import { resolveAgentRunAbortLifecycleFields } from "../run-termination.js";
import {
  resolveSessionPlacementRuntimeOverride,
  withRequiredSessionPlacement,
} from "../session-placement-admission.js";
import { buildCompletedAgentUsageMeta, mergeCompletedAgentUsage } from "./completed-usage.js";
import {
  hasVisibleAgentPayload,
  hasVisibleMessagingToolDelivery,
  resolveSourceReplyDelivery,
} from "./delivery-evidence.js";
import {
  didEmbeddedCyberFailoverTargetCommitWork,
  EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE,
  isEmbeddedCyberFailoverTargetUsable,
  isReplaySafeEmbeddedOpenAiCyberRefusal,
  isReplaySafeEmbeddedProviderRefusal,
  recordEmbeddedCyberFailoverTargetUnavailable,
  resolveEmbeddedCyberFailoverConfig,
} from "./embedded-cyber-failover.js";
import {
  persistModelFallbackTranscriptNotice,
  persistAccessProgramTranscriptNotice,
  recordUltrafastFallbackNotice,
} from "./model-fallback-transcript.js";
import {
  classifyEmbeddedRunnerResultForModelFallback,
  mergeEmbeddedAgentRunResultForModelFallbackExhaustion,
} from "./result-fallback-classifier.js";
import { observeCandidateGoalUsage } from "./run-entry-goal-usage.js";
import { resolveRunEntryModelSelection } from "./run-entry-model-selection.js";
import {
  createRunEntryCandidatePlanner,
  resolveRunEntryCandidateRoute,
} from "./run-entry-runtime.js";
import {
  buildRunEntryTerminal,
  canAdvanceContextEngineTurn,
  isUndeliveredQuietFinal,
  mergeRunEntryExecutionTrace,
  preserveFollowupResultForDelivery,
  resolveRunEntryTerminalOutcome,
} from "./run-entry-terminal.js";
import { releaseRunEntryTurnState } from "./run-entry-turn-state.js";
import type {
  EmbeddedAgentRunEntryParams,
  EmbeddedAgentRunEntryResult,
} from "./run-entry.types.js";
import type { RunModelWorkState } from "./run/retry-budget.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "./types.js";
import { createUsageAccumulator } from "./usage-accumulator.js";

export type { EmbeddedAgentRunEntryTerminal } from "./run-entry-terminal.js";
export type { RunEntryCandidateOptions } from "./run-entry.types.js";

type RunEntryCandidate<T> = {
  result: T;
  classification?: ModelFallbackResultClassification;
  turnAttempt?: ContextEngineTurnAttemptFacts;
};

export async function runEmbeddedAgentEntry<T extends EmbeddedAgentRunResult>(
  params: EmbeddedAgentRunEntryParams<T>,
): Promise<EmbeddedAgentRunEntryResult<T>> {
  const admission = params.preparedRunAdmission;
  const requester = {
    ...params.identity,
    preparedRunAdmission: admission,
    implicitChildSettlement: params.implicitChildSettlement,
    abortSignal: params.abortSignal,
  };
  try {
    assertRequiredWorkerSelection(params.selection.cfg, {
      agentRuntime: params.harness.resolveRuntimeOverride(
        params.selection.provider,
        params.selection.model,
      ),
    });
    const result = await withRequiredSessionPlacement(
      params.identity,
      {
        config: params.selection.cfg,
        assertCurrent: admission?.assertSourceCurrent,
        signal: params.abortSignal,
      },
      () => withAgentPromptProjects(() => runEmbeddedAgentEntryInternal(params)),
    );
    await settleRequesterRun(requester, result.result, () => admission?.assertSourceCurrent());
    return result;
  } catch (error) {
    throw await settleFailedRequesterRun(requester, error);
  }
}

async function runEmbeddedAgentEntryInternal<T extends EmbeddedAgentRunResult>(
  params: EmbeddedAgentRunEntryParams<T>,
): Promise<EmbeddedAgentRunEntryResult<T>> {
  const operatorAuthority = readPreparedRunOperatorAuthority(params.preparedRunAdmission);
  const runAdmission = { preparedRunAdmission: params.preparedRunAdmission };
  const modelPolicy = readRunAccessProgramPolicy(runAdmission)?.modelPolicy;
  const lifecycleGeneration = captureAgentRunLifecycleGeneration(params.identity.runId);
  const runContext = getAgentRunContext(params.identity.runId);
  const modelWorkState: RunModelWorkState = { hasModelWork: false };
  const placementRuntime = await resolveSessionPlacementRuntimeOverride(params.identity);
  const assertCurrent = () => {
    params.abortSignal?.throwIfAborted();
    params.preparedRunAdmission?.assertSourceCurrent();
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
  };
  assertCurrent();
  if (params.selection.sessionEntry?.liveModelSwitchPending) {
    const { sessionEntry, provider, model, userLockedAuthProfileId } = params.selection;
    const autoProfileId =
      resolveCollapsedSessionAuthPinSource(sessionEntry) === "auto"
        ? sessionEntry.authProfileOverride
        : undefined;
    await clearLiveModelSwitchPending({
      cfg: params.selection.cfg,
      sessionKey: params.identity.sessionKey,
      agentId: params.identity.agentId,
      defaultProvider: provider,
      defaultModel: model,
      expectedSelection: {
        provider,
        model,
        agentRuntimeOverride: params.harness.resolveRuntimeOverride(provider, model),
        authProfileId: userLockedAuthProfileId ?? autoProfileId,
        authProfileIdSource: userLockedAuthProfileId ? "user" : "auto",
      },
    });
  }
  const hookSelection = await resolveRunEntryModelSelection({
    ...params,
    workspaceDir: params.harness.workspaceDir,
    assertCurrent,
  });
  const hookOwnsFallbacks = hookSelection?.fallbacksOverride !== undefined;
  const stickySessionFallback =
    params.behavior.kind !== "maintenance" &&
    !hookOwnsFallbacks &&
    (!hookSelection ||
      (hookSelection.provider === params.selection.provider &&
        hookSelection.modelId === params.selection.model));
  const runSelection = params.modelResolve?.modelSelectionLocked
    ? { ...params.selection, fallbacksOverride: [] }
    : hookOwnsFallbacks && hookSelection
      ? {
          ...params.selection,
          provider: hookSelection.provider,
          model: hookSelection.modelId,
          fallbacksOverride: hookSelection.fallbacksOverride,
          requestedRouteResolution:
            hookSelection.provider !== params.selection.provider ||
            hookSelection.modelId !== params.selection.model
              ? ("raw" as const)
              : params.selection.requestedRouteResolution,
        }
      : params.selection;
  const harnessContext = (provider: string, modelId: string) => ({
    config: params.selection.cfg,
    provider,
    modelId,
    agentId: params.identity.agentId,
    sessionKey: params.harness.sessionKey,
  });
  const resolveRuntimeOverride = (provider: string, model: string) => {
    const requestedRuntime = params.harness.resolveRuntimeOverride(provider, model);
    assertRequiredWorkerSelection(params.selection.cfg, { agentRuntime: requestedRuntime });
    const policy = resolveAgentHarnessPolicy(harnessContext(provider, model));
    if (params.selection.cfg.cloudWorkers?.requiredProfile) {
      return policy.runtime;
    }
    if (
      runContext?.transcriptContinuation &&
      !requestedRuntime &&
      !placementRuntime &&
      !params.selection.pinnedHarnessId &&
      policy.runtime === "codex" &&
      policy.runtimeSource === "implicit" &&
      !policy.forcedByEnvironment
    ) {
      return "openclaw";
    }
    return requestedRuntime || !placementRuntime
      ? requestedRuntime
      : policy.runtimeSource === "implicit"
        ? placementRuntime
        : undefined;
  };
  const resolveCandidateRoute = (
    provider: string,
    model: string,
    sessionRuntimeOverride: string | undefined,
    configuredAuthProfileId: string | undefined,
  ) =>
    resolveRunEntryCandidateRoute({
      config: params.selection.cfg,
      provider,
      model,
      agentId: params.identity.agentId,
      authProfileId: params.harness.resolveAuthProfileId
        ? params.harness.resolveAuthProfileId(provider, model, configuredAuthProfileId)
        : configuredAuthProfileId,
      sessionRuntimeOverride,
      pinnedHarnessId: params.selection.pinnedHarnessId,
    });
  const planCandidate = createRunEntryCandidatePlanner({
    cfg: params.selection.cfg,
    requested: params.selection,
    agentId: params.identity.agentId,
    sessionKey: params.harness.sessionKey,
    sessionEntry: params.selection.sessionEntry,
    thinking: params.thinking,
  });
  const clearObservedModel = () => {
    const event = {
      ...params.identity,
      lifecycleGeneration,
      stream: "lifecycle",
      data: { phase: "model", provider: null, model: null },
    } as const;
    if (runContext) {
      emitAgentEventForRunContext(event, runContext);
    } else {
      emitAgentEvent(event);
    }
  };
  const awaitSessionDiffBaseline = params.modelResolve?.awaitSessionDiffBaseline;
  const contextEngineLogicalTurnLease = await createContextEngineLogicalTurnLease({
    identity: params.identity,
    config: params.selection.cfg,
    agentDir: params.selection.agentDir,
    workspaceDir: params.harness.workspaceDir,
    awaitSessionDiffBaseline: awaitSessionDiffBaseline
      ? async () => {
          await awaitSessionDiffBaseline();
          assertCurrent();
        }
      : undefined,
  });
  const assistantErrorTranscript = createAssistantErrorTranscript();
  let failed = true;
  let candidateIndex = 0;
  const completedCandidates: (EmbeddedAgentMeta | undefined)[] = [];
  const goalUsage = params.goalUsage ?? {};
  const committedSideEffect =
    params.behavior.kind === "command-rpc" ? params.behavior.hasCommittedSideEffect : undefined;
  const readChannelDeliveryEvidence =
    params.behavior.kind === "channel-delivery" ? params.behavior.readDeliveryEvidence : undefined;
  const preparedHarnessRuntimes = new Set<string>();
  const prepareHarnessRuntime = async (candidate: {
    provider: string;
    model: string;
    agentHarnessRuntimeOverride?: string;
  }) => {
    assistantErrorTranscript.clear();
    const key = [
      candidate.provider,
      candidate.model,
      candidate.agentHarnessRuntimeOverride ?? "",
    ].join("\0");
    if (preparedHarnessRuntimes.has(key)) {
      return;
    }
    const prepare = () =>
      ensureSelectedAgentHarnessPlugin({
        ...harnessContext(candidate.provider, candidate.model),
        agentHarnessId: candidate.agentHarnessRuntimeOverride,
        agentHarnessRuntimeOverride: candidate.agentHarnessRuntimeOverride,
        workspaceDir: params.harness.workspaceDir,
        pluginRegistry: requireActivePluginRegistry(),
      });
    await (params.harness.preparation.kind === "measured"
      ? params.harness.preparation.run(prepare)
      : prepare());
    preparedHarnessRuntimes.add(key);
  };
  const hasRetryBlockingOutput = () => {
    const evidence = readChannelDeliveryEvidence?.();
    return (
      evidence !== undefined &&
      (evidence.hasDirectlySentBlockReply ||
        evidence.hasBlockReplyPipelineOutput ||
        evidence.hasRetryBlockedDelivery)
    );
  };
  const canFallback = committedSideEffect
    ? () => !committedSideEffect()
    : readChannelDeliveryEvidence
      ? ({ error }: { error?: unknown } = {}) => {
          if (
            error instanceof LiveSessionModelSwitchError &&
            resolveCandidateRoute(
              error.provider,
              error.model,
              error.agentRuntimeOverride,
              error.authProfileId,
            ).kind === "cli"
          ) {
            return false;
          }
          if (runContext?.transcriptContinuation) {
            return true;
          }
          return !hasRetryBlockingOutput();
        }
      : undefined;
  const hasCommittedSideEffect = canFallback ? () => !canFallback() : undefined;
  const pendingNotices: Parameters<typeof persistModelFallbackTranscriptNotice>[1][] = [];
  const persistFallbackNotices = async () => {
    let recorded: string | undefined;
    for (const notice of pendingNotices.splice(0)) {
      if (
        (await persistModelFallbackTranscriptNotice(params, notice, assertCurrent)) &&
        !notice.backup
      ) {
        recorded = notice.to;
      }
    }
    return recorded;
  };
  const candidateErrorTranscripts = new WeakMap<
    EmbeddedAgentRunResult,
    ReturnType<typeof assistantErrorTranscript.snapshot>
  >();
  try {
    let capturedCyberRefusal:
      | {
          provider: string;
          model: string;
          authProfileId?: string;
          original?: {
            result: T;
            errorTranscript: ReturnType<typeof assistantErrorTranscript.snapshot>;
          };
        }
      | undefined;
    const cyberFailover = resolveEmbeddedCyberFailoverConfig(params.selection.cfg);
    const runFallbackSearch = async (
      selection: EmbeddedAgentRunEntryParams<T>["selection"],
      runOptions: {
        captureCyberRefusal?: boolean;
        forceFallbackRetry?: boolean;
        authProfileId?: string;
      } = {},
    ) => {
      const resolveCandidateRuntime = runOptions.forceFallbackRetry
        ? () => "openclaw"
        : resolveRuntimeOverride;
      let previousModel: string | undefined;
      let transition = 0;
      return runWithModelFallback<RunEntryCandidate<T>>({
        ...selection,
        ...params.identity,
        operatorAuthority,
        modelPolicy,
        stickyRefusalFallback: cyberFailover.mode === "auto",
        stickySessionFallback,
        abortSignal: params.abortSignal,
        resolveAgentHarnessRuntimeOverride: resolveCandidateRuntime,
        prepareCandidateChain: async (candidates) => {
          for (const candidate of candidates) {
            try {
              const agentHarnessRuntimeOverride = resolveCandidateRuntime(
                candidate.provider,
                candidate.model,
              );
              await prepareHarnessRuntime({
                provider: candidate.provider,
                model: candidate.model,
                ...(agentHarnessRuntimeOverride ? { agentHarnessRuntimeOverride } : {}),
              });
              const route = resolveCandidateRoute(
                candidate.provider,
                candidate.model,
                agentHarnessRuntimeOverride,
                candidate.configuredFallbackProfileId,
              );
              const backend =
                route.kind === "cli"
                  ? resolveCliBackendConfig(route.backend, params.selection.cfg, {
                      agentId: params.identity.agentId,
                    })
                  : undefined;
              const host =
                route.kind === "cli"
                  ? buildGenericCliContextEngineHostSupport({
                      backendId: backend?.id ?? route.backend,
                      ...(backend?.contextEngineHostCapabilities
                        ? { capabilities: backend.contextEngineHostCapabilities }
                        : {}),
                    })
                  : (() => {
                      const harness = selectAgentHarness({
                        ...harnessContext(candidate.provider, candidate.model),
                        agentHarnessRuntimeOverride,
                      });
                      return {
                        id: `agent-harness:${harness.id}`,
                        label: `agent harness "${harness.id}"`,
                        capabilities: harness.contextEngineHostCapabilities ?? [],
                      };
                    })();
              contextEngineLogicalTurnLease.selectForHost({
                host,
                operation: "agent-run",
                requiresDurableCommit: false,
              });
            } catch {
              contextEngineLogicalTurnLease.degradeBeforeStart(
                "a model fallback candidate harness could not be validated before dispatch",
              );
              return;
            }
          }
        },
        prepareAgentHarnessRuntime: prepareHarnessRuntime,
        startsOver: async () => {
          if (!(await modelWorkState.offline) || params.abortSignal?.aborted) {
            return false;
          }
          modelWorkState.offline = undefined;
          modelWorkState.waitsForNetwork = true;
          return true;
        },
        onFallbackStep: params.onFallbackStep,
        ...(params.behavior.kind === "maintenance"
          ? {}
          : {
              classifyResult: ({ result }: { result: RunEntryCandidate<T> }) =>
                result.result.meta.modelFallbackStopReason
                  ? { stopReason: result.result.meta.modelFallbackStopReason }
                  : canFallback?.() === false
                    ? undefined
                    : result.classification,
              mergeExhaustedResult: ({
                latestResult,
                preferredResult,
              }: {
                latestResult: RunEntryCandidate<T>;
                preferredResult: RunEntryCandidate<T>;
              }) => {
                const preferredTranscript = candidateErrorTranscripts.get(preferredResult.result);
                if (
                  preferredTranscript &&
                  preferredTranscript !== assistantErrorTranscript.snapshot()
                ) {
                  assistantErrorTranscript.restore(preferredTranscript);
                }
                return {
                  result: mergeEmbeddedAgentRunResultForModelFallbackExhaustion({
                    latestResult: latestResult.result,
                    preferredResult: preferredResult.result,
                  }) as T,
                  turnAttempt: latestResult.turnAttempt,
                };
              },
            }),
        canFallbackAfterError: ({ error }) => {
          if (
            error instanceof LiveSessionModelSwitchError &&
            ((selection.sessionEntry?.spawnDepth ?? 0) > 0 ||
              isSubagentSessionKey(params.identity.sessionKey))
          ) {
            return false;
          }
          return canFallback?.({ error }) ?? true;
        },
        run: async (provider, model, options) => {
          assistantErrorTranscript.clear();
          if (!options) {
            throw new Error("Model fallback attempt is missing routing provenance");
          }
          const isFallbackRetry = runOptions.forceFallbackRetry === true || candidateIndex > 0;
          const isRequestedRoute =
            runOptions.captureCyberRefusal === true &&
            options.modelRoutingProvenance.stage === "initial";
          const resolvedModelSelection = runOptions.forceFallbackRetry
            ? { provider, modelId: model, fallbacksOverride: [] }
            : hookOwnsFallbacks
              ? { provider, modelId: model, fallbacksOverride: selection.fallbacksOverride }
              : (candidateIndex === 0 || modelWorkState.waitsForNetwork) &&
                  options.modelRoutingProvenance.stage === "initial"
                ? hookSelection
                : undefined;
          candidateIndex += 1;
          let contextEngineTurnCandidate: ContextEngineTurnAttemptFacts | undefined;
          let classified:
            | { result: EmbeddedAgentRunResult; value: ModelFallbackResultClassification }
            | undefined;
          const classifyResult = (result: EmbeddedAgentRunResult) => {
            if (canFallback?.() === false) {
              if (runOptions.captureCyberRefusal) {
                capturedCyberRefusal = undefined;
              }
              return undefined;
            }
            if (!classified || classified.result !== result) {
              if (params.preparedRunAdmission) {
                const accepted = mergeAcceptedSessionSpawnsForRun(
                  params.preparedRunAdmission.operationalRunInstance,
                  result.acceptedSessionSpawns,
                );
                if (accepted.length) {
                  result.acceptedSessionSpawns = accepted;
                }
              }
              const agentMeta = result.meta.agentMeta;
              const classification =
                params.behavior.kind === "maintenance"
                  ? undefined
                  : classifyEmbeddedRunnerResultForModelFallback({
                      result,
                      provider: agentMeta?.provider ?? provider,
                      model: agentMeta?.model ?? model,
                      ...readChannelDeliveryEvidence?.(),
                    });
              const refusalFailover =
                classification &&
                "code" in classification &&
                isProviderRefusalFailoverCode(classification.code);
              const accessProgram = agentMeta?.providerRefusal?.accessProgram;
              const allowedClassification =
                refusalFailover &&
                (cyberFailover.mode === "off" ||
                  accessProgram === "daybreak_blue" ||
                  accessProgram === "daybreak_red")
                  ? undefined
                  : classification;
              const effectiveClassification =
                params.behavior.kind === "followup-delivery"
                  ? preserveFollowupResultForDelivery(allowedClassification)
                  : allowedClassification;
              const cyberRefusal =
                Boolean(effectiveClassification) &&
                refusalFailover &&
                isReplaySafeEmbeddedOpenAiCyberRefusal({
                  provider: agentMeta?.provider ?? provider,
                  result,
                });
              if (isRequestedRoute) {
                capturedCyberRefusal =
                  cyberRefusal && agentMeta
                    ? {
                        provider: agentMeta.provider,
                        model: agentMeta.model,
                        authProfileId: agentMeta.providerRefusal?.authProfileId,
                      }
                    : undefined;
              }
              classified = { result, value: effectiveClassification };
            }
            return classified.value;
          };
          let attempted:
            | {
                provider?: string;
                model?: string;
                requestedFastMode?: FastMode;
                cyberAccessProgramFallback?: EmbeddedAgentMeta["cyberAccessProgramFallback"];
              }
            | undefined;
          try {
            const agentHarnessRuntimeOverride = resolveCandidateRuntime(provider, model);
            const route = resolveCandidateRoute(
              provider,
              model,
              agentHarnessRuntimeOverride,
              runOptions.forceFallbackRetry ? undefined : options.configuredFallbackProfileId,
            );
            const target = route.kind === "embedded" ? resolvedModelSelection : undefined;
            // A hook can redirect the first attempt without replacing the fallback chain.
            // Planning can open the target's native catalog before model setup runs.
            let planningTarget = { provider, model };
            if (target && (target.provider !== provider || target.modelId !== model)) {
              const [redirected] = resolveModelCandidateChain({
                cfg: selection.cfg,
                agentId: params.identity.agentId,
                provider: target.provider,
                model: target.modelId,
                requestedRouteResolution: "raw",
                fallbacksOverride: [],
                manifestPlugins: selection.manifestPlugins,
              });
              assertRunModelAllowed(runAdmission, redirected);
              if (!redirected) {
                throw new Error(
                  "The model hook did not select a usable model. Check its provider and model overrides.",
                );
              }
              planningTarget = redirected;
            }
            const plan = await planCandidate(
              planningTarget.provider,
              planningTarget.model,
              agentHarnessRuntimeOverride,
            );
            let meteredWorkStarted = false;
            const candidate = { runtime: plan.runtime, cli: route.kind === "cli" };
            const result = await params
              .runCandidate(provider, model, {
                modelWorkState,
                previousAttempts: options.previousAttempts,
                observeMeteredPhase: (phase) => {
                  if (phase === "assistant_output_started" || phase === "tool_execution_started") {
                    modelWorkState.hasModelWork = true;
                    modelWorkState.offline = undefined;
                    modelWorkState.waitsForNetwork = undefined;
                  }
                  if (
                    phase === "model_call_started" ||
                    phase === "assistant_output_started" ||
                    phase === "tool_execution_started"
                  ) {
                    meteredWorkStarted = true;
                  }
                },
                resolvedModelSelection,
                modelFallbacksOverride: selection.fallbacksOverride,
                agentHarnessRuntimeOverride,
                plan,
                route,
                assistantErrorTranscript,
                ...(runOptions.forceFallbackRetry
                  ? {
                      authProfileFailurePolicy: "local" as const,
                      cyberAccessProgram: "daybreak_blue" as const,
                      authProfileId: runOptions.authProfileId,
                    }
                  : { authProfileId: options.configuredFallbackProfileId }),
                classifyResult,
                allowTransientCooldownProbe: options.allowTransientCooldownProbe,
                releaseUnstartedProbe: options.releaseUnstartedProbe,
                isFinalFallbackAttempt: options.isFinalFallbackAttempt,
                isFallbackRetry,
                modelRoutingProvenance: runOptions.forceFallbackRetry
                  ? {
                      ...options.modelRoutingProvenance,
                      stage: "fallback",
                      fallbackReason: "unknown",
                    }
                  : options.modelRoutingProvenance,
                contextEngineLogicalTurnLease,
                onContextEngineTurnCandidate: (facts) => {
                  contextEngineTurnCandidate = facts;
                },
              })
              .catch((error: unknown) => {
                observeCandidateGoalUsage(goalUsage, { ...candidate, meteredWorkStarted, error });
                throw error;
              });
            observeCandidateGoalUsage(goalUsage, {
              ...candidate,
              meta: result.meta,
              meteredWorkStarted,
            });
            if (params.thinking) {
              const thinking = result.meta.requestShaping?.thinking ?? plan.thinkLevel;
              const thinkingClamp = formatThinkingLevelClampNotice({
                requested: plan.requestedThinkLevel,
                effective: thinking,
                provider: result.meta.agentMeta?.provider ?? provider,
                model: result.meta.agentMeta?.model ?? model,
              });
              if (thinkingClamp) {
                result.meta.requestShaping = {
                  ...result.meta.requestShaping,
                  thinking,
                  thinkingClamp,
                };
              }
            }
            attempted = result.meta.providerStarted === false ? undefined : result.meta.agentMeta;
            completedCandidates.push(result.meta.agentMeta);
            if (
              runContext?.transcriptContinuation &&
              result.meta.providerRefusalHandoff &&
              isReplaySafeEmbeddedProviderRefusal(result) &&
              !hasRetryBlockingOutput()
            ) {
              runContext.transcriptContinuation = undefined;
            }
            const classification = classifyResult(result);
            if (classification) {
              candidateErrorTranscripts.set(result, assistantErrorTranscript.snapshot());
            }
            if (isRequestedRoute && capturedCyberRefusal) {
              capturedCyberRefusal.original = {
                result,
                errorTranscript: assistantErrorTranscript.snapshot(),
              };
            }
            return {
              result,
              classification,
              turnAttempt: contextEngineTurnCandidate,
            };
          } catch (error) {
            if (
              isFailoverError(error) &&
              (error.rawError || error.status || error.timeout?.providerStarted)
            ) {
              attempted = error;
            }
            throw error;
          } finally {
            clearObservedModel();
            if (attempted?.provider && attempted.model) {
              if (attempted.cyberAccessProgramFallback) {
                await persistAccessProgramTranscriptNotice(
                  params,
                  {
                    ...attempted.cyberAccessProgramFallback,
                    provider: attempted.provider,
                    model: attempted.model,
                  },
                  assertCurrent,
                );
              }
              const actual = modelKey(attempted.provider, attempted.model);
              const route = options.modelRoutingProvenance;
              if (route.stage === "fallback" && !runOptions.forceFallbackRetry) {
                const from =
                  previousModel ??
                  (!hookSelection || hookOwnsFallbacks
                    ? modelKey(selection.provider, selection.model)
                    : undefined);
                const planned = modelKey(provider, model);
                const backup = previousModel === actual && planned !== actual ? planned : undefined;
                if (from && (from !== actual || backup)) {
                  pendingNotices.push({
                    from,
                    to: actual,
                    backup,
                    reason: route.fallbackReason,
                    ...(route.fallbackAfterRefusal
                      ? { reasonLabel: PROVIDER_REFUSAL_FAILOVER_LABEL }
                      : {}),
                    position: ++transition,
                    requestedFastMode: attempted.requestedFastMode,
                  });
                }
              }
              previousModel = actual;
            }
          }
        },
      });
    };

    const originalFallbackResult = await runFallbackSearch(runSelection, {
      captureCyberRefusal: true,
    });
    let fallbackResult = originalFallbackResult;
    let policyEscalated = false;
    if (
      originalFallbackResult.outcome !== "exhausted" ||
      originalFallbackResult.result.result.meta.aborted === true
    ) {
      capturedCyberRefusal = undefined;
    }
    const target =
      capturedCyberRefusal && cyberFailover.mode === "auto" ? capturedCyberRefusal : null;
    const authProfileId =
      capturedCyberRefusal?.authProfileId ?? params.selection.userLockedAuthProfileId;
    const authScope = `cyber-blue:${authProfileId ?? ""}`;
    if (
      capturedCyberRefusal &&
      target &&
      params.selection.cyberAccessProgram === undefined &&
      modelPolicy?.allows(target) !== false &&
      isOperatorAccessProgramAllowed(readRunAccessProgramPolicy(runAdmission), "daybreak_blue") &&
      !isFallbackCandidateSkipped({
        sessionId: params.identity.sessionId,
        provider: target.provider,
        model: target.model,
        authScope,
      })
    ) {
      const recordTargetUnavailable = (attempts: FallbackAttempt[]) =>
        recordEmbeddedCyberFailoverTargetUnavailable({
          sessionId: params.identity.sessionId,
          target,
          authScope,
          attempts,
          cooloffMs: cyberFailover.cooloffMs,
        });
      const original = capturedCyberRefusal.original;
      const restoreOriginalRefusal = () => {
        if (original) {
          assistantErrorTranscript.restore(original.errorTranscript);
        }
        fallbackResult = {
          ...originalFallbackResult,
          ...(original ? { provider: target.provider, model: target.model } : {}),
          result: {
            ...originalFallbackResult.result,
            result: original?.result ?? originalFallbackResult.result.result,
            turnAttempt: undefined,
          },
        };
      };
      try {
        const targetFallbackResult = await runFallbackSearch(
          {
            ...params.selection,
            provider: target.provider,
            model: target.model,
            requestedRouteResolution: "resolved",
            userLockedAuthProfileId: authProfileId,
            fallbacksOverride: [],
          },
          { forceFallbackRetry: true, authProfileId },
        );
        const usable =
          targetFallbackResult.outcome === "completed" &&
          isEmbeddedCyberFailoverTargetUsable(targetFallbackResult.result.result);
        if (!usable) {
          recordTargetUnavailable(targetFallbackResult.attempts);
        }
        const targetResult = targetFallbackResult.result.result;
        if (
          usable ||
          targetResult.meta.aborted === true ||
          didEmbeddedCyberFailoverTargetCommitWork(targetResult) ||
          hasCommittedSideEffect?.() === true
        ) {
          policyEscalated = usable;
          fallbackResult = {
            ...targetFallbackResult,
            attempts: [
              ...originalFallbackResult.attempts.filter(
                (attempt) =>
                  !isProviderRefusalFailoverCode(attempt.code) ||
                  attempt.provider !== target.provider ||
                  attempt.model !== target.model,
              ),
              {
                provider: target.provider,
                model: target.model,
                error: "OpenAI cyber policy refusal",
                reason: "unknown",
                code: EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE,
              },
              ...targetFallbackResult.attempts,
            ],
          };
        } else {
          restoreOriginalRefusal();
        }
      } catch (error) {
        const resolution = resolveModelFallbackError(error, {
          provider: target.provider,
          model: target.model,
          sessionId: params.identity.sessionId,
          lane: params.identity.lane,
        });
        if (resolution.kind !== "failover" || hasCommittedSideEffect?.() === true) {
          throw error;
        }
        if (resolution.error.reason === "auth" || resolution.error.reason === "auth_permanent") {
          recordTargetUnavailable([
            {
              provider: target.provider,
              model: target.model,
              error: resolution.error.message,
              reason: resolution.error.reason,
              code: resolution.error.code,
            },
          ]);
        }
        restoreOriginalRefusal();
      }
    }
    const outcome = fallbackResult.outcome;
    const finalResult = fallbackResult.result.result;
    let quietFinal =
      outcome === "completed" &&
      !params.abortSignal?.aborted &&
      isUndeliveredQuietFinal(
        finalResult,
        readAutomationDisplayState(params.identity.runId) === "quiet",
      ) &&
      resolveRunEntryTerminalOutcome({ result: finalResult, fallbackExhausted: false }).status ===
        "ok" &&
      !committedSideEffect?.();
    if (quietFinal && pendingNotices.length && params.behavior.kind === "channel-delivery") {
      const delivery = params.behavior.readDeliveryEvidence();
      quietFinal =
        !delivery.hasDirectlySentBlockReply &&
        !((await params.behavior.settleBlockReplies?.()) ?? delivery.hasBlockReplyPipelineOutput);
    }
    let recordedFallbackTarget =
      !quietFinal && pendingNotices.length ? await persistFallbackNotices() : undefined;
    if (policyEscalated && recordedFallbackTarget) {
      const selectedModel = modelKey(fallbackResult.provider, fallbackResult.model);
      if (
        recordedFallbackTarget !== selectedModel &&
        (await persistModelFallbackTranscriptNotice(
          params,
          {
            from: recordedFallbackTarget,
            to: selectedModel,
            restored: true,
            position: 0,
            requestedFastMode: finalResult.meta.agentMeta?.requestedFastMode,
          },
          assertCurrent,
        ))
      ) {
        recordedFallbackTarget = selectedModel;
      }
    }
    const abortFields =
      params.behavior.kind === "command-rpc"
        ? resolveAgentRunAbortLifecycleFields(params.abortSignal)
        : {};
    let candidateResult =
      abortFields.aborted === true
        ? ({
            ...finalResult,
            meta: {
              ...finalResult.meta,
              ...abortFields,
            },
          } as T)
        : finalResult;
    candidateResult.meta.modelFallbackTranscriptToModel = recordedFallbackTarget;
    if (
      stickySessionFallback &&
      (candidateResult.meta.agentMeta?.providerRefusal ||
        candidateResult.meta.error ||
        candidateResult.meta.aborted === true)
    ) {
      forgetStickyRefusalFallback(params.identity.sessionId);
    }
    const servedMeta = candidateResult.meta.agentMeta;
    const ultrafastFallback =
      servedMeta?.ultrafastFallback && servedMeta.provider && servedMeta.model
        ? {
            model: modelKey(servedMeta.provider, servedMeta.model),
            speed: servedMeta.ultrafastFallback,
          }
        : undefined;
    if (
      candidateResult.meta.aborted !== true &&
      (ultrafastFallback || params.selection.sessionEntry?.ultrafastFallbackNotice)
    ) {
      candidateResult.meta.ultrafastFallbackNotice = await recordUltrafastFallbackNotice(
        params,
        ultrafastFallback,
        assertCurrent,
      );
    }
    if (completedCandidates.length > 1 && candidateResult.meta.agentMeta) {
      const usage = createUsageAccumulator();
      const diagnosticUsage = createUsageAccumulator();
      await mergeCompletedAgentUsage({
        usage,
        diagnosticUsage,
        agentMetas: completedCandidates,
        config: params.selection.cfg,
        agentDir: params.selection.agentDir,
      });
      candidateResult = {
        ...candidateResult,
        meta: {
          ...candidateResult.meta,
          agentMeta: {
            ...candidateResult.meta.agentMeta,
            ...buildCompletedAgentUsageMeta(usage, diagnosticUsage),
          },
        },
      };
    }
    const terminalOutcome = resolveRunEntryTerminalOutcome({
      result: candidateResult,
      fallbackExhausted: outcome === "exhausted",
    });
    failed = terminalOutcome.status === "error";
    const result = mergeRunEntryExecutionTrace({
      result: candidateResult,
      config: params.selection.cfg,
      terminalStatus: terminalOutcome.status,
      provider: fallbackResult.provider,
      model: fallbackResult.model,
      requestedProvider: params.selection.provider,
      requestedModel: params.selection.model,
      fallbackAttempts: fallbackResult.attempts,
      ...(policyEscalated
        ? {
            providerPolicyRetry: {
              category: "cyber",
              provider: fallbackResult.provider,
              model: fallbackResult.model,
            } as const,
          }
        : {}),
    });
    const terminal = buildRunEntryTerminal({
      result,
      outcome: terminalOutcome,
      behavior: params.behavior,
      runId: params.identity.runId,
      requested: { provider: params.selection.provider, model: params.selection.model },
      sessionId: params.identity.sessionId,
    });
    const acceptedTerminal =
      !params.abortSignal?.aborted &&
      canAdvanceContextEngineTurn({
        result,
        fallbackOutcome: outcome,
        terminal,
      });
    const releaseAcceptedTerminalWork = acceptedTerminal
      ? await params.onAcceptedTerminal?.()
      : undefined;
    try {
      if (acceptedTerminal && fallbackResult.result.turnAttempt) {
        await finalizeAcceptedContextEngineTurn({
          config: params.selection.cfg,
          facts: fallbackResult.result.turnAttempt,
          lease: contextEngineLogicalTurnLease,
        });
      }
    } finally {
      if (typeof releaseAcceptedTerminalWork === "function") {
        releaseAcceptedTerminalWork();
      }
    }
    let sessionOverrideSettled = false;
    const settleSessionOverride = async () => {
      if (sessionOverrideSettled) {
        return;
      }
      sessionOverrideSettled = true;
      if (
        !policyEscalated &&
        outcome === "completed" &&
        params.sessionOverride.kind === "reconcile-completed"
      ) {
        await params.sessionOverride.reconcile(
          { provider: fallbackResult.provider, model: fallbackResult.model },
          async ({ activeModel: from, selectedModel: to }) => {
            const served = servedMeta?.runtimeModelSelection ?? servedMeta;
            if (
              params.behavior.kind !== "command-rpc" ||
              !acceptedTerminal ||
              quietFinal ||
              params.privateCompletion ||
              !served ||
              from === to ||
              to !== buildModelCatalogRef(served.provider, served.model) ||
              to !== buildModelCatalogRef(fallbackResult.provider, fallbackResult.model) ||
              result.meta.failureSignal ||
              result.meta.replayInvalid ||
              result.payloads?.some((payload) => payload.isError) ||
              !(
                hasVisibleAgentPayload(result, {
                  requireTerminalContent: true,
                  includeReasoningPayloads: false,
                }) ||
                hasVisibleMessagingToolDelivery(result) ||
                resolveSourceReplyDelivery(result) === "delivered"
              )
            ) {
              return false;
            }
            if (result.meta.modelFallbackTranscriptToModel === to) {
              return true;
            }
            const recorded = await persistModelFallbackTranscriptNotice(
              params,
              {
                from,
                to,
                restored: true,
                position: 0,
                requestedFastMode: servedMeta?.requestedFastMode,
              },
              assertCurrent,
            );
            if (recorded) {
              result.meta.modelFallbackTranscriptToModel = to;
            }
            return recorded;
          },
        );
      }
    };
    return { ...fallbackResult, ...goalUsage, result, terminal, quietFinal, settleSessionOverride };
  } catch (error) {
    await persistFallbackNotices();
    throw error;
  } finally {
    releaseRunEntryTurnState(params.identity.runId);
    try {
      assistantErrorTranscript.settle(failed && !params.abortSignal?.aborted);
    } finally {
      await contextEngineLogicalTurnLease.dispose();
    }
  }
}
