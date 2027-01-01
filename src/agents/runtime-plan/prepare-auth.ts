import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import {
  pluginProviderAuthUnavailable,
  resolveProviderAuthScope,
} from "../../plugins/provider-auth-scope.js";
import { isPendingOAuthRefreshFence } from "../auth-profiles/oauth-refresh-marker.js";
import {
  prependAuthProfilePin,
  resolveAuthProfileEligibility,
  resolveAuthProfileOrderWithMetadata,
} from "../auth-profiles/order.js";
import { createQuotaReserveError } from "../auth-profiles/quota-reserve.js";
import { resolveStoredCredentialReadOnlyAvailability } from "../auth-profiles/read-only-availability.js";
import {
  createSelectedAuthProfileUnavailableError,
  NoUsableProviderAuthSourceError,
} from "../auth-profiles/selection-error.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  getStoredRateLimitReset,
  isProfileInCooldown,
  resolveProfilesUnavailableReason,
} from "../auth-profiles/usage-state.js";
import { FailoverError, resolveFailoverStatus } from "../failover-error.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../failover/error.js";
import { renderAuthProfileFailoverCopy } from "../failover/user-copy.js";
import { resolveProviderDirectAuthPlanningEvidence } from "../model-auth-env.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import {
  hasUsableCustomProviderApiKey,
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "../model-auth-provider-config.js";
import { resolveModelProviderAuthConfig } from "../model-auth-provider-route.js";
import { prepareNativeCommandAuth } from "../model-native-command-auth.js";
import { resolveDefaultModelForAgent } from "../model-selection-config.js";
import {
  resolveProviderIdForAuth,
  type ProviderAuthAliasLookupParams,
} from "../provider-auth-aliases.js";
import {
  buildProviderModelAuthDirectSource,
  buildProviderModelAuthSourcePlan,
  classifyProviderModelAuthSource,
  type ProviderModelAuthDirectSource,
  type ProviderModelAuthProfileSource,
  type ProviderModelAuthSource,
} from "../provider-model-auth-source-plan.js";
import {
  selectProviderModelAuthSources,
  selectProviderModelRouteAuth,
  resolveProviderModelRouteAuthRequirement,
  type ProviderModelRouteAuthDecision,
} from "../provider-model-route-auth.js";
import {
  resolveProviderModelAuthRoutes,
  resolveProviderModelRouteFenceError,
  retainProviderModelRouteFenceProfiles,
} from "../provider-model-route-fence.js";
import { buildAgentRuntimeAuthPlan } from "./auth.js";
import type { PrepareAgentRuntimeAuthPlanParams } from "./prepare-auth.types.js";
import type {
  AgentRuntimeAuthPlan,
  PreparedAgentRuntimeAuth,
  PreparedAgentRuntimeAuthAttempt,
} from "./types.js";

export function createAuthProfileCooldownError(params: {
  store: AuthProfileStore | undefined;
  provider: string;
  modelId: string;
  profileIds: string[];
  resetProfileIds?: string[];
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
}): FailoverError {
  const { store, profileIds, provider } = params;
  const resetProfileIds = params.resetProfileIds ?? profileIds;
  const reason =
    (store && resolveProfilesUnavailableReason({ store, profileIds, forModel: params.modelId })) ??
    "unknown";
  const copy = renderAuthProfileFailoverCopy({ reason, provider, allInCooldown: true });
  return new FailoverError(
    `Auth profile "${profileIds[0] ?? "(none)"}" is temporarily unavailable for ${provider}/${params.modelId}.${reason === "unknown" ? "" : ` ${copy}`}`,
    {
      reason,
      status: resolveFailoverStatus(reason),
      code: AUTH_PROFILE_COOLDOWN_ERROR_CODE,
      ...(reason === "rate_limit" && store
        ? getStoredRateLimitReset(store, resetProfileIds, params.modelId, () => {
            const lookup = { ...params.authAliasLookupParams, storedCredential: true };
            const resetProvider = resolveProviderIdForAuth(
              store.profiles[resetProfileIds[0] ?? ""]?.provider ?? "",
              lookup,
            );
            return Object.entries(store.profiles)
              .filter(
                ([, profile]) =>
                  resolveProviderIdForAuth(profile.provider, lookup) === resetProvider,
              )
              .map(([id]) => id);
          })
        : {}),
      provider: params.provider,
      model: params.modelId,
      profileId: profileIds[0],
    },
  );
}

type LogicalAuthAttempt = Extract<
  ReturnType<typeof selectProviderModelAuthSources>,
  { kind: "selected" }
>["attempts"][number];

function prepareAuthAttempts<Attempt extends LogicalAuthAttempt>(
  attempts: readonly Attempt[],
  buildPlan: (attempt: Attempt | undefined, index: number) => AgentRuntimeAuthPlan,
): PreparedAgentRuntimeAuth {
  const prepared: PreparedAgentRuntimeAuthAttempt[] = attempts.map((attempt, index) => {
    const plan = buildPlan(attempt, index);
    return attempt.kind === "profile"
      ? { kind: "profile", plan, profileId: attempt.source.profileId }
      : {
          kind: "direct",
          plan,
          allowAuthProfileFallback: attempt.allowAuthProfileFallback,
          requiresPriorProfileAttempt: attempts
            .slice(0, index)
            .some((candidate) => candidate.kind === "profile"),
        };
  });
  const plan = prepared[0]?.plan ?? buildPlan(undefined, 0);
  return { plan, attempts: prepared.length > 0 ? prepared : [{ kind: "implicit", plan }] };
}

export function canRunPreparedAgentRuntimeAuthAttempt(params: {
  attempt: PreparedAgentRuntimeAuthAttempt;
  priorProfileAttempted: boolean;
}): boolean {
  return (
    params.attempt.kind !== "direct" ||
    !params.attempt.requiresPriorProfileAttempt ||
    params.priorProfileAttempted
  );
}

export function preparedAgentRuntimeProfileAttemptHasCandidate(params: {
  attempt: PreparedAgentRuntimeAuthAttempt;
  store: AuthProfileStore;
  modelId: string;
}): boolean {
  if (params.attempt.kind !== "profile") {
    return false;
  }
  const profileIds = params.attempt.plan.forwardedAuthProfileCandidateIds ?? [
    params.attempt.profileId,
  ];
  return profileIds.some(
    (profileId) => !isProfileInCooldown(params.store, profileId, undefined, params.modelId),
  );
}

export function agentRuntimeAuthPlanMatchesTarget(
  plan: AgentRuntimeAuthPlan,
  target: { provider: string; modelId: string },
): boolean {
  const route = plan.modelRoute;
  const provider = route?.provider ?? plan.providerForAuth;
  const modelId = route?.modelId ?? plan.modelId;
  return (
    modelId !== undefined &&
    provider.trim().toLowerCase() === target.provider.trim().toLowerCase() &&
    modelId === target.modelId
  );
}

function resolveProfile(
  params: PrepareAgentRuntimeAuthPlanParams,
  profileId: string,
  options: { ignoreCooldown?: boolean } = {},
): ProviderModelAuthProfileSource {
  const credential = params.authProfileStore?.profiles[profileId];
  const configured = params.config?.auth?.profiles?.[profileId];
  const availability = credential
    ? resolveStoredCredentialReadOnlyAvailability({
        credential,
        cfg: params.config ?? {},
        env: params.env ?? process.env,
      })
    : undefined;
  const authFlow = credential?.type === "oauth" ? credential.authFlow : undefined;
  const policy =
    credential?.type === "oauth" && authFlow
      ? resolveProviderModelAuthPolicy({
          provider: credential.provider,
          mode: credential.type,
          authFlow,
        })
      : undefined;
  const pendingOAuthRefresh =
    credential?.type === "oauth" && isPendingOAuthRefreshFence(credential);
  return {
    kind: "profile",
    profileId,
    provider: credential?.provider ?? configured?.provider,
    mode: credential?.type ?? configured?.mode,
    ...(authFlow ? { authFlow, authRequirement: policy?.authRequirement } : {}),
    readiness:
      policy?.compatible === false || (availability === false && !pendingOAuthRefresh)
        ? "unavailable"
        : "unknown",
    cooldown:
      !options.ignoreCooldown &&
      params.authProfileStore &&
      isProfileInCooldown(params.authProfileStore, profileId, undefined, params.modelId)
        ? "active"
        : "clear",
  };
}

function resolvePreparedProviderEntryApiKeyProfileReference(
  params: PrepareAgentRuntimeAuthPlanParams & { store: AuthProfileStore },
) {
  const reference = resolveProviderEntryApiKeyProfileReference({
    cfg: params.config,
    authAliasLookupParams: params,
    provider: params.provider,
    store: params.store,
  });
  if (reference.kind !== "profile") {
    return reference;
  }
  const eligibility = resolveAuthProfileEligibility({
    cfg: params.config,
    authAliasLookupParams: params,
    store: params.store,
    provider: params.provider,
    profileId: reference.profileId,
  });
  if (!eligibility.eligible) {
    throw new Error(
      `Per-entry apiKey profile "${reference.profileId}" has no usable credentials for ${params.provider}.`,
    );
  }
  if (isProfileInCooldown(params.store, reference.profileId, undefined, params.modelId)) {
    throw createAuthProfileCooldownError({
      store: params.store,
      provider: params.provider,
      modelId: params.modelId,
      profileIds: [reference.profileId],
    });
  }
  return reference;
}

export function prepareAgentRuntimeAuth(
  input: PrepareAgentRuntimeAuthPlanParams,
): PreparedAgentRuntimeAuth {
  const rotation = input.rateLimitRotation;
  if (
    !rotation ||
    rotation.provider !== input.provider ||
    rotation.modelId !== input.modelId ||
    input.allowAuthProfileFallback === false
  ) {
    return prepareAuthCandidates(input);
  }
  const attemptedProfile =
    !rotation.profileId &&
    rotation.source?.kind === "direct" &&
    rotation.source.authorization === "declared"
      ? rotation.previousProfileId
      : undefined;
  const { attempts } = prepareAuthCandidates(input, attemptedProfile);
  const index = attempts.findIndex((attempt) => {
    if (rotation.profileId) {
      return attempt.profileId === rotation.profileId;
    }
    const source = attempt.plan.credentialSource;
    return (
      attemptedProfile !== undefined &&
      attempt.kind === "direct" &&
      rotation.source?.kind === "direct" &&
      source?.kind === "direct" &&
      source.authorization === "declared" &&
      source.evidence === rotation.source.evidence
    );
  });
  const selected = attempts[index];
  const priorProfileAttempted = Boolean(
    rotation.previousProfileId &&
    attempts.some((attempt, i) => i < index && attempt.profileId === rotation.previousProfileId),
  );
  if (!selected || (selected.kind === "direct" && !priorProfileAttempted)) {
    throw new FailoverError(
      "The account selected for rate-limit recovery is no longer available.",
      { reason: "rate_limit", provider: input.provider, model: input.modelId },
    );
  }
  return {
    plan: selected.plan,
    attempts: attempts.slice(index),
    resumedRotation: { priorProfileAttempted },
  };
}

function prepareAuthCandidates(
  input: PrepareAgentRuntimeAuthPlanParams,
  attemptedProfile?: string,
): PreparedAgentRuntimeAuth {
  const harnessOwnsOpenAIAuth =
    input.harnessId?.trim().toLowerCase() === "codex" ||
    input.harnessRuntime?.trim().toLowerCase() === "codex";
  const authProfileSelectionProvider = harnessOwnsOpenAIAuth ? "openai" : input.provider;
  const sessionProfileId = input.sessionAuthProfileId?.trim();
  const profileProvider =
    sessionProfileId &&
    (input.config?.auth?.profiles?.[sessionProfileId]?.provider ??
      input.authProfileStore?.profiles[sessionProfileId]?.provider);
  const sessionAuthProfileId =
    profileProvider &&
    normalizeProviderId(profileProvider) !== normalizeProviderId(input.provider) &&
    normalizeProviderId(profileProvider) !== normalizeProviderId(authProfileSelectionProvider) &&
    resolveProviderIdForAuth(profileProvider, { ...input, storedCredential: true }) !==
      resolveProviderIdForAuth(authProfileSelectionProvider, input)
      ? undefined
      : input.sessionAuthProfileId;
  const native = prepareNativeCommandAuth({ ...input, sessionAuthProfileId });
  if (native) {
    return native;
  }
  if (
    resolveProviderAuthScope({
      provider: input.provider,
      config: input.config,
      env: input.env,
      workspaceDir: input.workspaceDir,
      pluginMetadataSnapshot: input.metadataSnapshot,
    }) === "plugin"
  ) {
    if (input.requiredAuthProfileId !== undefined || sessionAuthProfileId !== undefined) {
      throw pluginProviderAuthUnavailable(
        input.provider,
        "agent profile pins cannot select plugin credentials",
      );
    }
    const plan = buildAgentRuntimeAuthPlan({
      provider: input.provider,
      modelId: input.modelId,
      config: input.config,
      env: input.env,
      workspaceDir: input.workspaceDir,
      metadataSnapshot: input.metadataSnapshot,
      harnessId: input.harnessId,
      harnessRuntime: input.harnessRuntime,
      allowHarnessAuthProfileForwarding: false,
      credentialSource: { kind: "direct", evidence: "synthetic", authorization: "declared" },
    });
    return {
      plan,
      attempts: [
        {
          kind: "direct",
          plan,
          allowAuthProfileFallback: false,
          requiresPriorProfileAttempt: false,
        },
      ],
    };
  }
  const params = { ...input, sessionAuthProfileId, config: resolveModelProviderAuthConfig(input) };
  const requestedProfileId = params.sessionAuthProfileId?.trim() || undefined;
  const lockedProfileId =
    params.requiredAuthProfileId ??
    (params.sessionAuthProfileSource === "user" || params.sessionAuthProfileSource === "user-link"
      ? requestedProfileId
      : undefined);
  const harnessAuthOwnerId = params.harnessId?.trim() || params.harnessRuntime?.trim();
  const runtimeAuthOwner =
    harnessOwnsOpenAIAuth && params.harnessAuthBootstrap === "harness" && harnessAuthOwnerId
      ? { id: harnessAuthOwnerId }
      : undefined;
  const harnessAllowsAuthProfileForwarding = params.allowHarnessAuthProfileForwarding !== false;
  if (lockedProfileId && !harnessAllowsAuthProfileForwarding) {
    throw new Error(
      `Auth profile "${lockedProfileId}" cannot be forwarded to the selected agent harness. Configure that harness's native account instead.`,
    );
  }
  const store = params.authProfileStore;
  if (lockedProfileId) {
    const eligibility = store
      ? resolveAuthProfileEligibility({
          cfg: params.config,
          authAliasLookupParams: params,
          store,
          provider: authProfileSelectionProvider,
          profileId: lockedProfileId,
          includePendingOAuthRefresh: true,
        })
      : { eligible: false, reasonCode: "profile_missing" as const };
    if (!eligibility.eligible) {
      if (
        eligibility.reasonCode !== "provider_mismatch" &&
        eligibility.reasonCode !== "mode_mismatch" &&
        params.config?.auth?.profiles?.[lockedProfileId]?.mode !== "aws-sdk"
      ) {
        throw createSelectedAuthProfileUnavailableError({
          profileId: lockedProfileId,
          provider: authProfileSelectionProvider,
          modelId: params.modelId,
        });
      }
      throw new Error(
        `Auth profile "${lockedProfileId}" is not configured for ${authProfileSelectionProvider}.`,
      );
    }
  }

  const configuredProvider = resolveMergedModelProviderConfig(params.config, params.provider);
  const configuredAuthMode =
    lockedProfileId || !harnessAllowsAuthProfileForwarding ? undefined : configuredProvider?.auth;
  const configuredAwsSdkAuth = configuredAuthMode === "aws-sdk";
  const providerApiKeySecretRef = harnessAllowsAuthProfileForwarding
    ? resolveProviderConfigSecretInput(params.config, params.provider).ref
    : undefined;
  const providerHasApiKeySecretRef = Boolean(providerApiKeySecretRef);
  const providerBinding =
    harnessAllowsAuthProfileForwarding && !lockedProfileId && store && !configuredAwsSdkAuth
      ? resolvePreparedProviderEntryApiKeyProfileReference({
          ...params,
          store,
        })
      : { kind: "none" as const };
  if (providerBinding.kind === "profile-incompatible") {
    throw new Error(
      `Per-entry apiKey "${providerBinding.profileId}" is not a compatible bearer profile for ${params.provider}.`,
    );
  }
  const boundProfileId = providerBinding.kind === "profile" ? providerBinding.profileId : undefined;
  const providerHasUsableMarker =
    providerBinding.kind === "marker" &&
    hasUsableCustomProviderApiKey(params.config, params.provider, params.env);
  const providerHasDirectMaterial =
    !configuredAwsSdkAuth &&
    (providerBinding.kind === "literal" || providerHasUsableMarker || providerHasApiKeySecretRef);
  const explicitConfigApiKeyAuth = shouldPreferExplicitConfigApiKeyAuth(
    params.config,
    params.provider,
  );
  const providerBindingSuppressesProfiles =
    (providerBinding.kind === "literal" && explicitConfigApiKeyAuth) ||
    providerHasUsableMarker ||
    providerHasApiKeySecretRef;
  const providerBindingNeedsNonProfileFallback =
    providerHasDirectMaterial && !providerBindingSuppressesProfiles;
  const selectedConfiguredAuthMode =
    configuredAuthMode ?? (providerHasDirectMaterial ? "api-key" : undefined);
  const selectedProfileId =
    params.requiredAuthProfileId ??
    boundProfileId ??
    (params.allowAuthProfileFallback === false ? lockedProfileId : undefined);
  const resolvedAutomaticOrder =
    !harnessAllowsAuthProfileForwarding ||
    selectedProfileId ||
    providerBindingSuppressesProfiles ||
    configuredAwsSdkAuth ||
    !store
      ? {
          profileIds: selectedProfileId ? [selectedProfileId] : [],
          hasExplicitOrder: false,
        }
      : resolveAuthProfileOrderWithMetadata({
          cfg: params.config,
          authAliasLookupParams: params,
          store,
          provider: authProfileSelectionProvider,
          preferredProfile: requestedProfileId,
          forModel: params.modelId,
          readinessMode: "read-only",
          includePendingOAuthRefresh: true,
          enforceQuotaReserve: true,
        });
  if (
    store &&
    !lockedProfileId &&
    !providerHasDirectMaterial &&
    resolvedAutomaticOrder.profileIds.length === 0 &&
    resolvedAutomaticOrder.quotaReserveProfileIds
  ) {
    throw createQuotaReserveError({
      cfg: params.config,
      store,
      provider: params.provider,
      modelId: params.modelId,
      profileIds: resolvedAutomaticOrder.quotaReserveProfileIds,
    });
  }
  const automaticOrderResolution = prependAuthProfilePin(resolvedAutomaticOrder, lockedProfileId);
  const providerPreferredProfileId =
    harnessAllowsAuthProfileForwarding &&
    !selectedProfileId &&
    !lockedProfileId &&
    !providerBindingSuppressesProfiles &&
    !configuredAwsSdkAuth &&
    store
      ? params.resolveProviderPreferredProfileId?.({
          config: params.config,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          provider: params.provider,
          modelId: params.modelId,
          preferredProfileId: requestedProfileId,
          lockedProfileId: undefined,
          profileOrder: automaticOrderResolution.profileIds,
          authStore: store,
        })
      : undefined;
  const resolvedOrderedProfileIds =
    providerPreferredProfileId &&
    automaticOrderResolution.profileIds.includes(providerPreferredProfileId)
      ? [
          providerPreferredProfileId,
          ...automaticOrderResolution.profileIds.filter(
            (profileId) => profileId !== providerPreferredProfileId,
          ),
        ]
      : automaticOrderResolution.profileIds;
  const directSource = (
    mode: string | undefined,
    evidence: ProviderModelAuthDirectSource["evidence"] = providerBinding.kind === "marker" &&
    providerHasUsableMarker
      ? providerBinding.evidence
      : providerApiKeySecretRef?.source === "env"
        ? "environment"
        : "provider-config",
    availability?: boolean,
    authorization: ProviderModelAuthDirectSource["authorization"] = "declared",
  ) => buildProviderModelAuthDirectSource({ mode, evidence, availability, authorization });
  const directPlanningCandidate =
    harnessAllowsAuthProfileForwarding && !providerBindingSuppressesProfiles
      ? resolveProviderDirectAuthPlanningEvidence(
          authProfileSelectionProvider,
          params.env ?? process.env,
          {
            config: params.config,
            workspaceDir: params.workspaceDir,
            metadataSnapshot: params.metadataSnapshot,
          },
        )
      : null;
  const directPlanningEvidence =
    directPlanningCandidate?.kind === "setup-provider" &&
    (params.harnessAuthBootstrap === "harness" ||
      authProfileSelectionProvider.trim().toLowerCase() === "openai")
      ? null
      : directPlanningCandidate;
  const directPlanningMode = directPlanningEvidence
    ? (configuredAuthMode ?? directPlanningEvidence.mode)
    : undefined;
  const fallbackIsAmbientCredential =
    directPlanningEvidence?.kind === "environment" && !providerHasDirectMaterial;
  const fallbackDirectSource = directPlanningMode
    ? directSource(
        directPlanningMode,
        directPlanningEvidence?.kind === "environment" ? "environment" : "runtime",
        directPlanningEvidence?.kind === "environment" ? true : undefined,
        fallbackIsAmbientCredential ? "ambient" : "declared",
      )
    : providerBindingNeedsNonProfileFallback
      ? directSource(selectedConfiguredAuthMode)
      : undefined;
  const automaticRouteAuthMode =
    fallbackDirectSource && !providerBindingSuppressesProfiles && !configuredAuthMode
      ? undefined
      : selectedConfiguredAuthMode;
  const ownership = selectedProfileId
    ? {
        reason:
          selectedProfileId === lockedProfileId
            ? ("runtime-binding" as const)
            : ("provider-binding" as const),
        source: resolveProfile(params, selectedProfileId, { ignoreCooldown: true }),
      }
    : configuredAwsSdkAuth
      ? {
          reason: "configured-auth" as const,
          source: directSource("aws-sdk", "aws-sdk"),
        }
      : providerBindingSuppressesProfiles
        ? {
            reason: "configured-auth" as const,
            source: directSource(selectedConfiguredAuthMode),
          }
        : undefined;
  const resolveCandidate = (profileId: string) =>
    resolveProfile(params, profileId, { ignoreCooldown: profileId === attemptedProfile });
  let sourcePlan = buildProviderModelAuthSourcePlan({
    ...(ownership ? { ownership } : {}),
    profiles: resolvedOrderedProfileIds.map(resolveCandidate),
    ...(lockedProfileId || providerPreferredProfileId
      ? { preferredProfileId: lockedProfileId ?? providerPreferredProfileId }
      : {}),
    explicitOrder: automaticOrderResolution.hasExplicitOrder,
    preserveProfilePriority: Boolean(lockedProfileId),
    ...(fallbackDirectSource ? { fallback: fallbackDirectSource } : {}),
    allowCooldown: params.allowTransientCooldownProbe,
  });
  const pinnedSource =
    sourcePlan.kind === "required"
      ? sourcePlan.source
      : sourcePlan.orderedProfiles.find((source) => source.profileId === lockedProfileId);
  const routeParams = {
    provider: params.provider,
    modelId: params.modelId,
    api: params.modelApi,
    baseUrl: params.modelBaseUrl,
    observedRoutes: params.observedRoutes,
    config: params.config,
    agentId: params.agentId,
    primaryModel:
      normalizeProviderId(params.provider) === "openai" && !params.routeIntent && params.config
        ? resolveDefaultModelForAgent({
            cfg: params.config,
            agentId: params.agentId,
            allowManifestNormalization: false,
            allowPluginNormalization: false,
          })
        : undefined,
    resolveProfileAuthMode: (profileId: string) =>
      params.authProfileStore?.profiles[profileId]?.type,
    resolveProfileAuthFlow: (profileId: string) => {
      const credential = params.authProfileStore?.profiles[profileId];
      return credential?.type === "oauth" ? credential.authFlow : undefined;
    },
    routeIntent: params.routeIntent,
    pinnedAuthRequirement: resolveProviderModelRouteAuthRequirement(
      sourcePlan.kind === "required"
        ? sourcePlan.source.mode
        : (pinnedSource?.mode ?? configuredAuthMode),
      pinnedSource?.kind === "profile" ? pinnedSource.authRequirement : undefined,
    ),
    env: params.env,
    requestTransportOverrides: params.requestTransportOverrides,
  };
  const resolution = resolveProviderModelAuthRoutes(routeParams);
  sourcePlan = retainProviderModelRouteFenceProfiles({
    resolution,
    sourcePlan,
    configuredAuthMode: automaticRouteAuthMode,
    provider: authProfileSelectionProvider,
    config: params.config,
    store,
    authAliasLookupParams: params,
    resolveProfile: resolveCandidate,
  });
  const savedSubscription =
    !ownership && !lockedProfileId && !params.rateLimitRotation
      ? params.savedSubscription
      : undefined;
  const authPlanParams = {
    provider: params.provider,
    modelId: params.modelId,
    config: params.config,
    env: params.env,
    workspaceDir: params.workspaceDir,
    metadataSnapshot: params.metadataSnapshot,
    harnessId: params.harnessId,
    harnessRuntime: params.harnessRuntime,
    allowHarnessAuthProfileForwarding: harnessAllowsAuthProfileForwarding,
  };
  const buildAttemptPlan = (
    source: ProviderModelAuthSource | undefined,
    candidateIds: string[] | undefined,
    modelRoute?: AgentRuntimeAuthPlan["modelRoute"],
  ) => {
    const profile = source?.kind === "profile" ? source : undefined;
    return buildAgentRuntimeAuthPlan({
      ...authPlanParams,
      authProfileProvider: profile?.provider,
      authProfileFlow: profile?.authFlow,
      authProfileMode:
        profile?.mode ?? (source?.kind === "direct" ? source.mode : selectedConfiguredAuthMode),
      sessionAuthProfileId: profile?.profileId,
      sessionAuthProfileSource: profile
        ? profile.profileId === lockedProfileId
          ? params.requiredAuthProfileId
            ? (params.sessionAuthProfileSource ?? "auto")
            : "user"
          : "auto"
        : undefined,
      sessionAuthProfileCandidateIds: candidateIds,
      credentialSource: source ? classifyProviderModelAuthSource(source) : { kind: "none" },
      modelRoute,
    });
  };
  const rejectionError = (
    decision: Extract<ProviderModelRouteAuthDecision, { kind: "rejected" }>,
  ) => {
    if (decision.reason === "all-cooldown" && decision.source) {
      return createAuthProfileCooldownError({
        store: params.authProfileStore,
        provider: params.provider,
        modelId: params.modelId,
        profileIds: [decision.source.profileId],
        resetProfileIds: decision.cooldownProfiles?.map((profile) => profile.profileId),
        authAliasLookupParams: params,
      });
    }
    if (store && !lockedProfileId && resolvedAutomaticOrder.quotaReserveProfileIds) {
      return createQuotaReserveError({
        cfg: params.config,
        store,
        provider: params.provider,
        modelId: params.modelId,
        profileIds: resolvedAutomaticOrder.quotaReserveProfileIds,
      });
    }
    const fenceError = resolveProviderModelRouteFenceError({
      resolution,
      sourcePlan,
      decision,
      store,
      provider: params.provider,
      modelId: params.modelId,
      config: params.config,
      authAliasLookupParams: params,
    });
    if (fenceError) {
      return fenceError;
    }
    if (decision.userMessage) {
      return new FailoverError(decision.message, {
        reason: "auth",
        status: resolveFailoverStatus("auth"),
        provider: params.provider,
        model: params.modelId,
        userMessage: decision.userMessage,
      });
    }
    if (
      decision.reason === "configured-auth" &&
      sourcePlan.kind === "automatic" &&
      sourcePlan.profiles.kind === "empty" &&
      !sourcePlan.fallback &&
      !decision.source
    ) {
      return new NoUsableProviderAuthSourceError(decision.message);
    }
    return new Error(decision.message);
  };
  const assertForwardedProfile = (profileId: string | undefined, plan: AgentRuntimeAuthPlan) => {
    if (profileId && harnessOwnsOpenAIAuth && plan.forwardedAuthProfileId !== profileId) {
      throw new Error(`Auth profile "${profileId}" cannot be forwarded to the codex runtime.`);
    }
  };
  if (!resolution || resolution.kind === "indeterminate") {
    const sourceDecision = selectProviderModelAuthSources({
      provider: authProfileSelectionProvider,
      plan: sourcePlan,
      savedSubscription,
    });
    if (sourceDecision.kind === "rejected") {
      throw rejectionError(sourceDecision);
    }
    const buildGenericPlan = (
      attempt: (typeof sourceDecision.attempts)[number] | undefined,
      candidateIndex: number,
    ) => {
      const candidateIds = sourceDecision.attempts
        .slice(candidateIndex)
        .flatMap((candidate) => (candidate.kind === "profile" ? [candidate.source.profileId] : []));
      return buildAttemptPlan(attempt?.source, candidateIds.length > 0 ? candidateIds : undefined);
    };
    const prepared = prepareAuthAttempts(sourceDecision.attempts, buildGenericPlan);
    assertForwardedProfile(selectedProfileId, prepared.plan);
    return prepared;
  }
  if (resolution.kind === "incompatible") {
    throw new Error(resolution.message);
  }
  const toPreparedRoute = (route: (typeof resolution.routes)[number]) => ({
    provider: params.provider,
    modelId: params.modelId,
    api: route.api,
    baseUrl: route.baseUrl,
    authRequirement: route.authRequirement,
    requestTransportOverrides: route.requestTransportOverrides,
    runtimePolicy: route.runtimePolicy,
  });
  const routeAuthDecision = selectProviderModelRouteAuth({
    provider: params.provider,
    resolution,
    sourcePlan,
    savedSubscription,
    configuredAuthMode: automaticRouteAuthMode,
    ...(runtimeAuthOwner ? { runtimeAuthOwner } : {}),
    ...(runtimeAuthOwner && configuredProvider === undefined
      ? { allowNativeAuthOnSingleRoute: true }
      : {}),
  });
  if (routeAuthDecision.kind === "deferred") {
    const plan = buildAgentRuntimeAuthPlan({
      ...authPlanParams,
      deferredRouteSupport: routeAuthDecision.routeSupport,
    });
    return { plan, attempts: [{ kind: "implicit", plan }] };
  }
  if (routeAuthDecision.kind !== "selected") {
    throw rejectionError(routeAuthDecision);
  }
  const buildRoutedPlan = (attempt: (typeof routeAuthDecision.attempts)[number] | undefined) => {
    const route = attempt?.route ?? routeAuthDecision.selection.route;
    return buildAttemptPlan(
      attempt?.source,
      attempt?.kind === "profile" ? [...attempt.sameRouteProfileIds] : undefined,
      toPreparedRoute(route),
    );
  };
  const prepared = prepareAuthAttempts(routeAuthDecision.attempts, buildRoutedPlan);
  for (const attempt of prepared.attempts) {
    if (attempt.kind !== "implicit") {
      assertForwardedProfile(attempt.profileId, attempt.plan);
    }
  }
  return prepared;
}
