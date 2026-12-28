import {
  resolveAuthProfileEligibility,
  resolveAuthProfileOrderWithMetadata,
} from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  getSoonestCooldownExpiry,
  isProfileInCooldown,
  resolveProfilesUnavailableReason,
} from "./auth-profiles/usage-state.js";
import { resolveEmbeddedCyberFailoverConfig } from "./embedded-agent-runner/embedded-cyber-failover.js";
import { isFallbackCandidateSkipped } from "./fallback-skip-cache.js";
import {
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";
import {
  planFallbackCandidateHarnessAuth,
  resolveFallbackAuthScope,
  type ModelFallbackAuthRuntime,
} from "./model-fallback-attempt.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { readCooldownProbe } from "./model-fallback-cooldown.js";
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";
import type { RunWithModelFallbackParams } from "./model-fallback-runner.types.js";
import { planStickySessionFallback } from "./model-fallback-sticky.js";
import type { ModelFallbackCandidate } from "./model-fallback.types.js";
import type { PreparedOperatorModelPolicy } from "./operator-model-policy.types.js";

type Selection = Pick<
  RunWithModelFallbackParams<unknown>,
  | "cfg"
  | "agentId"
  | "agentDir"
  | "resolveConfiguredAuthProfileId"
  | "resolveCandidatePin"
  | "sessionKey"
  | "sessionId"
  | "provider"
  | "model"
  | "manifestPlugins"
  | "userLockedAuthProfileId"
  | "fallbacksOverride"
  | "requestedRouteResolution"
  | "requestedProfileId"
  | "resolveAgentHarnessRuntimeOverride"
> & {
  onEligibilityChangeAt?: (at: number) => void;
};

export function planModelFallback(
  params: Selection &
    Pick<RunWithModelFallbackParams<unknown>, "stickySessionFallback" | "stickyRefusalFallback">,
  operatorModelPolicy?: PreparedOperatorModelPolicy,
) {
  const chain = resolveModelCandidateChain(params);
  const allowed = operatorModelPolicy ? chain.filter(operatorModelPolicy.allows) : chain;
  const stickyFallback = params.resolveCandidatePin
    ? undefined
    : planStickySessionFallback(params, allowed);
  const candidates = stickyFallback?.candidates ?? allowed;
  const requestedCandidate = candidates.find((candidate) => candidate.routeOrigin === "requested");
  return {
    candidates,
    stickyFallback,
    roleFor(candidate: ModelFallbackCandidate) {
      const isPrimary = candidate.routeOrigin === "requested";
      const requestedModel =
        requestedCandidate !== undefined &&
        candidate.provider === requestedCandidate.provider &&
        candidate.model === requestedCandidate.model;
      return { isPrimary, requestedModel };
    },
    profilesFor(
      candidate: ModelFallbackCandidate,
      authStore: AuthProfileStore,
      remaining?: readonly ModelFallbackCandidate[],
      authRuntime?: ModelFallbackAuthRuntime,
    ) {
      const auth = authRuntime ?? {
        resolveAuthProfileEligibility,
        resolveAuthProfileOrderWithMetadata,
      };
      const authSelection = { cfg: params.cfg, store: authStore, provider: candidate.provider };
      const candidatePin = params.resolveCandidatePin?.(candidate, authSelection, remaining);
      if (candidatePin === null) {
        return null;
      }
      const eligiblePin = [
        candidatePin ?? params.userLockedAuthProfileId?.trim(),
        candidate.configuredFallbackProfileId,
      ].find(
        (profileId) =>
          profileId &&
          auth.resolveAuthProfileEligibility({
            ...authSelection,
            profileId,
            includePendingOAuthRefresh: true,
          }).eligible,
      );
      const usesExplicitApiKey =
        !eligiblePin &&
        shouldPreferExplicitConfigApiKeyAuth(params.cfg, candidate.provider) &&
        !candidate.configuredFallbackProfileId &&
        !params.resolveConfiguredAuthProfileId?.(candidate.provider, candidate.model) &&
        resolveProviderEntryApiKeyProfileReference(authSelection).kind === "literal";
      const profileOrder = usesExplicitApiKey
        ? undefined
        : auth.resolveAuthProfileOrderWithMetadata({
            ...authSelection,
            forModel: candidate.model,
            readinessMode: authRuntime ? "execution" : "read-only",
            includePendingOAuthRefresh: true,
          });
      let profileIds = profileOrder?.profileIds ?? [];
      if (eligiblePin) {
        profileIds = params.resolveCandidatePin
          ? [eligiblePin]
          : [...new Set([eligiblePin, ...profileIds])];
      }
      return {
        authSelection,
        pin: eligiblePin,
        profileIds,
        unavailableReason: profileOrder?.unavailableReason,
      };
    },
    orderByRateLimit(authStore: AuthProfileStore | null) {
      return prepareModelFallbackRateLimit(candidates, { ...params, authStore });
    },
  };
}

export function previewModelFallbackAttempt(
  params: Selection & {
    agentId: string;
    authStore: AuthProfileStore | null;
    operatorModelPolicy?: PreparedOperatorModelPolicy;
  },
): (ModelFallbackCandidate & { cooldownProbe?: true }) | undefined {
  const plan = planModelFallback(
    {
      ...params,
      stickySessionFallback: true,
      stickyRefusalFallback: resolveEmbeddedCyberFailoverConfig(params.cfg).mode === "auto",
    },
    params.operatorModelPolicy,
  );
  const { authStore, sessionId } = params;
  const { candidates } = plan.orderByRateLimit(authStore);
  for (const [index, candidate] of candidates.entries()) {
    const role = plan.roleFor(candidate);
    const profiles =
      authStore && params.cfg
        ? plan.profilesFor(
            candidate,
            authStore,
            params.resolveCandidatePin ? candidates.slice(index + 1) : undefined,
          )
        : undefined;
    if (profiles === null) {
      continue;
    }
    const profileIds =
      profiles?.profileIds.length &&
      !planFallbackCandidateHarnessAuth({ ...params, ...candidate }).skipsProviderAuthCooldown
        ? profiles.profileIds
        : undefined;
    if (
      !role.isPrimary &&
      sessionId &&
      isFallbackCandidateSkipped(
        {
          sessionId,
          ...candidate,
          authScope: resolveFallbackAuthScope({
            userLockedAuthProfileId: profiles?.pin,
            profileIds,
          }),
        },
        params.onEligibilityChangeAt,
      )
    ) {
      continue;
    }
    if (!authStore || !profileIds) {
      return candidate;
    }
    const probe = readCooldownProbe({
      candidate,
      ...role,
      hasFallbackCandidates: candidates.length > 1,
      agentDir: params.agentDir,
      authStore,
      candidateAuthProfileIds: profileIds,
      authRuntime: {
        getSoonestCooldownExpiry,
        isProfileInCooldown,
        resolveProfilesUnavailableReason,
      },
    });
    if (!probe) {
      return candidate;
    }
    if (probe.nextChangeAt !== null) {
      params.onEligibilityChangeAt?.(probe.nextChangeAt);
    }
    if (probe.decision.type === "attempt") {
      return { ...candidate, cooldownProbe: true };
    }
  }
  return undefined;
}
