import { prepareThinkingPolicy, type ThinkLevel } from "../../../auto-reply/thinking.js";
import { resolveProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../../plugins/provider-model-profiles.js";
import type { CommandQueueTaskDeadline } from "../../../process/command-queue.types.js";
import type { AuthProfileStore } from "../../auth-profiles.js";
import { isAgentHarnessV3 } from "../../harness/types.js";
import { resolvePreparedModelThinkingCompat } from "../../model-catalog-lookup.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import type { PreparedCandidateModelProfile } from "../../model-profile.types.js";
import type { PreparedModelRuntimeSnapshot } from "../../prepared-model-runtime.js";
import { resolveProviderEndpoint } from "../../provider-attribution.js";
import { getModelProviderRequestRouteFacts } from "../../provider-request-config.js";
import {
  hasPreparedAuthAttemptModelMetadata,
  resolveCredentialScopedAuthAttemptModelDecision,
} from "../../runtime-plan/credential-scoped-model.js";
import {
  canRunPreparedAgentRuntimeAuthAttempt,
  createAuthProfileCooldownError,
} from "../../runtime-plan/prepare-auth.js";
import type { PreparedAgentRuntimeAuthAttempt } from "../../runtime-plan/types.js";
import { log } from "../logger.js";
import {
  createEmbeddedRunAuthController,
  createEmbeddedAuthProfileAdmission,
  type EmbeddedRunAuthState,
} from "./auth-controller.js";
import { prepareEmbeddedRunAuthPlan } from "./auth-plan.js";
import { createScopedAuthProfileStore } from "./auth-store.js";
import type { RunEmbeddedAgentInternalParams } from "./internal-params.js";
import { resolveEmbeddedRunEffectiveModel, selectEmbeddedRunHarness } from "./model-harness.js";
import { resolveEmbeddedRunModelSetup } from "./model-setup.js";
import type { RunEmbeddedAgentParams } from "./params.js";
import { resolveAttemptThinkLevel } from "./runtime-resolution.js";
import type { EmbeddedRunThinking } from "./types.js";

type AttemptThinkingDecision = {
  thinking: EmbeddedRunThinking;
  projectThinkingLevel?: ReturnType<typeof prepareThinkingPolicy>["providerLevel"];
  retryOnLevel?: ThinkLevel;
  canRetryThinkingLevel: (level: ThinkLevel) => boolean;
};

export async function prepareEmbeddedRunTransport(input: {
  assertCurrent: () => void;
  getAuthDeadline?: () => CommandQueueTaskDeadline | undefined;
  runParams: RunEmbeddedAgentInternalParams;
  sessionAdmission?: Parameters<typeof resolveEmbeddedRunModelSetup>[0]["sessionAdmission"];
  provider: string;
  modelId: string;
  agentDir: string;
  workspaceDir: string;
  globalLane: string;
  hookRunner: Parameters<typeof resolveEmbeddedRunModelSetup>[0]["hookRunner"];
  hookContext: Parameters<typeof resolveEmbeddedRunModelSetup>[0]["hookContext"];
  markStartupStage: (stage: string) => void;
  notifyExecutionPhase: (
    phase: Parameters<NonNullable<RunEmbeddedAgentParams["onExecutionPhase"]>>[0]["phase"],
    context?: Omit<Parameters<NonNullable<RunEmbeddedAgentParams["onExecutionPhase"]>>[0], "phase">,
  ) => void;
  fallbackConfigured: boolean;
  rateLimitRotation?: Parameters<typeof prepareEmbeddedRunAuthPlan>[0]["rateLimitRotation"];
  preparedModelRuntime?: PreparedModelRuntimeSnapshot;
  refreshTransport?: {
    provider: string;
    modelId: string;
    api: string;
    harnessId: string;
    preparedModelProfile: PreparedCandidateModelProfile;
    thinkingDecision: AttemptThinkingDecision;
  };
}) {
  const params = input.runParams;
  const modelSetup = await resolveEmbeddedRunModelSetup({
    assertCurrent: input.assertCurrent,
    runParams: params,
    sessionAdmission: input.sessionAdmission,
    provider: input.provider,
    modelId: input.modelId,
    agentDir: input.agentDir,
    workspaceDir: input.workspaceDir,
    globalLane: input.globalLane,
    hookRunner: input.hookRunner,
    hookContext: input.hookContext,
    onHooksResolved: () => input.markStartupStage("hooks"),
    preparedModelRuntime: input.preparedModelRuntime,
  });
  const pluginMetadataSnapshot = input.preparedModelRuntime?.metadataSnapshot;
  const {
    provider,
    modelId,
    requestedModelId,
    modelSelectionChangedByHook,
    requestStreamTransportOverrides,
    expectedHarnessArtifact,
    pinnedHarnessId,
    nativeModelOwned,
    observedRoutes,
    nativeSessionRuntime,
    modelConfigProvider,
    model,
    authStorage,
    modelRegistry,
  } = modelSetup;
  let agentHarness = modelSetup.agentHarness;
  let preparedThinkingCapabilityReady = false;
  const resolveEffectiveModel = (candidate: typeof model) =>
    resolveEmbeddedRunEffectiveModel({
      runParams: params,
      provider,
      modelConfigProvider,
      modelId,
      agentHarnessId: agentHarness.id,
      runtimeModel: candidate,
      nativeModelOwned,
      requestStreamTransportOverrides,
      pinnedHarnessId,
    });
  let resolvedRuntimeModel = resolveEffectiveModel(model);
  const models: EmbeddedRunAuthState["models"] = {
    runtime: model,
    effective: resolvedRuntimeModel.effectiveModel,
  };
  const applyResolvedRuntimeModel = (
    candidate: typeof model,
    resolvedCandidate?: ReturnType<typeof resolveEffectiveModel>,
  ) => {
    const preparedThinkingCompat = preparedThinkingCapabilityReady
      ? resolvePreparedModelThinkingCompat({
          capability: params.modelThinkingCapability,
          model: candidate,
          agentRuntime: agentHarness.id,
        })
      : undefined;
    const resolvedModel = preparedThinkingCompat
      ? { ...candidate, compat: { ...candidate.compat, ...preparedThinkingCompat } }
      : candidate;
    resolvedRuntimeModel =
      resolvedModel === candidate && resolvedCandidate
        ? resolvedCandidate
        : resolveEffectiveModel(resolvedModel);
    models.runtime = resolvedModel;
    models.effective = resolvedRuntimeModel.effectiveModel;
  };
  const selectHarness = (
    candidate: typeof model,
    attempts?: readonly PreparedAgentRuntimeAuthAttempt[],
  ) =>
    nativeSessionRuntime?.auth === "native"
      ? nativeSessionRuntime.harness
      : selectEmbeddedRunHarness({
          runParams: params,
          provider,
          modelId,
          model: candidate,
          attempts,
          requestStreamTransportOverrides,
          pinnedHarnessId,
        });
  const assertRefreshTarget = () => {
    const expected = input.refreshTransport;
    if (
      expected &&
      (provider !== expected.provider ||
        modelId !== expected.modelId ||
        models.effective.api !== expected.api ||
        agentHarness.id !== expected.harnessId ||
        nativeModelOwned ||
        requestStreamTransportOverrides)
    ) {
      throw new Error("Connection recovery cannot change the admitted model or harness.");
    }
  };
  assertRefreshTarget();
  input.markStartupStage("model-resolution");
  input.notifyExecutionPhase("model_resolution", { provider, model: modelId });

  agentHarness = nativeModelOwned ? agentHarness : selectHarness(models.effective);
  let pluginHarnessOwnsTransport = agentHarness.id !== "openclaw";
  const preparedAuthPlan = await prepareEmbeddedRunAuthPlan({
    assertCurrent: input.assertCurrent,
    rateLimitRotation: input.rateLimitRotation,
    runParams: params,
    provider,
    modelId,
    model,
    agentDir: input.agentDir,
    workspaceDir: input.workspaceDir,
    requestStreamTransportOverrides,
    nativeModelOwned,
    observedRoutes,
    nativeSessionRuntime,
    authStorage,
    modelRegistry,
    preparedModelRuntime: input.preparedModelRuntime,
    requireConfiguredTransportAuth: input.refreshTransport !== undefined,
    getAgentHarness: () => agentHarness,
    setAgentHarness: (nextHarness) => {
      agentHarness = nextHarness;
      pluginHarnessOwnsTransport = agentHarness.id !== "openclaw";
    },
    getRuntimeModel: () => models.runtime,
    getEffectiveModel: () => models.effective,
    applyResolvedRuntimeModel,
    selectHarnessForPreparedAttempts: selectHarness,
  });
  assertRefreshTarget();
  const {
    attemptAuthProfileStore,
    lockedProfileId,
    preferredProfileId,
    providerUsesProfileScopedModelMetadata,
    materializeAuthPlan,
    materializeAuthPlanUncached,
    preparedAuthAttempts,
  } = preparedAuthPlan;
  let { activePreparedAuthPlan } = preparedAuthPlan;
  preparedThinkingCapabilityReady = true;
  applyResolvedRuntimeModel(models.runtime);
  const prepareProviderRuntimeHandle = () => {
    const routeFacts = getModelProviderRequestRouteFacts(models.effective);
    const fallbackEndpointClass = routeFacts
      ? undefined
      : resolveProviderEndpoint(models.effective.baseUrl, pluginMetadataSnapshot?.owners)
          .endpointClass;
    const providerOwner =
      routeFacts?.providerOwner ??
      (fallbackEndpointClass &&
      !["default", "invalid", "local", "custom"].includes(fallbackEndpointClass)
        ? fallbackEndpointClass
        : undefined);
    return {
      ...resolveProviderRuntimePluginHandle({
        provider,
        providerOwner,
        modelId,
        config: params.config,
        workspaceDir: input.workspaceDir,
        env: process.env,
        ...(pluginMetadataSnapshot ? { pluginMetadataSnapshot } : {}),
      }),
      modelId,
      prepared: true as const,
    };
  };
  let providerRuntimeHandle = prepareProviderRuntimeHandle();
  const prepareModelProfile = (previous?: PreparedCandidateModelProfile) => {
    // A supervised native connection selects its own model. Its prompt owner
    // validates the profile once that identity is known, not against this outer route.
    if (nativeSessionRuntime?.auth === "native") {
      return undefined;
    }
    return (
      input.refreshTransport?.preparedModelProfile ??
      prepareCandidateModelProfile({
        config: params.config,
        agentId: params.agentId,
        provider,
        modelId,
        wireModelId: models.effective.id,
        selectedModel: models.effective,
        modelParams: models.effective.params,
        runtime: agentHarness.id,
        policy: resolveProviderModelProfilePolicy({
          provider,
          runtimeHandle: providerRuntimeHandle,
        }),
        previous,
      })
    );
  };
  let preparedModelProfile = prepareModelProfile(params.preparedModelProfile);
  const genericCompactionRecoveryAllowed =
    !pluginHarnessOwnsTransport && !params.disableCompactionRecovery;
  const profileCandidates = preparedAuthAttempts.map((attempt) => attempt.profileId);
  const profileCooldownError = () =>
    createAuthProfileCooldownError({
      store: attemptAuthProfileStore,
      provider,
      modelId,
      profileIds: profileCandidates.filter((id): id is string => Boolean(id)),
      authAliasLookupParams: {
        config: params.config,
        workspaceDir: input.workspaceDir,
        metadataSnapshot: pluginMetadataSnapshot,
      },
    });
  const forwardedPluginHarnessProfileId = pluginHarnessOwnsTransport
    ? activePreparedAuthPlan.forwardedAuthProfileId
    : undefined;
  const nativeThinking =
    nativeSessionRuntime?.auth === "native" &&
    nativeSessionRuntime.harness === agentHarness &&
    isAgentHarnessV3(agentHarness);
  const resolveAttemptThinking = (rotated: boolean): AttemptThinkingDecision => {
    if (nativeThinking) {
      const level = params.thinkingExplicit === false ? undefined : params.thinkLevel;
      return {
        thinking: { kind: "native", ...(level === undefined ? {} : { requestedLevel: level }) },
        canRetryThinkingLevel: () => false,
      };
    }
    const activeModel = models.effective;
    const policy = prepareThinkingPolicy({
      provider,
      model: modelId,
      catalogResolver: () => activeModel,
      agentRuntime: agentHarness.id,
      preparedModelProfile,
    });
    const level = resolveAttemptThinkLevel({
      requested:
        params.thinkingExplicit === false
          ? undefined
          : (params.requestedThinkLevel ?? params.thinkLevel),
      admittedLevel: params.thinkLevel,
      rotated: rotated || preparedAuthPlan.resumedRotation,
      modelSelectionChangedByHook,
      config: params.config,
      agentId: params.agentId,
      provider,
      modelId,
      model: activeModel,
      agentRuntime: agentHarness.id,
      preparedModelProfile,
      policy,
    });
    return {
      thinking: { kind: "resolved", level },
      projectThinkingLevel:
        agentHarness.id === "openclaw" &&
        activeModel.provider === provider &&
        activeModel.id === modelId
          ? policy.providerLevel
          : undefined,
      retryOnLevel: policy.retryOnLevel,
      canRetryThinkingLevel: policy.canRetry,
    };
  };
  const authState: EmbeddedRunAuthState = {
    models,
    apiKeyInfo: null,
    lastProfileId: undefined,
    runtimeAuthState: null,
    runtimeAuthRefreshCancelled: false,
    profileIndex: 0,
  };
  const pluginHarnessOwnsAuthBootstrap =
    pluginHarnessOwnsTransport && agentHarness.authBootstrap === "harness";
  const preparedApiKeyRoute = activePreparedAuthPlan.modelRoute?.authRequirement === "api-key";
  const pluginHarnessHasPreparedApiKeyAttempt = preparedAuthAttempts.some(
    (attempt) => attempt.plan.modelRoute?.authRequirement === "api-key",
  );
  const pluginHarnessNeedsOpenClawAuthBootstrap =
    pluginHarnessOwnsTransport &&
    (preparedApiKeyRoute ||
      (!pluginHarnessOwnsAuthBootstrap &&
        preparedAuthAttempts.some((attempt) => attempt.kind !== "implicit")));
  const findPreparedAuthAttempt = (profileId: string | undefined, attemptIndex?: number) => {
    const attempt =
      attemptIndex === undefined
        ? preparedAuthAttempts.find((candidate) => candidate.profileId === profileId)
        : preparedAuthAttempts[attemptIndex];
    return attempt?.profileId === profileId ? attempt : undefined;
  };
  let preparedProfileAttempted = preparedAuthPlan.priorProfileAttempted;
  const prepareAuthAttempt = async (attempt: (typeof preparedAuthAttempts)[number]) => {
    if (
      !canRunPreparedAgentRuntimeAuthAttempt({
        attempt,
        priorProfileAttempted: preparedProfileAttempted,
      })
    ) {
      throw profileCooldownError();
    }
    const modelDecision = resolveCredentialScopedAuthAttemptModelDecision({
      attempt,
      priorProfileAttempted: preparedProfileAttempted,
      requestedProfileId: params.authProfileId,
      providerUsesProfileScopedModelMetadata,
    });
    const nextRuntimeModel = modelDecision.shouldMaterialize
      ? modelDecision.forceResolve
        ? await materializeAuthPlanUncached(attempt.plan, true)
        : await materializeAuthPlan(attempt.plan)
      : models.runtime;
    const nextResolvedModel = resolveEffectiveModel(nextRuntimeModel);
    const nextHarness = selectHarness(nextResolvedModel.effectiveModel, preparedAuthAttempts);
    if (nextHarness.id !== agentHarness.id) {
      throw new Error(
        `Prepared auth retry changed the selected agent harness for ${provider}/${modelId}.`,
      );
    }
    preparedProfileAttempted ||= attempt.kind === "profile";
    return {
      runtimeModel: nextRuntimeModel,
      authRequirement: modelDecision.authRequirement,
      allowAuthProfileFallback: attempt.allowAuthProfileFallback,
      commit() {
        applyResolvedRuntimeModel(nextRuntimeModel, nextResolvedModel);
        activePreparedAuthPlan = attempt.plan;
        // A retry can keep the logical ID but change its owner. Publish the same
        // handle used for profile selection with the newly committed model.
        providerRuntimeHandle = prepareProviderRuntimeHandle();
        preparedModelProfile = prepareModelProfile(preparedModelProfile);
      },
    };
  };
  const hasPreparedAuthAttemptMetadata = hasPreparedAuthAttemptModelMetadata({
    attempts: preparedAuthAttempts,
    providerUsesProfileScopedModelMetadata,
  });
  const prepareModelForAuthProfile =
    hasPreparedAuthAttemptMetadata &&
    (!pluginHarnessOwnsAuthBootstrap || pluginHarnessHasPreparedApiKeyAttempt)
      ? async (profileId: string | undefined, attemptIndex?: number) => {
          const attempt = findPreparedAuthAttempt(profileId, attemptIndex);
          if (!attempt) {
            throw new Error(
              `Auth profile "${profileId ?? "(none)"}" is outside the prepared attempts for ${provider}/${modelId}.`,
            );
          }
          const prepared = await prepareAuthAttempt(attempt);
          if (attempt.plan.modelRoute && !prepared.authRequirement) {
            throw new Error(`Prepared route metadata is missing for ${provider}/${modelId}.`);
          }
          return prepared;
        }
      : undefined;
  const authController = createEmbeddedRunAuthController({
    config: params.config,
    agentDir: input.agentDir,
    workspaceDir: input.workspaceDir,
    authStore: attemptAuthProfileStore,
    authStorage,
    profileCandidates,
    lockedProfileId,
    fallbackConfigured: input.fallbackConfigured,
    allowTransientCooldownProbe: params.allowTransientCooldownProbe === true,
    authProfileFailurePolicy: params.authProfileFailurePolicy,
    authProfileStateMode: params.authProfileStateMode,
    runId: params.runId,
    provider,
    modelId,
    state: authState,
    assertCurrent: input.assertCurrent,
    signal: params.abortSignal,
    timeoutMs: params.timeoutMs,
    getDeadline: input.getAuthDeadline,
    ...(prepareModelForAuthProfile ? { prepareModelForAuthProfile } : {}),
    log,
  });
  try {
    const admitAuthProfile = createEmbeddedAuthProfileAdmission({
      authStore: attemptAuthProfileStore,
      profileCandidates,
      lockedProfileId,
      modelId,
      provider,
      log,
      allowTransientCooldownProbe: params.allowTransientCooldownProbe === true,
    });
    const advancePluginHarnessAuthAttempt = async (): Promise<boolean> => {
      if (!pluginHarnessOwnsTransport) {
        return false;
      }
      let nextIndex = authState.profileIndex + 1;
      while (nextIndex < preparedAuthAttempts.length) {
        const candidateIndex = nextIndex++;
        const candidateAttempt = preparedAuthAttempts[candidateIndex];
        authState.profileIndex = candidateIndex;
        if (!candidateAttempt) {
          continue;
        }
        const candidate = candidateAttempt.profileId;
        if (!admitAuthProfile(candidate)) {
          continue;
        }
        if (
          !canRunPreparedAgentRuntimeAuthAttempt({
            attempt: candidateAttempt,
            priorProfileAttempted: preparedProfileAttempted,
          })
        ) {
          authState.profileIndex = preparedAuthAttempts.length;
          return false;
        }
        if (candidateAttempt.plan.modelRoute?.authRequirement === "api-key") {
          try {
            await authController.applyAuthProfileCandidate(candidate, candidateIndex);
          } catch {
            continue;
          }
        } else {
          if (!candidate || candidateAttempt.plan.forwardedAuthProfileId !== candidate) {
            continue;
          }
          const prepared = await prepareAuthAttempt(candidateAttempt);
          authController.stopRuntimeAuthRefreshTimer();
          authState.apiKeyInfo = null;
          authState.runtimeAuthState = null;
          prepared.commit();
          authState.lastProfileId = candidate;
        }
        return true;
      }
      authState.profileIndex = preparedAuthAttempts.length;
      return false;
    };
    const advanceProfile = pluginHarnessOwnsAuthBootstrap
      ? advancePluginHarnessAuthAttempt
      : authController.advanceAuthProfile;

    if (!pluginHarnessOwnsTransport || pluginHarnessNeedsOpenClawAuthBootstrap) {
      await authController.initializeAuthProfile();
    } else if (forwardedPluginHarnessProfileId) {
      const initialAttempt = preparedAuthAttempts[authState.profileIndex];
      if (
        !admitAuthProfile(initialAttempt?.kind === "profile" ? initialAttempt.profileId : undefined)
      ) {
        if (!(await advancePluginHarnessAuthAttempt())) {
          throw profileCooldownError();
        }
      } else {
        preparedProfileAttempted = initialAttempt?.kind === "profile";
        authState.lastProfileId = forwardedPluginHarnessProfileId;
      }
    }
    let decisionModel = models.effective;
    const admittedEndpoint = decisionModel.baseUrl;
    let decision =
      input.refreshTransport?.thinkingDecision ??
      resolveAttemptThinking(authState.profileIndex > 0);
    let retry: Extract<EmbeddedRunThinking, { kind: "resolved" }> | undefined;
    const advanceAttemptAuthProfile = async () => {
      if (!(await advanceProfile())) {
        return false;
      }
      decision = resolveAttemptThinking(true);
      decisionModel = models.effective;
      retry = undefined;
      return true;
    };
    input.markStartupStage("auth");
    input.notifyExecutionPhase("auth", { provider, model: modelId });
    return {
      provider,
      modelId,
      requestedModelId,
      ...(resolvedRuntimeModel.continueAfterRepetition ? { continueAfterRepetition: true } : {}),
      expectedHarnessArtifact,
      nativeModelOwned,
      nativeSessionRuntime,
      model,
      authStorage,
      modelRegistry,
      attemptAuthProfileStore,
      lockedProfileId,
      preferredProfileId,
      profileCandidates,
      profileFailureStore: attemptAuthProfileStore,
      genericCompactionRecoveryAllowed,
      pluginHarnessOwnsAuthBootstrap,
      advanceAttemptAuthProfile,
      maybeRefreshRuntimeAuthForAuthError: authController.maybeRefreshRuntimeAuthForAuthError,
      stopRuntimeAuthRefreshTimer: authController.close,
      getApiKeyInfo: () => authState.apiKeyInfo,
      setThinkLevel: (next: ThinkLevel | undefined) => {
        if (decision.thinking.kind === "resolved" && next !== undefined) {
          // The suggestion belongs to the failed attempt. An intervening snapshot
          // may already have adopted different capabilities for the next one.
          retry =
            next !== decision.thinking.level && decision.canRetryThinkingLevel(next)
              ? { kind: "resolved", level: next }
              : undefined;
        }
      },
      resolveRunAttemptAuthProfileStore: (): AuthProfileStore => {
        if (!pluginHarnessOwnsTransport) {
          return attemptAuthProfileStore;
        }
        const activeProfileIds = activePreparedAuthPlan.modelRoute
          ? [
              activePreparedAuthPlan.forwardedAuthProfileId,
              ...(activePreparedAuthPlan.forwardedAuthProfileCandidateIds ?? []),
            ]
          : [authState.lastProfileId];
        return createScopedAuthProfileStore(
          attemptAuthProfileStore,
          activeProfileIds.filter((profileId): profileId is string => Boolean(profileId)),
        );
      },
      snapshot: () => {
        // A header-only renewal replaces the model too. Recheck support but
        // keep the admitted choice while we are on the original route.
        if (decisionModel !== models.effective) {
          decision = resolveAttemptThinking(
            authState.profileIndex > 0 || models.effective.baseUrl !== admittedEndpoint,
          );
          if (
            decisionModel.baseUrl !== models.effective.baseUrl ||
            (retry && !decision.canRetryThinkingLevel(retry.level))
          ) {
            retry = undefined;
          }
          decisionModel = models.effective;
        }
        const thinking = retry ?? decision.thinking;
        return {
          agentHarness,
          pluginHarnessOwnsTransport,
          effectiveModel: models.effective,
          modelContextWindow:
            resolvedRuntimeModel.verifiedModelContextWindow ?? models.runtime.contextWindow,
          verifiedModelContextWindow: resolvedRuntimeModel.verifiedModelContextWindow,
          contextTokenBudget: resolvedRuntimeModel.contextTokenBudget,
          authoredContextTokenCap: resolvedRuntimeModel.authoredContextTokenCap,
          contextWindowInfo: resolvedRuntimeModel.contextWindowInfo,
          outerContextTokenMeta: {
            contextTokens: resolvedRuntimeModel.contextTokenBudget,
            contextTokensSource: resolvedRuntimeModel.contextTokensSource,
          },
          activePreparedAuthPlan: authState.apiKeyInfo
            ? {
                ...activePreparedAuthPlan,
                selectedAuthMode: authState.apiKeyInfo.mode,
                selectedAuthFlow: authState.apiKeyInfo.authFlow,
              }
            : activePreparedAuthPlan,
          thinking,
          projectThinkingLevel: decision.projectThinkingLevel,
          retryOnLevel: decision.retryOnLevel,
          canRetryThinkingLevel: decision.canRetryThinkingLevel,
          thinkLevel: thinking.kind === "native" ? thinking.requestedLevel : thinking.level,
          apiKeyInfo: authState.apiKeyInfo,
          lastProfileId: authState.lastProfileId,
          runtimeAuthState: authState.runtimeAuthState,
          pluginMetadataSnapshot,
          providerRuntimeHandle,
          preparedModelProfile,
        };
      },
    };
  } catch (error) {
    authController.close();
    throw error;
  }
}
