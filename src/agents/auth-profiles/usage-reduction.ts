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
      otherModelCooldowns: undefined,
    };
  }
  const { cooldownClassification } = params.whamResult;
  if (
    !cooldownClassification &&
    (params.reason === "rate_limit" ||
      (params.computed.blockedReason === "subscription_limit" &&
        isBlockedWindowActiveForModel(params.computed, params.now)))
  ) {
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
    otherModelCooldowns: undefined,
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
          otherModelCooldowns: undefined,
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
  providerManagesAvailability?: boolean;
};

export type PersonalAuthProfileUsageReduction =
  | { kind: "success"; expectedProfile: AuthProfileCredential; lastUsed: number; modelId?: string }
  | ({ kind: "failure" } & AuthProfileFailureReduction);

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
  if (currentWhamResult && (previousStats?.lastProbeAt ?? 0) > input.observedAt) {
    return undefined;
  }
  if (reason === "no_error_details" && !currentWhamResult) {
    return undefined;
  }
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
  const computed = computeNextProfileUsageStats({
    existing,
    now,
    reason,
    modelId,
    retryAfterMs,
    sharedRateLimit: input.sharedRateLimit,
  });
  const previous = existing.rateLimitReset;
  if (
    !computed.otherModelCooldowns &&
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
