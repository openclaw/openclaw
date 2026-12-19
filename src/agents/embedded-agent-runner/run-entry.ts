import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import { assertRequiredWorkerSelection } from "../../config/required-worker-profile.js";
import { resolveCollapsedSessionAuthPinSource } from "../../config/sessions/auth-profile-override-provenance.js";
import { resolveWorkerPlacementCapabilities } from "../../gateway/worker-environments/placement-capabilities.js";
import {
  assertAgentRunLifecycleGenerationCurrent,
  captureAgentRunLifecycleGeneration,
  emitAgentEvent,
  emitAgentEventForRunContext,
} from "../../infra/agent-events.js";
import { getAgentRunContext } from "../../infra/agent-run-registry.js";
import { requireActivePluginRegistry } from "../../plugins/runtime.js";
import { modelKey } from "../../shared/model-key.js";
import { mergeAcceptedSessionSpawnsForRun } from "../accepted-session-spawn.js";
import { readPreparedRunOperatorAuthority } from "../admitted-run-context.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "../agent-runtime-id.js";
import { createAssistantErrorTranscript } from "../assistant-error-transcript.js";
import { isFailoverError, resolveModelFallbackError } from "../failover-error.js";
import { isFallbackCandidateSkipped } from "../fallback-skip-cache.js";
import { createContextEngineLogicalTurnLease } from "../harness/context-engine-logical-turn.js";
import {
  finalizeAcceptedContextEngineTurn,
  type ContextEngineTurnAttemptFacts,
} from "../harness/context-engine-turn-attempt.js";
import { resolveAgentHarnessPolicy } from "../harness/policy.js";
import { getRegisteredAgentHarness } from "../harness/registry.js";
import { ensureSelectedAgentHarnessPlugin } from "../harness/runtime-plugin.js";
import { selectAgentHarness } from "../harness/selection.js";
import { clearLiveModelSwitchPending } from "../live-model-switch.js";
import {
  candidateRunOptionPatch,
  forceFallbackRetryOptionPatch,
} from "../model-fallback-attempt-options.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import type {
  FallbackAttempt,
  ModelFallbackResultClassification,
} from "../model-fallback.types.js";
import { isOperatorAccessProgramAllowed } from "../operator-access-program.js";
import { withAgentPromptProjects } from "../prompt-projects.js";
import { settleFailedRequesterRun, settleRequesterRun } from "../requester-run-settlement.js";
import { resolveAgentRunAbortLifecycleFields } from "../run-termination.js";
import {
  resolveSessionPlacementExecutionMode,
  resolveSessionPlacementRuntimeOverride,
  sessionPlacementUsesWorkerInference,
  withRequiredSessionPlacement,
} from "../session-placement-admission.js";
import { resolveEffectiveAgentRuntime } from "../thinking-runtime.js";
import { buildCompletedAgentUsageMeta, mergeCompletedAgentUsage } from "./completed-usage.js";
import {
  didEmbeddedCyberFailoverTargetCommitWork,
  EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE,
  isEmbeddedCyberFailoverTargetUsable,
  recordEmbeddedCyberFailoverTargetUnavailable,
  resolveEmbeddedCyberFailoverConfig,
} from "./embedded-cyber-failover.js";
import {
  persistModelFallbackTranscriptNotice,
  persistAccessProgramTranscriptNotice,
  recordUltrafastFallbackNotice,
} from "./model-fallback-transcript.js";
import {
  classifyEmbeddedAgentRunResultForModelFallback,
  mergeEmbeddedAgentRunResultForModelFallbackExhaustion,
} from "./result-fallback-classifier.js";
import { resolveRunEntryModelSelection } from "./run-entry-model-selection.js";
import {
  buildRunEntryTerminal,
  canAdvanceContextEngineTurn,
  mergeRunEntryExecutionTrace,
  preserveFollowupResultForDelivery,
  resolveRunEntryTerminalOutcome,
} from "./run-entry-terminal.js";
import { releaseRunEntryTurnState } from "./run-entry-turn-state.js";
import type {
  EmbeddedAgentRunEntryParams,
  EmbeddedAgentRunEntryResult,
} from "./run-entry.types.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "./types.js";
import { createUsageAccumulator } from "./usage-accumulator.js";

export type { EmbeddedAgentRunEntryTerminal } from "./run-entry-terminal.js";
export type { RunEntryCandidateOptions } from "./run-entry.types.js";

type RunEntryCandidate<T> = {
  result: T;
  classification?: ModelFallbackResultClassification;
  turnAttempt?: ContextEngineTurnAttemptFacts;
};

/** Runs one logical turn across model candidates and advances only the accepted winner. */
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
    // Placement and asynchronous terminal cleanup have finished. Only this
    // accepted logical result may release children retained across candidates.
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
  const lifecycleGeneration = captureAgentRunLifecycleGeneration(params.identity.runId);
  const runContext = getAgentRunContext(params.identity.runId);
  const placementRuntime = await resolveSessionPlacementRuntimeOverride(params.identity);
  const placementExecutionMode = await resolveSessionPlacementExecutionMode(params.identity);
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
  const assertRemoteExecRuntime = (
    mode: "worker-turn" | "remote-exec" | undefined,
    provider: string,
    model: string,
    runtime: string | undefined,
  ) => {
    if (mode !== "remote-exec") {
      return;
    }
    const effectiveRuntime =
      runtime ??
      resolveEffectiveAgentRuntime({
        cfg: params.selection.cfg,
        provider,
        modelId: model,
        agentId: params.identity.agentId,
        sessionKey: params.harness.sessionKey,
        sessionEntry: params.selection.sessionEntry,
      });
    const executionMode = resolveWorkerPlacementCapabilities(effectiveRuntime).executionMode;
    if (executionMode === "remote-exec") {
      return;
    }
    // A plugin harness may not be registered until its candidate is prepared;
    // a registered harness without remote-exec support is already incompatible.
    if (
      executionMode === undefined &&
      effectiveRuntime !== OPENCLAW_AGENT_RUNTIME_ID &&
      getRegisteredAgentHarness(effectiveRuntime) === undefined
    ) {
      return;
    }
    throw new Error(
      `This session is placed on a remote-exec worker. ${provider}/${model} requires runtime ${effectiveRuntime}, which cannot continue on that placement; select a compatible runtime or move the session back to the Gateway.`,
    );
  };
  const resolveRuntimeOverride = (provider: string, model: string) => {
    const requestedRuntime = params.harness.resolveRuntimeOverride(provider, model);
    assertRequiredWorkerSelection(params.selection.cfg, { agentRuntime: requestedRuntime });
    const policy = resolveAgentHarnessPolicy(harnessContext(provider, model));
    const selectedRuntime = params.selection.cfg.cloudWorkers?.requiredProfile
      ? policy.runtime
      : requestedRuntime || !placementRuntime
        ? requestedRuntime
        : policy.runtimeSource === "implicit"
          ? placementRuntime
          : undefined;
    // A remote-exec placement owns the host and workspace. Native Gateway turns ignore
    // its node sandbox, so an incompatible fallback must fail instead of running locally.
    assertRemoteExecRuntime(placementExecutionMode, provider, model, selectedRuntime);
    return selectedRuntime;
  };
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
  const completedCandidates: Array<EmbeddedAgentMeta | undefined> = [];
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
  // Result classification and thrown errors must honor the same live delivery custody.
  const canFallback = committedSideEffect
    ? () => !committedSideEffect()
    : readChannelDeliveryEvidence
      ? () => {
          const evidence = readChannelDeliveryEvidence();
          return (
            !evidence.hasDirectlySentBlockReply &&
            !evidence.hasBlockReplyPipelineOutput &&
            !evidence.hasRetryBlockedDelivery
          );
        }
      : undefined;
  const hasCommittedSideEffect = canFallback ? () => !canFallback() : undefined;
  let recordedFallbackTarget: string | undefined;
  try {
    let capturedCyberRefusal:
      | { provider: string; model: string; authProfileId?: string }
      | undefined;
    const runFallbackSearch = async (
      selection: EmbeddedAgentRunEntryParams<T>["selection"],
      runOptions: {
        captureCyberRefusal?: boolean;
        forceFallbackRetry?: boolean;
        authProfileId?: string;
      } = {},
    ) => {
      const resolveCandidateRuntime = runOptions.forceFallbackRetry
        ? (provider: string, model: string) => {
            assertRemoteExecRuntime(
              placementExecutionMode,
              provider,
              model,
              OPENCLAW_AGENT_RUNTIME_ID,
            );
            return OPENCLAW_AGENT_RUNTIME_ID;
          }
        : resolveRuntimeOverride;
      let previousModel: string | undefined;
      let transition = 0;
      return runWithModelFallback<RunEntryCandidate<T>>({
        ...selection,
        ...params.identity,
        operatorAuthority,
        // Only the first initial candidate receives a hook reroute; stickiness must not bypass it.
        stickyRateLimitFallback:
          params.behavior.kind !== "maintenance" &&
          !hookOwnsFallbacks &&
          (!hookSelection ||
            (hookSelection.provider === params.selection.provider &&
              hookSelection.modelId === params.selection.model)),
        skipAuthProfileRuntime: await sessionPlacementUsesWorkerInference(params.identity),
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
              const resolvedHost = params.harness.resolveContextEngineHost?.(
                candidate.provider,
                candidate.model,
                agentHarnessRuntimeOverride,
              );
              const host =
                resolvedHost ??
                (() => {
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
              }) => ({
                result: mergeEmbeddedAgentRunResultForModelFallbackExhaustion({
                  latestResult: latestResult.result,
                  preferredResult: preferredResult.result,
                }) as T,
                turnAttempt: latestResult.turnAttempt,
              }),
            }),
        ...(canFallback ? { canFallbackAfterError: canFallback } : {}),
        run: async (provider, model, options) => {
          assistantErrorTranscript.clear();
          if (!options) {
            throw new Error("Model fallback attempt is missing routing provenance");
          }
          const isFallbackRetry = runOptions.forceFallbackRetry === true || candidateIndex > 0;
          // A hook-supplied chain owns subsequent candidates; legacy hooks may reroute each one.
          const resolvedModelSelection = runOptions.forceFallbackRetry
            ? { provider, modelId: model, fallbacksOverride: [] }
            : hookOwnsFallbacks
              ? { provider, modelId: model, fallbacksOverride: selection.fallbacksOverride }
              : candidateIndex === 0 && options.modelRoutingProvenance.stage === "initial"
                ? hookSelection
                : undefined;
          candidateIndex += 1;
          let contextEngineTurnCandidate: ContextEngineTurnAttemptFacts | undefined;
          let classified:
            | { result: EmbeddedAgentRunResult; value: ModelFallbackResultClassification }
            | undefined;
          const classifyResult = (result: EmbeddedAgentRunResult) => {
            // Custody can settle between classification and finalization; never cache its veto.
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
                  : classifyEmbeddedAgentRunResultForModelFallback({
                      result,
                      provider: agentMeta?.provider ?? provider,
                      model: agentMeta?.model ?? model,
                      ...readChannelDeliveryEvidence?.(),
                    });
              const effectiveClassification =
                params.behavior.kind === "followup-delivery"
                  ? preserveFollowupResultForDelivery(classification)
                  : classification;
              const cyberRefusal =
                effectiveClassification &&
                "code" in effectiveClassification &&
                effectiveClassification.code === EMBEDDED_CYBER_FAILOVER_TRIGGER_CODE;
              if (runOptions.captureCyberRefusal) {
                // Finalization can replace the result; only its current classification
                // may authorize escalation. Its physical model includes hook routing;
                // the fallback callback can still name the pre-hook candidate.
                const refusal = agentMeta?.providerRefusal;
                capturedCyberRefusal =
                  cyberRefusal &&
                  agentMeta &&
                  refusal?.accessProgram !== "daybreak_blue" &&
                  refusal?.accessProgram !== "daybreak_red"
                    ? {
                        provider: agentMeta.provider,
                        model: agentMeta.model,
                        authProfileId: refusal?.authProfileId,
                      }
                    : undefined;
              }
              classified = {
                result,
                value:
                  runOptions.captureCyberRefusal && cyberRefusal
                    ? undefined
                    : effectiveClassification,
              };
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
            assertRemoteExecRuntime(
              await resolveSessionPlacementExecutionMode(params.identity),
              provider,
              model,
              agentHarnessRuntimeOverride,
            );
            const result = await params.runCandidate(provider, model, {
              resolvedModelSelection,
              modelFallbacksOverride: selection.fallbacksOverride,
              agentHarnessRuntimeOverride,
              assistantErrorTranscript,
              // The original OpenAI refusal proves this turn's credential already
              // reached the provider. Keep a target-only entitlement rejection from
              // poisoning shared auth health for ordinary OpenAI model selection.
              // Fork (#32/#58) carries the candidate's named account and authored
              // reasoning level. Upstream #214049 runs the attempt with the configured
              // fallback account; keep that here too (an explicit `@profile` account
              // still wins) instead of relying on the attempt layer having resolved it.
              ...candidateRunOptionPatch({
                ...options,
                authProfileId: options.authProfileId || options.configuredFallbackProfileId,
              }),
              ...(runOptions.forceFallbackRetry ? forceFallbackRetryOptionPatch(runOptions) : {}),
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
            });
            // Classification may run repeatedly and the selected result can be replaced.
            // Account physical work once, only after a candidate returns its usage.
            attempted = result.meta.providerStarted === false ? undefined : result.meta.agentMeta;
            completedCandidates.push(result.meta.agentMeta);
            return {
              result,
              classification: classifyResult(result),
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
                // A skipped selection can be reported only when a hook could not have redirected it.
                const from =
                  previousModel ??
                  (!hookSelection || hookOwnsFallbacks
                    ? modelKey(selection.provider, selection.model)
                    : undefined);
                const planned = modelKey(provider, model);
                const backup = previousModel === actual && planned !== actual ? planned : undefined;
                if (
                  from &&
                  (from !== actual || backup) &&
                  (await persistModelFallbackTranscriptNotice(
                    params,
                    {
                      from,
                      to: actual,
                      backup,
                      reason: route.fallbackReason,
                      position: ++transition,
                      requestedFastMode: attempted.requestedFastMode,
                    },
                    assertCurrent,
                  )) &&
                  !backup
                ) {
                  recordedFallbackTarget = actual;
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
    const originalErrorTranscript = assistantErrorTranscript.snapshot();
    let fallbackResult = originalFallbackResult;
    let policyEscalated = false;
    const cyberFailover = resolveEmbeddedCyberFailoverConfig(params.selection.cfg);
    const target =
      capturedCyberRefusal && cyberFailover.mode === "auto" ? capturedCyberRefusal : null;
    // Access denials must not cool down ordinary calls to this same model.
    const authProfileId =
      capturedCyberRefusal?.authProfileId ?? params.selection.userLockedAuthProfileId;
    const authScope = `cyber-blue:${authProfileId ?? ""}`;
    if (
      capturedCyberRefusal &&
      target &&
      params.selection.cyberAccessProgram === undefined &&
      (!operatorAuthority?.modelPolicy || operatorAuthority.modelPolicy.allows(target)) &&
      isOperatorAccessProgramAllowed(operatorAuthority, "daybreak_blue") &&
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
      const restoreOriginalRefusal = () => {
        assistantErrorTranscript.restore(originalErrorTranscript);
        fallbackResult = {
          ...originalFallbackResult,
          result: { ...originalFallbackResult.result, turnAttempt: undefined },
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
        // Retain cancellation or committed work even when the policy retry failed.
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
              ...originalFallbackResult.attempts,
              {
                provider: capturedCyberRefusal.provider,
                model: capturedCyberRefusal.model,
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
        // Only an ordinary provider failure with no committed work can restore the
        // original refusal. Terminal stops and coordination failures must propagate.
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
    const abortFields =
      params.behavior.kind === "command-rpc"
        ? resolveAgentRunAbortLifecycleFields(params.abortSignal)
        : {};
    let candidateResult =
      abortFields.aborted === true
        ? ({
            ...fallbackResult.result.result,
            meta: {
              ...fallbackResult.result.result.meta,
              ...abortFields,
            },
          } as T)
        : fallbackResult.result.result;
    candidateResult.meta.modelFallbackTranscriptToModel = recordedFallbackTarget;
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
    const outcome = fallbackResult.outcome;
    // A completed fallback search can still return a failed or interrupted run.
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
        await params.sessionOverride.reconcile({
          provider: fallbackResult.provider,
          model: fallbackResult.model,
        });
      }
    };
    return { ...fallbackResult, result, terminal, settleSessionOverride };
  } finally {
    releaseRunEntryTurnState(params.identity.runId);
    try {
      assistantErrorTranscript.settle(failed && !params.abortSignal?.aborted);
    } finally {
      await contextEngineLogicalTurnLease.dispose();
    }
  }
}
