import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getProviderRateLimitState } from "../llm/provider-rate-limit.js";
import { isStoredCredentialCompatibleWithAuthProvider } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { isFailoverError } from "./failover-error.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "./failover/error.js";
import { isFallbackCandidateSkipped } from "./fallback-skip-cache.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import {
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "./model-auth-provider-config.js";
import { resolveModelProviderAuthConfig } from "./model-auth-provider-route.js";
import { resolveFallbackRateLimitModel } from "./model-fallback-rate-limit-model.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelFallbackCandidate,
} from "./model-fallback.types.js";
import {
  getPreparedModelRuntimeBorrowedSnapshot,
  getPreparedModelRuntimePluginGeneration,
} from "./prepared-model-runtime-generation-scope.js";
import type { PreparedModelRuntimeSnapshot } from "./prepared-model-runtime.types.js";
import { providersShareAuthScope } from "./provider-auth-aliases.js";
import { resolveAgentRuntimeAuthPreparation } from "./runtime-plan/prepare-auth.js";

type CandidateRateLimit = { eligible: boolean; retryAt?: number };
type RateLimitSnapshot = ReadonlyMap<ModelFallbackCandidate, CandidateRateLimit>;
type RateLimitContext = {
  cfg: OpenClawConfig | undefined;
  provider?: string;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  sessionId?: string;
  sessionKey?: string;
  userLockedAuthProfileId?: string;
  authStore: AuthProfileStore | null;
  resolveAgentHarnessRuntimeOverride?: (provider: string, model: string) => string | undefined;
};

function orderFallbackCandidatesByRateLimit(
  candidates: ModelFallbackCandidate[],
  snapshot: RateLimitSnapshot,
): { candidates: ModelFallbackCandidate[]; attempts: FallbackAttempt[] } {
  const ordered = candidates.toSorted((left, right) => {
    const leftState = snapshot.get(left);
    const rightState = snapshot.get(right);
    const leftRetryAt =
      leftState?.eligible === false ? Infinity : (leftState?.retryAt ?? -Infinity);
    const rightRetryAt =
      rightState?.eligible === false ? Infinity : (rightState?.retryAt ?? -Infinity);
    return leftRetryAt < rightRetryAt ? -1 : leftRetryAt > rightRetryAt ? 1 : 0;
  });
  const selected = ordered[0];
  if (!selected) {
    return { candidates, attempts: [] };
  }
  const index = candidates.indexOf(selected);
  const attempts: FallbackAttempt[] = candidates
    .slice(0, index)
    .filter((candidate) => snapshot.get(candidate)?.retryAt !== undefined)
    .map(({ provider, model }) => ({
      provider,
      model,
      reason: "rate_limit",
      code: MODEL_FALLBACK_SKIPPED_CODE,
      error: `Shared model token rate limit; trying ${selected.provider}/${selected.model} first`,
    }));
  return {
    candidates: ordered,
    attempts,
  };
}

export function prepareModelFallbackRateLimit(
  candidates: ModelFallbackCandidate[],
  context: RateLimitContext,
  options: { preserveFirstCandidate?: boolean } = {},
) {
  const generation = getPreparedModelRuntimePluginGeneration();
  const prepared = generation && getPreparedModelRuntimeBorrowedSnapshot(generation);
  const preparedModels =
    prepared?.config === context.cfg ? prepared?.fallbackRateLimitModels : undefined;
  const snapshot: RateLimitSnapshot = new Map(
    candidates.length > 1
      ? candidates.map((candidate) => [
          candidate,
          readFallbackCandidateRateLimit({ ...context, candidate, preparedModels }),
        ])
      : [],
  );
  const fixed = options.preserveFirstCandidate ? candidates.slice(0, 1) : [];
  const ordered = orderFallbackCandidatesByRateLimit(candidates.slice(fixed.length), snapshot);
  return {
    ...ordered,
    candidates: [...fixed, ...ordered.candidates],
    cooldownReset: (candidate: ModelFallbackCandidate, authStore: AuthProfileStore) => {
      try {
        const result = prepareFallbackCandidateAuth(
          { ...context, candidate, authStore, preparedModels },
          false,
        )?.preparation;
        const error = result?.kind === "unusable" ? result.error : undefined;
        if (
          isFailoverError(error) &&
          error.code === AUTH_PROFILE_COOLDOWN_ERROR_CODE &&
          error.reason === "rate_limit"
        ) {
          return {
            rateLimitResetAt: error.rateLimitResetAt,
            rateLimitAccounts: error.rateLimitAccounts,
          };
        }
      } catch {
        return {};
      }
      return {};
    },
    isFinalAttempt(
      chain: ModelFallbackCandidate[],
      index: number,
      excluded: ReadonlySet<string>,
      isCandidateEligible?: (candidate: ModelFallbackCandidate) => boolean | undefined,
    ) {
      return !chain
        .slice(index + 1)
        .some(
          (candidate) =>
            !excluded.has(candidate.provider) &&
            snapshot.get(candidate)?.eligible !== false &&
            isCandidateEligible?.(candidate) !== false,
        );
    },
  };
}

type FallbackAuthContext = RateLimitContext & {
  candidate: ModelFallbackCandidate;
  preparedModels?: PreparedModelRuntimeSnapshot["fallbackRateLimitModels"];
};

function prepareFallbackCandidateAuth(
  params: FallbackAuthContext,
  allowTransientCooldownProbe: boolean,
) {
  const { candidate, cfg, authStore } = params;
  const lookup = { provider: candidate.provider, modelId: candidate.model, cfg };
  const routeKey = buildModelCatalogRef(candidate.provider, candidate.model);
  const model = params.preparedModels?.has(routeKey)
    ? params.preparedModels.get(routeKey)
    : resolveFallbackRateLimitModel(lookup);
  if (!model && allowTransientCooldownProbe) {
    return undefined;
  }
  const runtime =
    params.resolveAgentHarnessRuntimeOverride?.(candidate.provider, candidate.model) ??
    resolveAgentHarnessPolicy({
      ...lookup,
      config: cfg,
      modelApi: model?.api,
      modelBaseUrl: model?.baseUrl,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
    }).runtime;
  if (allowTransientCooldownProbe && runtime !== "openclaw" && runtime !== "auto") {
    return undefined;
  }
  const userProfileId = params.userLockedAuthProfileId;
  const userProfile = userProfileId ? authStore?.profiles[userProfileId] : undefined;
  const authConfig = resolveModelProviderAuthConfig({
    config: cfg,
    provider: candidate.provider,
    modelId: candidate.model,
    modelBaseUrl: model?.baseUrl,
    workspaceDir: params.workspaceDir,
  });
  const aliasParams = { config: authConfig, workspaceDir: params.workspaceDir };
  const userProfileApplies = userProfileId
    ? userProfile
      ? isStoredCredentialCompatibleWithAuthProvider({
          cfg: authConfig,
          authAliasLookupParams: aliasParams,
          provider: candidate.provider,
          credential: userProfile,
        })
      : params.provider
        ? providersShareAuthScope(candidate.provider, params.provider, aliasParams)
        : undefined
    : undefined;
  if (userProfileId && userProfileApplies === undefined && !candidate.configuredFallbackProfileId) {
    return undefined;
  }
  const authProfileId =
    userProfileId && userProfileApplies ? userProfileId : candidate.configuredFallbackProfileId;
  if (authProfileId && !authStore?.profiles[authProfileId]) {
    return undefined;
  }
  const preparation = resolveAgentRuntimeAuthPreparation({
    provider: candidate.provider,
    modelId: candidate.model,
    modelApi: model?.api,
    modelBaseUrl: model?.baseUrl,
    config: authConfig,
    agentId: params.agentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    authProfileStore: authStore ?? { version: 1, profiles: {} },
    sessionAuthProfileId: authProfileId,
    sessionAuthProfileSource: authProfileId ? "user" : undefined,
    allowTransientCooldownProbe,
    harnessId: allowTransientCooldownProbe ? "openclaw" : runtime,
  });

  return { preparation, model };
}

function readFallbackCandidateRateLimit(params: FallbackAuthContext): CandidateRateLimit {
  const { candidate, cfg, authStore } = params;
  try {
    const auth = prepareFallbackCandidateAuth(params, true);
    if (auth?.preparation.kind === "unusable") {
      return { eligible: authStore === null };
    }
    if (!auth?.model) {
      return { eligible: true };
    }
    const { model, preparation } = auth;
    const prepared = preparation.auth;
    const authScope = prepared.plan.forwardedAuthProfileId;
    if (
      candidate.routeOrigin !== "requested" &&
      params.sessionId &&
      isFallbackCandidateSkipped({ sessionId: params.sessionId, ...candidate, authScope })
    ) {
      return { eligible: false };
    }
    const attempt = prepared.attempts[0];
    if (
      !attempt ||
      (attempt.kind === "profile" &&
        authStore &&
        isProfileInCooldown(authStore, attempt.profileId, undefined, candidate.model))
    ) {
      return { eligible: true };
    }
    let retryAt = Infinity;
    const profile = attempt.kind === "profile" ? authStore?.profiles[attempt.profileId] : undefined;
    const source = attempt.plan.credentialSource;
    const direct = source?.kind === "direct" ? source.evidence : undefined;
    const apiKeys = profile
      ? [
          profile.type === "api_key"
            ? profile.keyRef
              ? undefined
              : profile.key
            : profile.type === "token"
              ? profile.tokenRef
                ? undefined
                : profile.token
              : undefined,
        ]
      : direct === "provider-config" || direct === "environment"
        ? [
            resolveUsableCustomProviderApiKey({ cfg, provider: candidate.provider })?.apiKey,
            ...(direct === "environment"
              ? [resolveConfigAwareEnvApiKey(cfg, candidate.provider)?.apiKey]
              : []),
          ].filter((key): key is string => Boolean(key))
        : [];
    const route = attempt.plan.modelRoute;
    for (const apiKey of apiKeys.length ? apiKeys : [undefined]) {
      const state = getProviderRateLimitState(
        route ? { ...model, baseUrl: route.baseUrl } : model,
        { apiKey: apiKey && !isNonSecretApiKeyMarker(apiKey) ? apiKey : undefined },
      );
      if (!state) {
        return { eligible: true };
      }
      retryAt = Math.min(retryAt, state.retryAt);
    }
    return { eligible: true, ...(Number.isFinite(retryAt) ? { retryAt } : {}) };
  } catch {
    return { eligible: true };
  }
}
