import { toErrorObject } from "../../infra/errors.js";
import { SecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import { OAuthRefreshFailureError } from "../auth-profiles/oauth-refresh-failure.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { isProfileInCooldown } from "../auth-profiles/usage-state.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import { getApiKeyForModelCore } from "../model-auth.js";
import type { ProviderAuthAliasLookupParams } from "../provider-auth-aliases.js";
import { providerModelRouteAcceptsAuthMode } from "../provider-model-route-auth.js";
import { shouldForceDirectAuthFallbackModelResolve } from "./credential-scoped-model.js";
import {
  canRunPreparedAgentRuntimeAuthAttempt,
  createAuthProfileCooldownError,
  preparedAgentRuntimeProfileAttemptHasCandidate,
} from "./prepare-auth.js";
import type { PreparedAgentRuntimeAuthAttempt, AgentRuntimeAuthPlan } from "./types.js";

type PreparedRuntimeModelAuthResolution = Readonly<{
  auth: Awaited<ReturnType<typeof getApiKeyForModelCore>>;
  plan: AgentRuntimeAuthPlan;
}>;

type PreparedRuntimeAuthAttemptResolution<Model, Auth> = Readonly<{
  model: Model;
  plan: AgentRuntimeAuthPlan;
  auth: Auth;
}>;

function normalizeRouteBaseUrl(value: string): string {
  return value.replace(/\/+$/u, "");
}

function sameCompatibleRuntimeIds(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  const leftIds = new Set(left);
  const rightIds = new Set(right);
  if (leftIds.size !== rightIds.size) {
    return false;
  }
  for (const id of leftIds) {
    if (!rightIds.has(id)) {
      return false;
    }
  }
  return true;
}

function listDistinctPreparedRuntimeAuthAttempts(
  attempts: readonly PreparedAgentRuntimeAuthAttempt[],
): PreparedAgentRuntimeAuthAttempt[] {
  return attempts.filter((attempt, index) => {
    const route = attempt.plan.modelRoute;
    return !attempts.slice(0, index).some((previous) => {
      if (
        (previous.allowAuthProfileFallback === false) !==
        (attempt.allowAuthProfileFallback === false)
      ) {
        return false;
      }
      const previousRoute = previous.plan.modelRoute;
      if (!route || !previousRoute) {
        return !route && !previousRoute;
      }
      return (
        route.provider.trim().toLowerCase() === previousRoute.provider.trim().toLowerCase() &&
        route.modelId === previousRoute.modelId &&
        route.api === previousRoute.api &&
        route.authRequirement === previousRoute.authRequirement &&
        route.requestTransportOverrides === previousRoute.requestTransportOverrides &&
        sameCompatibleRuntimeIds(
          route.runtimePolicy?.compatibleIds,
          previousRoute.runtimePolicy?.compatibleIds,
        ) &&
        normalizeRouteBaseUrl(route.baseUrl) === normalizeRouteBaseUrl(previousRoute.baseUrl)
      );
    });
  });
}

export async function resolvePreparedRuntimeAuthAttempts<Model, Auth>(params: {
  attempts: readonly PreparedAgentRuntimeAuthAttempt[];
  store?: AuthProfileStore;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  modelId: string;
  model: Model;
  materializeModel(input: {
    plan: AgentRuntimeAuthPlan;
    model: Model;
    forceResolve?: boolean;
  }): Promise<Model>;
  resolveAuth(input: {
    attempt: PreparedAgentRuntimeAuthAttempt;
    model: Model;
  }): Promise<{ plan: AgentRuntimeAuthPlan; auth: Auth }>;
  forceCredentialScopedDirectModelResolve?: boolean;
  errorMessage: string;
}): Promise<PreparedRuntimeAuthAttemptResolution<Model, Auth>> {
  const hasAvailableCandidate = (attempt: PreparedAgentRuntimeAuthAttempt) =>
    attempt.kind !== "profile" ||
    Boolean(
      params.store &&
      preparedAgentRuntimeProfileAttemptHasCandidate({
        attempt,
        store: params.store,
        modelId: params.modelId,
      }),
    );
  const cooldownError = (attempt: PreparedAgentRuntimeAuthAttempt) =>
    createAuthProfileCooldownError({
      store: params.store,
      provider: attempt.plan.providerForAuth,
      modelId: params.modelId,
      profileIds: params.attempts.flatMap((candidate) =>
        candidate.kind === "profile" ? [candidate.profileId] : [],
      ),
      authAliasLookupParams: params.authAliasLookupParams,
    });
  let firstError: unknown;
  let priorProfileAttempted = false;
  for (const attempt of listDistinctPreparedRuntimeAuthAttempts(params.attempts)) {
    if (
      !canRunPreparedAgentRuntimeAuthAttempt({
        attempt,
        priorProfileAttempted,
      })
    ) {
      firstError ??= cooldownError(attempt);
      continue;
    }
    if (!hasAvailableCandidate(attempt)) {
      firstError ??= cooldownError(attempt);
      continue;
    }
    try {
      let model = await params.materializeModel({
        plan: attempt.plan,
        model: params.model,
        forceResolve:
          (params.forceCredentialScopedDirectModelResolve === true &&
            attempt.kind === "direct" &&
            Boolean(attempt.plan.selectedAuthMode)) ||
          shouldForceDirectAuthFallbackModelResolve({
            attempt,
            priorProfileAttempted,
          }),
      });
      if (!hasAvailableCandidate(attempt)) {
        throw cooldownError(attempt);
      }
      const resolution = params.resolveAuth({ attempt, model });
      priorProfileAttempted ||= attempt.kind === "profile";
      const resolved = await resolution;
      if (resolved.plan.forwardedAuthProfileId !== attempt.plan.forwardedAuthProfileId) {
        model = await params.materializeModel({
          plan: resolved.plan,
          model,
          forceResolve: true,
        });
      }
      return { model, plan: resolved.plan, auth: resolved.auth };
    } catch (error) {
      if (
        error instanceof SecretSurfaceUnavailableError ||
        error instanceof OAuthRefreshFailureError
      ) {
        throw error;
      }
      firstError ??= error;
    }
  }
  throw toErrorObject(firstError, params.errorMessage);
}

function scopeAuthStoreToPreparedCandidates(
  store: AuthProfileStore,
  profileIds: readonly string[],
): AuthProfileStore {
  const profileIdSet = new Set(profileIds);
  const includesProfile = (profileId: string) => profileIdSet.has(profileId);
  const profiles: AuthProfileStore["profiles"] = {};
  for (const profileId of profileIds) {
    const profile = store.profiles[profileId];
    if (profile) {
      profiles[profileId] = profile;
    }
  }
  const order = store.order
    ? Object.fromEntries(
        Object.entries(store.order).map(([provider, ids]) => [
          provider,
          ids.filter(includesProfile),
        ]),
      )
    : undefined;
  const lastGood = store.lastGood
    ? Object.fromEntries(
        Object.entries(store.lastGood).filter(([, profileId]) => profileIdSet.has(profileId)),
      )
    : undefined;
  const usageStats = store.usageStats
    ? Object.fromEntries(
        Object.entries(store.usageStats).filter(([profileId]) => profileIdSet.has(profileId)),
      )
    : undefined;
  const runtimePersistedProfileIds = store.runtimePersistedProfileIds?.filter(includesProfile);
  const runtimeExternalProfileIds = store.runtimeExternalProfileIds?.filter(includesProfile);
  return {
    version: store.version,
    profiles,
    ...(order ? { order } : {}),
    ...(lastGood ? { lastGood } : {}),
    ...(usageStats ? { usageStats } : {}),
    ...(runtimePersistedProfileIds ? { runtimePersistedProfileIds } : {}),
    ...(runtimeExternalProfileIds || store.runtimeExternalProfileIdsAuthoritative === true
      ? {
          runtimeExternalProfileIds: runtimeExternalProfileIds ?? [],
          ...(store.runtimeExternalProfileIdsAuthoritative === true
            ? { runtimeExternalProfileIdsAuthoritative: true }
            : {}),
        }
      : {}),
  };
}

function preparedProfileIds(plan: AgentRuntimeAuthPlan): string[] {
  return [plan.forwardedAuthProfileId, ...(plan.forwardedAuthProfileCandidateIds ?? [])].filter(
    (profileId, index, values): profileId is string =>
      Boolean(profileId?.trim()) && values.indexOf(profileId) === index,
  );
}

export function scopeAuthProfileStoreToPreparedPlan(
  store: AuthProfileStore,
  plan: AgentRuntimeAuthPlan,
): AuthProfileStore {
  const profileIds =
    plan.modelRoute?.authRequirement === "api-key" && plan.selectedAuthMode !== "oauth"
      ? []
      : preparedProfileIds(plan);
  return scopeAuthStoreToPreparedCandidates(store, profileIds);
}

function applyResolvedAuthToPlan(params: {
  plan: AgentRuntimeAuthPlan;
  auth: Awaited<ReturnType<typeof getApiKeyForModelCore>>;
  candidates: string[];
}): AgentRuntimeAuthPlan {
  const profileId = params.auth.profileId?.trim() || undefined;
  let source: AgentRuntimeAuthPlan["forwardedAuthProfileSource"];
  let candidates: string[] | undefined;
  if (profileId) {
    const resolvedIndex = params.candidates.indexOf(profileId);
    const remainingCandidates =
      resolvedIndex >= 0 ? params.candidates.slice(resolvedIndex) : [profileId];
    source = params.plan.forwardedAuthProfileId ? params.plan.forwardedAuthProfileSource : "auto";
    candidates = source === "auto" ? remainingCandidates : [profileId];
  }
  return {
    ...params.plan,
    forwardedAuthProfileId: profileId,
    forwardedAuthProfileSource: source,
    forwardedAuthProfileCandidateIds: candidates,
    selectedAuthMode: params.auth.mode,
    selectedAuthFlow: params.auth.authFlow,
  };
}

function assertResolvedAuthMatchesPreparedRoute(params: {
  plan: AgentRuntimeAuthPlan;
  auth: Awaited<ReturnType<typeof getApiKeyForModelCore>>;
}): void {
  const route = params.plan.modelRoute;
  if (
    !route ||
    providerModelRouteAcceptsAuthMode({
      requirement: route.authRequirement,
      mode: params.auth.mode,
      authRequirement: resolveProviderModelAuthPolicy({
        provider: route.provider,
        mode: params.auth.mode,
        authFlow: params.auth.authFlow,
        api: route.api,
        baseUrl: route.baseUrl,
      }).authRequirement,
    })
  ) {
    return;
  }
  throw new Error(
    `Resolved ${params.auth.mode} credentials are incompatible with the selected ${route.authRequirement} route for ${route.provider}.`,
  );
}

export async function resolvePreparedRuntimeModelAuth(
  params: Omit<Parameters<typeof getApiKeyForModelCore>[0], "profileId"> & {
    plan: AgentRuntimeAuthPlan;
  },
): Promise<PreparedRuntimeModelAuthResolution> {
  const { plan, ...authParams } = params;
  const candidates = preparedProfileIds(plan);
  if (candidates.length === 0) {
    const auth = await getApiKeyForModelCore({
      ...authParams,
      store: { version: 1, profiles: {} },
      lockedProfile: false,
      allowAuthProfileFallback: false,
      skipSetupProviderFallback: plan.modelRoute?.provider === "openai",
    });
    assertResolvedAuthMatchesPreparedRoute({ plan, auth });
    return { auth, plan: applyResolvedAuthToPlan({ plan, auth, candidates }) };
  }
  if (plan.forwardedAuthProfileSource !== "auto") {
    const auth = await getApiKeyForModelCore({
      ...authParams,
      profileId: plan.forwardedAuthProfileId,
      lockedProfile: Boolean(plan.forwardedAuthProfileId),
    });
    assertResolvedAuthMatchesPreparedRoute({ plan, auth });
    return { auth, plan: applyResolvedAuthToPlan({ plan, auth, candidates }) };
  }

  const store = params.store;
  const currentCandidates = store
    ? candidates.filter(
        (profileId) => !isProfileInCooldown(store, profileId, undefined, params.model.id),
      )
    : candidates;
  if (currentCandidates.length === 0) {
    throw createAuthProfileCooldownError({
      store,
      provider: plan.providerForAuth,
      modelId: params.model.id,
      profileIds: candidates,
      authAliasLookupParams: { config: params.cfg, workspaceDir: params.workspaceDir },
    });
  }
  const candidateStore = store
    ? scopeAuthStoreToPreparedCandidates(store, currentCandidates)
    : undefined;

  let firstError: unknown;
  let refreshFailure: OAuthRefreshFailureError | undefined;
  for (const profileId of currentCandidates) {
    try {
      const auth = await getApiKeyForModelCore({
        ...authParams,
        profileId,
        lockedProfile: true,
        ...(candidateStore ? { store: candidateStore } : {}),
      });
      assertResolvedAuthMatchesPreparedRoute({ plan, auth });
      return {
        auth,
        plan: applyResolvedAuthToPlan({ plan, auth, candidates: currentCandidates }),
      };
    } catch (error) {
      if (error instanceof SecretSurfaceUnavailableError) {
        throw error;
      }
      if (!refreshFailure && error instanceof OAuthRefreshFailureError) {
        refreshFailure = error;
      }
      firstError ??= error;
    }
  }
  if (refreshFailure) {
    throw refreshFailure;
  }
  throw toErrorObject(firstError, "Prepared runtime auth candidates could not be resolved.");
}
