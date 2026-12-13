import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { hasUsableOAuthCredential } from "./credential-state.js";
import { isPendingOAuthRefreshFence } from "./oauth-refresh-marker.js";
import type {
  AuthProfileCooldownClassification,
  AuthProfileCredential,
  AuthProfileFailureReason,
  ProfileUsageStats,
} from "./types.js";
import { computeNextProfileUsageStats, resolveUsageWindowUntil } from "./usage-failure-state.js";
import {
  isActiveUnusableWindow,
  isBlockedWindowActiveForModel,
  isProviderManagedCooldownReason,
} from "./usage-state.js";

export type WhamCooldownProbeResult = {
  available?: true;
  /** Ordinary capacity can recover other model-scoped blocks while this model is restricted. */
  exceptModel?: string;
  cooldownMs: number;
  cooldownClassification?: AuthProfileCooldownClassification;
  blockedUntil?: number;
};

export function isSameWhamCredential(
  expected: AuthProfileCredential,
  current: AuthProfileCredential | undefined,
): boolean {
  return (
    expected.type === "oauth" &&
    current?.type === "oauth" &&
    normalizeProviderId(expected.provider) === normalizeProviderId(current.provider) &&
    expected.access === current.access &&
    expected.idToken === current.idToken &&
    expected.accountId === current.accountId
  );
}

export function resolveActiveWindowUntil(value: unknown, now: number): number {
  const timestampMs = asDateTimestampMs(value);
  return timestampMs !== undefined && timestampMs > now ? timestampMs : 0;
}

function applyWhamCooldownResult(params: {
  existing: ProfileUsageStats;
  computed: ProfileUsageStats;
  now: number;
  reason: AuthProfileFailureReason;
  whamResult: WhamCooldownProbeResult;
}): ProfileUsageStats {
  const existingActiveCooldownUntil = resolveActiveWindowUntil(
    params.existing.cooldownUntil,
    params.now,
  );
  if (params.whamResult.blockedUntil) {
    return {
      ...params.computed,
      lastProbeAt: params.now,
      // The authenticated quota snapshot supersedes an older reset, even if earlier.
      blockedUntil: params.whamResult.blockedUntil,
      blockedReason: "subscription_limit",
      blockedSource: "wham",
      blockedModel: undefined,
      blockedScope: undefined,
      cooldownUntil: undefined,
      cooldownReason: undefined,
      cooldownClassification: undefined,
      cooldownModel: undefined,
      rateLimitReset: undefined,
    };
  }
  const { cooldownClassification } = params.whamResult;
  if (
    !cooldownClassification &&
    (params.reason === "rate_limit" ||
      (params.computed.blockedReason === "subscription_limit" &&
        isBlockedWindowActiveForModel(params.computed, params.now)))
  ) {
    // A probe without an exhausted window or auth evidence adds no local delay:
    // a rate limit keeps only its provider deadline and a block keeps its reset.
    return {
      ...params.computed,
      lastProbeAt: params.now,
    };
  }
  return {
    ...params.computed,
    lastProbeAt: params.now,
    cooldownUntil: Math.max(
      existingActiveCooldownUntil,
      resolveUsageWindowUntil(params.now, params.whamResult.cooldownMs),
    ),
    cooldownReason: cooldownClassification
      ? cooldownClassification === "wham_token_expired"
        ? "auth"
        : "auth_permanent"
      : params.computed.cooldownReason,
    cooldownClassification,
    cooldownModel: cooldownClassification ? undefined : params.computed.cooldownModel,
    rateLimitReset: undefined,
  };
}

export function reconcileWhamBlock(
  stats: ProfileUsageStats,
  result: WhamCooldownProbeResult,
  now: number,
): ProfileUsageStats {
  if (
    result.exceptModel &&
    (stats.blockedScope !== "model" ||
      !stats.blockedModel ||
      stats.blockedModel === result.exceptModel)
  ) {
    return stats;
  }
  return {
    ...stats,
    blockedUntil: result.blockedUntil,
    blockedReason: result.available ? undefined : "subscription_limit",
    blockedSource: result.available ? undefined : "wham",
    blockedModel: result.available ? undefined : stats.blockedModel,
    blockedScope: result.available ? undefined : stats.blockedScope,
    ...(stats.cooldownReason === "rate_limit" &&
    isBlockedWindowActiveForModel(stats, now, stats.cooldownModel ?? null)
      ? {
          cooldownUntil: undefined,
          cooldownReason: undefined,
          cooldownClassification: undefined,
          cooldownModel: undefined,
          rateLimitReset: undefined,
        }
      : {}),
  };
}

export type AuthProfileFailureReduction = {
  expectedProfile: AuthProfileCredential;
  rejectedOAuthAccessHash?: string;
  observedAt: number;
  reason: AuthProfileFailureReason;
  modelId?: string;
  sharedRateLimit?: boolean;
  retryAfterMs?: number;
  whamResult: WhamCooldownProbeResult | null;
  probeEligible: boolean;
  /** Resolved by the caller: workers cannot read plugin metadata. */
  providerManagesAvailability?: boolean;
};

export type PersonalAuthProfileUsageReduction =
  | { kind: "success"; expectedProfile: AuthProfileCredential; lastUsed: number; modelId?: string }
  | ({ kind: "failure" } & AuthProfileFailureReduction);

/** Both writers reduce their current row using the same prepared provider observation. */
export function reduceAuthProfileFailure(
  profile: AuthProfileCredential | undefined,
  previousStats: ProfileUsageStats | undefined,
  input: AuthProfileFailureReduction,
  now: number,
): ProfileUsageStats | undefined {
  if (!profile || profile.setup?.replacement) {
    return undefined;
  }
  const { expectedProfile, reason, modelId, retryAfterMs, whamResult } = input;
  if (reason === "auth") {
    if (profile.type === "oauth" && isPendingOAuthRefreshFence(profile)) {
      return undefined;
    }
    if (
      input.rejectedOAuthAccessHash &&
      expectedProfile.type === "oauth" &&
      (isPendingOAuthRefreshFence(expectedProfile) ||
        (hasUsableOAuthCredential(expectedProfile, { now, refreshMarginMs: 0 }) &&
          sha256Hex(expectedProfile.access) !== input.rejectedOAuthAccessHash))
    ) {
      return undefined;
    }
  }
  const currentWhamResult =
    whamResult &&
    input.probeEligible &&
    profile.type === "oauth" &&
    isFutureDateTimestampMs(profile.expires, { nowMs: now }) &&
    isSameWhamCredential(expectedProfile, profile)
      ? whamResult
      : null;
  // Successful use also advances lastProbeAt, including inherited profiles.
  if (currentWhamResult && (previousStats?.lastProbeAt ?? 0) > input.observedAt) {
    return undefined;
  }
  if (reason === "no_error_details" && !currentWhamResult) {
    return undefined;
  }
  // Readers never enforce a provider-managed capacity window (for example one stored
  // before the provider opted in). Treat it as already expired, so a later failure
  // neither inherits its deadline nor escalates from its stale failure count.
  const stored =
    previousStats &&
    input.providerManagesAvailability &&
    isProviderManagedCooldownReason(previousStats.cooldownReason) &&
    isActiveUnusableWindow(previousStats.cooldownUntil, now)
      ? { ...previousStats, cooldownUntil: now }
      : previousStats;
  const existing =
    currentWhamResult?.available && stored?.blockedReason === "subscription_limit"
      ? reconcileWhamBlock(stored, currentWhamResult, now)
      : (stored ?? {});
  const computed = computeNextProfileUsageStats({ existing, now, reason, modelId, retryAfterMs });
  // One model's reply cannot disprove an overlapping, explicitly shared provider floor.
  const previous = existing.rateLimitReset;
  if (
    input.sharedRateLimit !== undefined &&
    computed !== existing &&
    computed.rateLimitReset?.model &&
    (input.sharedRateLimit || (previous && !previous.model && previous.at > now)) &&
    resolveUsageWindowUntil(now, retryAfterMs ?? 0) > now
  ) {
    return { ...computed, rateLimitReset: { at: computed.rateLimitReset.at } };
  }
  return currentWhamResult
    ? applyWhamCooldownResult({ existing, computed, now, reason, whamResult: currentWhamResult })
    : computed;
}
