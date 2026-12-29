import {
  type AuthProfileStore,
  isProfileInCooldown,
  resolveProfilesUnavailableReason,
} from "../../auth-profiles.js";
import type { AuthProfileFailureReason } from "../../auth-profiles/types.js";
import { shouldUseTransientCooldownProbeSlot } from "../../failover-policy.js";
import type { FailoverReason } from "../../failover/signal.js";
import type { AuthProfileFailurePolicy } from "./auth-profile-failure-policy.types.js";

export function resolveAuthProfileFailureReason(params: {
  failoverReason: FailoverReason | null;
  providerStarted?: boolean;
  transientRateLimit?: boolean;
  policy?: AuthProfileFailurePolicy;
}): AuthProfileFailureReason | null {
  if (
    params.policy === "local" ||
    !params.failoverReason ||
    params.failoverReason === "overloaded" ||
    (params.policy === "local_transient" &&
      params.failoverReason === "rate_limit" &&
      params.transientRateLimit === true) ||
    params.failoverReason === "interrupted" ||
    params.failoverReason === "server_error" ||
    params.failoverReason === "route_unavailable" ||
    params.failoverReason === "tls_certificate" ||
    params.failoverReason === "empty_response" ||
    params.failoverReason === "context_overflow" ||
    params.failoverReason === "format" ||
    (params.failoverReason === "timeout" && params.providerStarted !== true)
  ) {
    return null;
  }
  return params.failoverReason;
}

export function resolveEmbeddedAuthCooldownProbePolicy(params: {
  authStore: AuthProfileStore;
  profileCandidates: Array<string | undefined>;
  lockedProfileId?: string;
  modelId: string;
  allowTransientCooldownProbe: boolean;
}): { probeProfileIds: ReadonlySet<string>; unavailableReason: FailoverReason | null } {
  const autoProfileCandidates = params.profileCandidates.filter(
    (candidate): candidate is string =>
      typeof candidate === "string" && candidate.length > 0 && candidate !== params.lockedProfileId,
  );
  const allAutoProfilesInCooldown =
    autoProfileCandidates.length > 0 &&
    autoProfileCandidates.every((candidate) =>
      isProfileInCooldown(params.authStore, candidate, undefined, params.modelId),
    );
  const unavailableReason = allAutoProfilesInCooldown
    ? (resolveProfilesUnavailableReason({
        store: params.authStore,
        profileIds: autoProfileCandidates,
        forModel: params.modelId,
      }) ?? "unknown")
    : null;
  const probeProfileIds = new Set<string>();
  if (
    params.allowTransientCooldownProbe &&
    allAutoProfilesInCooldown &&
    shouldUseTransientCooldownProbeSlot(unavailableReason)
  ) {
    for (const candidate of autoProfileCandidates) {
      const candidateReason =
        resolveProfilesUnavailableReason({
          store: params.authStore,
          profileIds: [candidate],
          forModel: params.modelId,
        }) ?? "unknown";
      if (shouldUseTransientCooldownProbeSlot(candidateReason)) {
        probeProfileIds.add(candidate);
      }
    }
  }
  return { probeProfileIds, unavailableReason };
}
