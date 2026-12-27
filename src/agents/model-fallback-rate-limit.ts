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
import { resolveFallbackRateLimitModel } from "./model-fallback-rate-limit-model.js";
import type { RunWithModelFallbackParams } from "./model-fallback-runner.types.js";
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
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

type CandidateRateLimit = { eligible: boolean; retryAt?: number };
type RateLimitSnapshot = ReadonlyMap<ModelFallbackCandidate, CandidateRateLimit>;
type RateLimitContext = {
  onEligibilityChangeAt?: (at: number) => void;
  cfg: OpenClawConfig | undefined;
  agentId?: string;
  agentDir?: string;
  sessionId?: string;
  sessionKey?: string;
  userLockedAuthProfileId?: string;
  resolveCandidatePin?: RunWithModelFallbackParams<unknown>["resolveCandidatePin"];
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
  return {
    ...orderFallbackCandidatesByRateLimit(candidates, snapshot),
    cooldownReset: (candidate: ModelFallbackCandidate, authStore: AuthProfileStore) => {
      try {
        prepareFallbackCandidateAuth({ ...context, candidate, authStore, preparedModels }, false);
      } catch (error) {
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
      }
      return {};
    },
    isFinalAttempt(chain: ModelFallbackCandidate[], index: number, excluded: ReadonlySet<string>) {
      return !chain
        .slice(index + 1)
        .some(
          (candidate) =>
            !excluded.has(candidate.provider) && snapshot.get(candidate)?.eligible !== false,
        );
    },
  };
}

type FallbackAuthContext = RateLimitContext & {
  candidate: ModelFallbackCandidate;
  preparedModels?: PreparedModelRuntimeSnapshot["fallbackRateLimitModels"];
};

export function resolveFallbackAuthProfileId(
  params: Pick<FallbackAuthContext, "candidate" | "cfg" | "authStore" | "userLockedAuthProfileId">,
) {
  const { candidate, cfg, authStore } = params;
  const userProfileId = params.userLockedAuthProfileId;
  const userProfile = userProfileId ? authStore?.profiles[userProfileId] : undefined;
  return userProfileId &&
    (!userProfile ||
      isStoredCredentialCompatibleWithAuthProvider({
        cfg,
        provider: candidate.provider,
        credential: userProfile,
      }))
    ? userProfileId
    : candidate.configuredFallbackProfileId;
}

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
  const pin = params.resolveCandidatePin?.(
    candidate,
    authStore ? { store: authStore, cfg } : undefined,
  );
  if (pin === null) {
    return null;
  }
  const authProfileId = resolveFallbackAuthProfileId({
    ...params,
    userLockedAuthProfileId: pin ?? params.userLockedAuthProfileId,
  });
  if (authProfileId && !authStore?.profiles[authProfileId]) {
    return undefined;
  }
  const prepared = prepareAgentRuntimeAuth({
    provider: candidate.provider,
    modelId: candidate.model,
    modelApi: model?.api,
    modelBaseUrl: model?.baseUrl,
    config: cfg,
    agentId: params.agentId,
    agentDir: params.agentDir,
    authProfileStore: authStore ?? { version: 1, profiles: {} },
    sessionAuthProfileId: authProfileId,
    sessionAuthProfileSource: authProfileId ? "user" : undefined,
    allowTransientCooldownProbe,
    harnessId: allowTransientCooldownProbe ? "openclaw" : runtime,
  });

  return { prepared, model };
}

function readFallbackCandidateRateLimit(params: FallbackAuthContext): CandidateRateLimit {
  const { candidate, cfg, authStore } = params;
  try {
    const auth = prepareFallbackCandidateAuth(params, true);
    if (auth === null) {
      return { eligible: false };
    }
    if (!auth?.model) {
      return { eligible: true };
    }
    const { model, prepared } = auth;
    const authScope = prepared.plan.forwardedAuthProfileId;
    if (
      !params.resolveCandidatePin &&
      candidate.routeOrigin !== "requested" &&
      params.sessionId &&
      isFallbackCandidateSkipped(
        { sessionId: params.sessionId, ...candidate, authScope },
        params.onEligibilityChangeAt,
      )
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
    let expiresAt = Infinity;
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
      expiresAt = Math.min(expiresAt, state.expiresAt);
    }
    if (Number.isFinite(expiresAt)) {
      params.onEligibilityChangeAt?.(Math.ceil(expiresAt));
    }
    return { eligible: true, ...(Number.isFinite(retryAt) ? { retryAt } : {}) };
  } catch (error) {
    return { eligible: Boolean(params.resolveCandidatePin) || !isFailoverError(error) };
  }
}
