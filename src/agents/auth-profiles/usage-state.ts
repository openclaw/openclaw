import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { resolveProviderManagesOwnAvailability } from "../../plugins/provider-availability-policy.js";
import { isStringOption } from "../../utils/string-readers.js";
import { keepActiveModelCooldowns, readModelCooldown } from "./model-cooldowns.js";
import type { AuthProfileFailureReason, AuthProfileStore, ProfileUsageStats } from "./types.js";

const FAILURE_REASON_PRIORITY: AuthProfileFailureReason[] = [
  "auth_permanent",
  "auth",
  "session_expired",
  "billing",
  "format",
  "model_not_found",
  "overloaded",
  "timeout",
  "rate_limit",
  "empty_response",
  "no_error_details",
  "unclassified",
  "unknown",
];
export const AUTH_PROFILE_FAILURE_REASONS: ReadonlySet<AuthProfileFailureReason> = new Set(
  FAILURE_REASON_PRIORITY,
);

const [blockedFields, cooldownFields, disabledFields] = [
  ["blockedUntil", "blockedReason", "blockedSource", "blockedModel", "blockedScope"],
  ["cooldownUntil", "cooldownReason", "cooldownClassification", "cooldownModel", "rateLimitReset"],
  ["disabledUntil", "disabledReason"],
] as const;
const expiryWindows = [cooldownFields, blockedFields, disabledFields];
const clearedWindows = Object.fromEntries(
  [...blockedFields, ...cooldownFields, ...disabledFields].map((field) => [field, undefined]),
);

/** Clears failure windows while preserving unrelated usage history. */
export function resetAuthProfileFailureState(
  existing: ProfileUsageStats,
  overrides?: Partial<ProfileUsageStats>,
  successfulModel?: string,
): ProfileUsageStats {
  const modelCooldowns = successfulModel
    ? keepActiveModelCooldowns(
        existing.modelCooldowns,
        overrides?.lastProbeAt ?? Date.now(),
        successfulModel,
      )
    : undefined;
  return {
    ...existing,
    errorCount: 0,
    ...clearedWindows,
    failureCounts: undefined,
    lastRateLimitAt: modelCooldowns ? existing.lastRateLimitAt : undefined,
    modelCooldowns,
    // A sibling model succeeding does not replenish this model's quota.
    ...(successfulModel && existing.cooldownModel && existing.cooldownModel !== successfulModel
      ? {
          cooldownUntil: existing.cooldownUntil,
          cooldownReason: existing.cooldownReason,
          cooldownClassification: existing.cooldownClassification,
          cooldownModel: existing.cooldownModel,
          rateLimitReset: existing.rateLimitReset,
          errorCount: existing.errorCount,
          failureCounts: existing.failureCounts,
          lastRateLimitAt: existing.lastRateLimitAt,
        }
      : {}),
    ...overrides,
  };
}

export function isRetiredLocalCooldownReason(
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return reason === "timeout" || reason === "model_not_found" || reason === "overloaded";
}

/** Reasons a provider that manages its own availability recovers without a local cooldown. */
export function isProviderManagedCooldownReason(
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return reason === "rate_limit" || reason === "overloaded";
}

/** Only provider-managed transient capacity failures bypass the local cooldown. */
export function isAuthCooldownBypassedForProvider(
  provider: string | undefined,
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return (
    isProviderManagedCooldownReason(reason) && resolveProviderManagesOwnAvailability(provider ?? "")
  );
}

/** Projects enforced health while preserving stored evidence and permanent failures. */
export function readAuthProfileUsageStats(
  store: AuthProfileStore,
  profileId: string,
): ProfileUsageStats | undefined {
  const stats = store.usageStats?.[profileId];
  if (
    !stats ||
    (!stats.modelCooldowns && !isProviderManagedCooldownReason(stats.cooldownReason)) ||
    !isAuthCooldownBypassedForProvider(store.profiles[profileId]?.provider, "rate_limit")
  ) {
    return stats;
  }
  return {
    ...stats,
    modelCooldowns: undefined,
    ...(isProviderManagedCooldownReason(stats.cooldownReason)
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

export function resolveInlineProviderApiKeyUsageId(provider: string): string {
  return `inline-api-key:${normalizeProviderId(provider)}`;
}

/** Reads health recorded for the canonical inline API-key identity. */
export function readInlineProviderApiKeyUsage(store: AuthProfileStore, provider: string) {
  const stats = store.usageStats?.[resolveInlineProviderApiKeyUsageId(provider)];
  return { stats, unusableUntil: stats ? resolveProfileUnusableUntil(stats, null) : null };
}

// Per-attempt transient failures (#87462, #116464): block only the failing
// model so fallback models on the same auth profile can still try. A model that
// the provider does not serve (model_not_found) says nothing about sibling
// models, so it stays model-scoped too. Other reasons (auth, billing, format,
// server_error) remain profile-wide.
/** Returns true when a failure should only cool down the failing model. */
export function isModelScopedCooldownReason(reason: AuthProfileFailureReason | undefined): boolean {
  return reason === "rate_limit" || reason === "timeout" || reason === "model_not_found";
}

/** Omit the model for any recorded hold; pass null for account-wide holds only. */
export function resolveProfileUnusableUntil(
  stats: Pick<
    ProfileUsageStats,
    | "blockedUntil"
    | "blockedModel"
    | "blockedScope"
    | "cooldownUntil"
    | "cooldownReason"
    | "cooldownModel"
    | "modelCooldowns"
    | "disabledUntil"
  >,
  forModel?: string | null,
): number | null {
  const blockedUntil = isBlockScopedToDifferentModel(stats, forModel)
    ? undefined
    : stats.blockedUntil;
  const cooldownUntil = isCooldownScopedToDifferentModel(stats, forModel)
    ? undefined
    : stats.cooldownUntil;
  const values = [
    blockedUntil,
    cooldownUntil,
    stats.disabledUntil,
    ...(forModel === undefined
      ? Object.values(stats.modelCooldowns ?? {})
      : [readModelCooldown(stats, forModel)]),
  ]
    .map((value) => asDateTimestampMs(value))
    .filter((value): value is number => value !== undefined && value > 0);
  return values.length > 0 ? Math.max(...values) : null;
}

/** Resolves the latest window governing account failure counters. */
export function resolveAccountBackoffUntil(
  stats: Pick<
    ProfileUsageStats,
    | "blockedUntil"
    | "blockedModel"
    | "blockedScope"
    | "cooldownUntil"
    | "cooldownReason"
    | "cooldownModel"
    | "disabledUntil"
  >,
): number | null {
  // Legacy scalar cooldowns can own counters, even when scoped to a model.
  return resolveProfileUnusableUntil({
    ...stats,
    blockedUntil: isBlockScopedToDifferentModel(stats, null) ? undefined : stats.blockedUntil,
    modelCooldowns: undefined,
  });
}

/** Returns true when an unusable timestamp is active at the supplied clock time. */
export function isActiveUnusableWindow(until: number | undefined, now: number): boolean {
  const timestamp = asDateTimestampMs(until);
  return timestamp !== undefined && timestamp > 0 && now < timestamp;
}

export function isBlockedWindowActiveForModel(
  stats: Pick<ProfileUsageStats, "blockedUntil" | "blockedModel" | "blockedScope">,
  now: number,
  forModel?: string | null,
): boolean {
  return (
    !isBlockScopedToDifferentModel(stats, forModel) &&
    isActiveUnusableWindow(stats.blockedUntil, now)
  );
}

function isBlockScopedToDifferentModel(
  stats: Pick<ProfileUsageStats, "blockedModel" | "blockedScope">,
  forModel?: string | null,
): boolean {
  // Legacy rows carried blockedModel for profile-wide blocks without a scope marker.
  // Only explicit model scope narrows them; unmarked rows stay wide until expiry.
  return Boolean(
    (forModel === null || forModel) &&
    stats.blockedScope === "model" &&
    stats.blockedModel &&
    (forModel === null || stats.blockedModel !== forModel),
  );
}

export function isCooldownScopedToDifferentModel(
  stats: Pick<ProfileUsageStats, "cooldownReason" | "cooldownModel">,
  forModel?: string | null,
): boolean {
  return Boolean(
    (forModel === null || forModel) &&
    isModelScopedCooldownReason(stats.cooldownReason) &&
    stats.cooldownModel &&
    (forModel === null || stats.cooldownModel !== forModel),
  );
}

function shouldBypassModelScopedCooldown(
  stats: ProfileUsageStats,
  now: number,
  forModel?: string | null,
): boolean {
  return (
    isCooldownScopedToDifferentModel(stats, forModel) &&
    !isBlockedWindowActiveForModel(stats, now, forModel) &&
    !isActiveUnusableWindow(stats.disabledUntil, now)
  );
}

function readActiveModelRateLimitUntil(
  stats: ProfileUsageStats,
  now: number,
  forModel?: string | null,
): number | undefined {
  if (forModel !== undefined) {
    const until = readModelCooldown(stats, forModel);
    return isActiveUnusableWindow(until, now) ? until : undefined;
  }
  let latest: number | undefined;
  for (const until of Object.values(stats.modelCooldowns ?? {})) {
    if (isActiveUnusableWindow(until, now) && (latest === undefined || until > latest)) {
      latest = until;
    }
  }
  return latest;
}

/** Checks any cooldown when the model is omitted; pass null for account-wide holds only. */
export function isProfileInCooldown(
  store: AuthProfileStore,
  profileId: string,
  now?: number,
  forModel?: string | null,
): boolean {
  const stats = readAuthProfileUsageStats(store, profileId);
  if (!stats) {
    return false;
  }
  const ts = now ?? Date.now();
  const unusableUntil = resolveProfileUnusableUntil(stats, forModel);
  return unusableUntil !== null && ts < unusableUntil;
}

/**
 * Return the soonest `unusableUntil` timestamp (ms epoch) among the given
 * profiles, or `null` when no profile has a recorded cooldown. Note: the
 * returned timestamp may be in the past if the cooldown has already expired.
 */
export function getSoonestCooldownExpiry(
  store: AuthProfileStore,
  profileIds: string[],
  options?: { now?: number; forModel?: string },
): number | null {
  const ts = options?.now ?? Date.now();
  const model = options?.forModel;
  let soonest: number | null = null;
  for (const id of profileIds) {
    const stats = readAuthProfileUsageStats(store, id);
    if (!stats) {
      continue;
    }
    const modelUntil = readModelCooldown(stats, model);
    if (modelUntil === undefined && shouldBypassModelScopedCooldown(stats, ts, model)) {
      continue;
    }
    const until = resolveProfileUnusableUntil(stats, model);
    if (until !== null && (soonest === null || until < soonest)) {
      soonest = until;
    }
  }
  return soonest;
}

/** Returns the next usable deadline only when its account recorded a rate limit for this model. */
export function getStoredRateLimitResetAt(
  store: AuthProfileStore,
  profileIds: string[],
  model: string,
): number | undefined {
  const now = Date.now();
  const resetAt = getSoonestCooldownExpiry(store, profileIds, { now, forModel: model });
  if (resetAt === null || resetAt <= now) {
    return undefined;
  }
  for (const id of profileIds) {
    const stats = readAuthProfileUsageStats(store, id);
    if (!stats || resolveProfileUnusableUntil(stats, model) !== resetAt) {
      continue;
    }
    if (
      readModelCooldown(stats, model) === resetAt ||
      (stats.blockedUntil === resetAt &&
        stats.blockedReason === "subscription_limit" &&
        isBlockedWindowActiveForModel(stats, now, model)) ||
      (stats.cooldownUntil === resetAt &&
        stats.cooldownReason === "rate_limit" &&
        stats.rateLimitReset?.at === resetAt &&
        (!stats.rateLimitReset.model || stats.rateLimitReset.model === model) &&
        !isCooldownScopedToDifferentModel(stats, model))
    ) {
      return resetAt;
    }
  }
  return undefined;
}

/** Clear each expired window in memory; the next store write persists it. */
export function clearExpiredCooldowns(store: AuthProfileStore, now?: number): boolean {
  const usageStats = store.usageStats;
  if (!usageStats) {
    return false;
  }

  const ts = now ?? Date.now();
  const expired = (until: number | undefined) =>
    typeof until === "number" && Number.isFinite(until) && until > 0 && ts >= until;
  let mutated = false;

  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats) {
      continue;
    }

    let profileMutated = false;
    for (const fields of expiryWindows) {
      if (expired(stats[fields[0]])) {
        for (const field of fields) {
          stats[field] = undefined;
        }
        profileMutated = true;
      }
    }

    if (profileMutated && resolveAccountBackoffUntil(stats) === null) {
      stats.errorCount = 0;
      stats.failureCounts = undefined;
    }

    const activeModelCooldowns = keepActiveModelCooldowns(stats.modelCooldowns, ts);
    if (activeModelCooldowns !== stats.modelCooldowns) {
      stats.modelCooldowns = activeModelCooldowns;
      profileMutated = true;
    }

    if (profileMutated) {
      usageStats[profileId] = stats;
      mutated = true;
    }
  }

  return mutated;
}

/**
 * Infer the most likely reason all candidate profiles are currently unavailable.
 *
 * We prefer explicit active `disabledReason` values (for example billing/auth)
 * over generic cooldown buckets, then fall back to failure-count signals.
 * Pass null to diagnose account-wide holds only.
 */
export function resolveProfilesUnavailableReason(params: {
  store: AuthProfileStore;
  profileIds: string[];
  now?: number;
  forModel?: string | null;
  includeModelCooldowns?: boolean;
}): AuthProfileFailureReason | null {
  const now = params.now ?? Date.now();
  const scores = new Map<AuthProfileFailureReason, number>();
  const addScore = (reason: AuthProfileFailureReason, value: number) => {
    if (!AUTH_PROFILE_FAILURE_REASONS.has(reason) || value <= 0 || !Number.isFinite(value)) {
      return;
    }
    scores.set(reason, (scores.get(reason) ?? 0) + value);
  };

  for (const profileId of params.profileIds) {
    const stats = readAuthProfileUsageStats(params.store, profileId);
    if (!stats) {
      continue;
    }

    const disabledActive = isActiveUnusableWindow(stats.disabledUntil, now);
    if (
      disabledActive &&
      stats.disabledReason &&
      AUTH_PROFILE_FAILURE_REASONS.has(stats.disabledReason)
    ) {
      // Disabled reasons are explicit and high-signal; weight heavily.
      addScore(stats.disabledReason, 1_000);
      continue;
    }

    if (isBlockedWindowActiveForModel(stats, now, params.forModel)) {
      addScore("rate_limit", 1_000);
      continue;
    }

    const cooldownActive =
      !isCooldownScopedToDifferentModel(stats, params.forModel) &&
      isActiveUnusableWindow(stats.cooldownUntil, now);
    // Like the legacy scalar, model-less diagnostics report a reason, not account availability.
    const modelRateLimitUntil =
      params.includeModelCooldowns === false
        ? undefined
        : readActiveModelRateLimitUntil(stats, now, params.forModel);
    if (
      modelRateLimitUntil !== undefined &&
      (!cooldownActive ||
        (modelRateLimitUntil > (stats.cooldownUntil ?? 0) &&
          (isRetiredLocalCooldownReason(stats.cooldownReason) ||
            stats.cooldownReason === "rate_limit")))
    ) {
      addScore("rate_limit", 1_000);
      continue;
    }
    if (!cooldownActive) {
      continue;
    }

    if (stats.cooldownReason && AUTH_PROFILE_FAILURE_REASONS.has(stats.cooldownReason)) {
      addScore(stats.cooldownReason, 1_000);
      continue;
    }

    let recordedReason = false;
    for (const [reason, rawCount] of Object.entries(stats.failureCounts ?? {})) {
      const count = typeof rawCount === "number" ? rawCount : 0;
      if (!isStringOption(reason, AUTH_PROFILE_FAILURE_REASONS) || count <= 0) {
        continue;
      }
      addScore(reason, count);
      recordedReason = true;
    }
    if (!recordedReason) {
      // No failure counts recorded for this cooldown window. Previously this
      // defaulted to "rate_limit", which caused false "rate limit reached"
      // warnings when the actual reason was unknown (e.g. transient network
      // blip or server error without a classified failure count).
      addScore("unknown", 1);
    }
  }

  let best: AuthProfileFailureReason | null = null;
  let bestScore = -1;
  for (const reason of FAILURE_REASON_PRIORITY) {
    const score = scores.get(reason);
    if (score !== undefined && score > bestScore) {
      best = reason;
      bestScore = score;
    }
  }
  return best;
}

/** Keeps legacy display holds without showing a timed model cooldown as credential-wide. */
export function resolveProfileUnusableUntilForDisplay(
  store: AuthProfileStore,
  profileId: string,
): number | null {
  const stats = readAuthProfileUsageStats(store, profileId);
  if (!stats) {
    return null;
  }
  return resolveProfileUnusableUntil({ ...stats, modelCooldowns: undefined });
}
