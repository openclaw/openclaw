import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { resolveProviderManagesOwnAvailability } from "../../plugins/provider-availability-policy.js";
import { isStringOption } from "../../utils/string-readers.js";
import type {
  AuthProfileFailureReason,
  AuthProfileStore,
  ModelCooldown,
  ProfileUsageStats,
  ProviderRateLimitReset,
} from "./types.js";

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
  [
    "cooldownUntil",
    "cooldownReason",
    "cooldownClassification",
    "cooldownModel",
    "rateLimitReset",
    "otherModelCooldowns",
  ],
  ["disabledUntil", "disabledReason"],
] as const;
const expiryWindows = [cooldownFields, blockedFields, disabledFields];
const clearedCooldown = Object.fromEntries(cooldownFields.map((field) => [field, undefined]));
const clearedWindows = Object.fromEntries(
  [...blockedFields, ...cooldownFields, ...disabledFields].map((field) => [field, undefined]),
);

export function readModelCooldowns(stats: ProfileUsageStats): ModelCooldown[] {
  const { cooldownModel: model, cooldownUntil: at, cooldownReason: reason, rateLimitReset } = stats;
  if (!model || !at) {
    return [];
  }
  const others = stats.otherModelCooldowns ?? [];
  if (reason !== "rate_limit" && reason !== "timeout" && reason !== "model_not_found") {
    return [];
  }
  return [{ model, at, reason, reset: rateLimitReset }, ...others];
}

export function modelCooldownFields([first, ...rest]: ModelCooldown[]): Partial<ProfileUsageStats> {
  if (!first) {
    return clearedCooldown;
  }
  return {
    cooldownReason: first.reason,
    cooldownUntil: first.at,
    cooldownModel: first.model,
    rateLimitReset: first.reset,
    otherModelCooldowns: rest.length ? rest : undefined,
  };
}

function selectModelCooldown(stats: ProfileUsageStats, model?: string | null) {
  const match = stats.otherModelCooldowns?.find((limit) => limit.model === model);
  return match ? { ...stats, ...modelCooldownFields([match]) } : stats;
}

export function sharedResetUntil(reset: ProviderRateLimitReset | undefined) {
  return reset?.model ? reset.sharedUntil : reset?.at;
}

export function releaseModelCooldown(stats: ProfileUsageStats | undefined, model?: string) {
  if (!stats || !model) {
    return clearedCooldown;
  }
  return modelCooldownFields(readModelCooldowns(stats).filter((limit) => limit.model !== model));
}

export function resetAuthProfileFailureState(
  existing: ProfileUsageStats,
  overrides?: Partial<ProfileUsageStats>,
  successfulModel?: string,
): ProfileUsageStats {
  return {
    ...existing,
    errorCount: 0,
    signInRejected: undefined,
    ...clearedWindows,
    ...(isBlockScopedToDifferentModel(existing, successfulModel)
      ? {
          blockedUntil: existing.blockedUntil,
          blockedReason: existing.blockedReason,
          blockedModel: existing.blockedModel,
          blockedScope: existing.blockedScope,
          blockedSource: existing.blockedSource,
        }
      : {}),
    failureCounts: undefined,
    lastRateLimitAt: undefined,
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
    ...(successfulModel && existing.otherModelCooldowns
      ? {
          ...releaseModelCooldown(existing, successfulModel),
          lastRateLimitAt: existing.lastRateLimitAt,
        }
      : {}),
    ...overrides,
  };
}

function isProviderManagedCooldownReason(reason: AuthProfileFailureReason | undefined): boolean {
  return reason === "rate_limit" || reason === "overloaded";
}

export function isAuthCooldownBypassedForProvider(
  provider: string | undefined,
  reason: AuthProfileFailureReason | undefined,
): boolean {
  return (
    isProviderManagedCooldownReason(reason) && resolveProviderManagesOwnAvailability(provider ?? "")
  );
}

export function withoutProviderManagedCooldowns(
  stats: ProfileUsageStats,
  expiredAt?: number,
): ProfileUsageStats {
  const local = readModelCooldowns(stats).filter(
    (entry) => !isProviderManagedCooldownReason(entry.reason),
  );
  if (local.length) {
    return { ...stats, ...modelCooldownFields(local) };
  }
  if (!isProviderManagedCooldownReason(stats.cooldownReason)) {
    return stats;
  }
  return { ...stats, ...clearedCooldown, cooldownUntil: expiredAt };
}

export function readAuthProfileUsageStats(
  store: AuthProfileStore,
  profileId: string,
): ProfileUsageStats | undefined {
  const stats = store.usageStats?.[profileId];
  if (
    !stats ||
    (!stats.otherModelCooldowns && !isProviderManagedCooldownReason(stats.cooldownReason)) ||
    !resolveProviderManagesOwnAvailability(store.profiles[profileId]?.provider ?? "")
  ) {
    return stats;
  }
  return withoutProviderManagedCooldowns(stats);
}

export function resolveInlineProviderApiKeyUsageId(provider: string): string {
  return `inline-api-key:${normalizeProviderId(provider)}`;
}

export function readInlineProviderApiKeyUsage(store: AuthProfileStore, provider: string) {
  const stats = store.usageStats?.[resolveInlineProviderApiKeyUsageId(provider)];
  return { stats, unusableUntil: stats ? resolveProfileUnusableUntil(stats) : null };
}

export function isModelScopedCooldownReason(reason: AuthProfileFailureReason | undefined): boolean {
  return reason === "rate_limit" || reason === "timeout" || reason === "model_not_found";
}

export function resolveProfileUnusableUntil(
  stats: Pick<
    ProfileUsageStats,
    | "blockedUntil"
    | "blockedModel"
    | "blockedScope"
    | "cooldownUntil"
    | "cooldownReason"
    | "cooldownModel"
    | "otherModelCooldowns"
    | "disabledUntil"
  >,
  forModel?: string | null,
): number | null {
  const blockedUntil = isBlockScopedToDifferentModel(stats, forModel)
    ? undefined
    : stats.blockedUntil;
  const cooldownUntil = isCooldownScopedToDifferentModel(stats, forModel)
    ? stats.otherModelCooldowns?.find((limit) => limit.model === forModel)?.at
    : stats.cooldownUntil;
  const values = [blockedUntil, cooldownUntil, stats.disabledUntil]
    .map((value) => asDateTimestampMs(value))
    .filter((value): value is number => value !== undefined && value > 0);
  return values.length > 0 ? Math.max(...values) : null;
}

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

export function projectVerifiedModelCooldownRecovery(
  original: ProfileUsageStats | undefined,
  modelId: string,
  now = Date.now(),
): ProfileUsageStats | undefined {
  const stats = original && selectModelCooldown(original, modelId);
  if (
    stats?.cooldownReason !== "rate_limit" ||
    stats.cooldownModel !== modelId ||
    stats.cooldownClassification ||
    (stats.rateLimitReset?.model && stats.rateLimitReset.model !== modelId) ||
    (original &&
      readModelCooldowns(original).some((entry) =>
        isActiveUnusableWindow(sharedResetUntil(entry.reset), now),
      )) ||
    !isActiveUnusableWindow(stats.cooldownUntil, now) ||
    isBlockedWindowActiveForModel(stats, now, modelId) ||
    isActiveUnusableWindow(stats.disabledUntil, now)
  ) {
    return undefined;
  }
  return original?.otherModelCooldowns
    ? { ...original, ...releaseModelCooldown(original, modelId) }
    : { ...stats, ...clearedCooldown };
}

function isBlockScopedToDifferentModel(
  stats: Pick<ProfileUsageStats, "blockedModel" | "blockedScope">,
  forModel?: string | null,
): boolean {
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
  return unusableUntil ? ts < unusableUntil : false;
}

export function getSoonestCooldownExpiry(
  store: AuthProfileStore,
  profileIds: string[],
  options?: { now?: number; forModel?: string },
): number | null {
  const ts = options?.now ?? Date.now();
  let soonest: number | null = null;
  let latestMatchingModelCooldown: number | null = null;
  for (const id of profileIds) {
    const usage = readAuthProfileUsageStats(store, id);
    const stats = usage && selectModelCooldown(usage, options?.forModel);
    if (!stats) {
      continue;
    }
    if (shouldBypassModelScopedCooldown(stats, ts, options?.forModel)) {
      continue;
    }
    const until = resolveProfileUnusableUntil(stats, options?.forModel);
    if (until === null) {
      continue;
    }
    const matchingModelScopedCooldown =
      options?.forModel &&
      stats.cooldownReason === "rate_limit" &&
      stats.cooldownModel === options.forModel &&
      !isBlockedWindowActiveForModel(stats, ts, options.forModel) &&
      !isActiveUnusableWindow(stats.disabledUntil, ts);
    if (matchingModelScopedCooldown) {
      latestMatchingModelCooldown =
        latestMatchingModelCooldown === null ? until : Math.max(latestMatchingModelCooldown, until);
      continue;
    }
    if (soonest === null || until < soonest) {
      soonest = until;
    }
  }
  if (soonest === null) {
    return latestMatchingModelCooldown;
  }
  if (latestMatchingModelCooldown === null) {
    return soonest;
  }
  return Math.min(soonest, latestMatchingModelCooldown);
}

function getStoredRateLimitResetAt(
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
    const usage = readAuthProfileUsageStats(store, id);
    const stats = usage && selectModelCooldown(usage, model);
    if (!stats || resolveProfileUnusableUntil(stats, model) !== resetAt) {
      continue;
    }
    if (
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

export function getStoredRateLimitReset(
  store: AuthProfileStore,
  profileIds: string[],
  model: string,
  resolveAccountProfileIds?: () => readonly string[],
): { rateLimitResetAt?: number; rateLimitAccounts?: RateLimitAccountResets } {
  const rateLimitResetAt = getStoredRateLimitResetAt(store, profileIds, model);
  return rateLimitResetAt === undefined
    ? {}
    : {
        rateLimitResetAt,
        rateLimitAccounts: resolveRateLimitAccountResets(
          store,
          profileIds,
          model,
          resolveAccountProfileIds,
        ),
      };
}

type RateLimitAccountReset = { account: number; at: number };

export type RateLimitAccountResets = {
  earliest: RateLimitAccountReset;
  latest: RateLimitAccountReset;
};

function resolveRateLimitAccountResets(
  store: AuthProfileStore,
  profileIds: readonly string[],
  model: string,
  resolveAccountProfileIds?: () => readonly string[],
): RateLimitAccountResets | undefined {
  const now = Date.now();
  const ids = [...new Set(profileIds)];
  if (ids.length < 2 || ids.some((id) => !id)) {
    return undefined;
  }
  let earliest: RateLimitAccountReset | undefined;
  let latest: RateLimitAccountReset | undefined;
  const accountIds = (resolveAccountProfileIds?.() ?? ids).toSorted((a, b) => a.localeCompare(b));
  for (const id of ids.toSorted((a, b) => a.localeCompare(b))) {
    const account = accountIds.indexOf(id) + 1;
    const usage = readAuthProfileUsageStats(store, id);
    const stats = usage && selectModelCooldown(usage, model);
    const at = stats?.cooldownUntil;
    if (
      !account ||
      !stats ||
      !at ||
      at <= now ||
      stats.cooldownReason !== "rate_limit" ||
      stats.rateLimitReset?.at !== at ||
      (stats.rateLimitReset.model !== undefined && stats.rateLimitReset.model !== model) ||
      isCooldownScopedToDifferentModel(stats, model) ||
      isBlockedWindowActiveForModel(stats, now, model) ||
      isActiveUnusableWindow(stats.disabledUntil, now)
    ) {
      return undefined;
    }
    const reset = { account, at };
    earliest = !earliest || at < earliest.at ? reset : earliest;
    latest = !latest || at > latest.at ? reset : latest;
  }
  return earliest && latest && latest.at - earliest.at >= 60_000 ? { earliest, latest } : undefined;
}

export function hasPermanentSignInFailure(stats?: ProfileUsageStats): boolean {
  return (
    stats?.signInRejected === true ||
    stats?.disabledReason === "auth_permanent" ||
    stats?.cooldownReason === "auth_permanent"
  );
}

export function hasRejectedSetupSignIn(store: AuthProfileStore, profileId: string): boolean {
  const profile = store.profiles[profileId];
  return (
    profile?.type === "api_key" &&
    Boolean(profile.setup) &&
    store.usageStats?.[profileId]?.signInRejected === true
  );
}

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
    if (stats.otherModelCooldowns?.some((limit) => expired(limit.at))) {
      stats.otherModelCooldowns = stats.otherModelCooldowns.filter((limit) => !expired(limit.at));
      if (!stats.otherModelCooldowns.length) {
        stats.otherModelCooldowns = undefined;
      }
      profileMutated = true;
    }
    for (const fields of expiryWindows) {
      if (expired(stats[fields[0]])) {
        if (hasPermanentSignInFailure(stats)) {
          stats.signInRejected = true;
        }
        for (const field of fields) {
          stats[field] = undefined;
        }
        profileMutated = true;
      }
    }

    if (profileMutated && !resolveProfileUnusableUntil(stats)) {
      stats.errorCount = 0;
      stats.failureCounts = undefined;
    }

    if (profileMutated) {
      usageStats[profileId] = stats;
      mutated = true;
    }
  }

  return mutated;
}

/** Clear the named profiles' transient cooldowns (rate_limit, overloaded), keeping billing and auth blocks and known shared limits. */
export function clearTransientCooldowns(
  store: AuthProfileStore,
  profileIds: ReadonlySet<string>,
): boolean {
  const usageStats = store.usageStats;
  if (!usageStats) {
    return false;
  }

  const now = Date.now();
  let mutated = false;
  for (const [profileId, stats] of Object.entries(usageStats)) {
    if (!stats || !profileIds.has(profileId)) {
      continue;
    }
    const others = stats.otherModelCooldowns ?? [];
    const reasons = [stats.cooldownReason, ...others.map((limit) => limit.reason)];
    const resets = [stats.rateLimitReset, ...others.map((limit) => limit.reset)];
    if (
      !reasons.some(isProviderManagedCooldownReason) ||
      resets.some((reset) => isActiveUnusableWindow(sharedResetUntil(reset), now))
    ) {
      continue;
    }
    const next = withoutProviderManagedCooldowns(stats);
    if (!resolveProfileUnusableUntil(next)) {
      next.errorCount = 0;
      next.failureCounts = undefined;
    }
    usageStats[profileId] = next;
    mutated = true;
  }

  return mutated;
}

export function resolveProfilesUnavailableReason(params: {
  store: AuthProfileStore;
  profileIds: string[];
  now?: number;
  forModel?: string;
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
    const usage = readAuthProfileUsageStats(params.store, profileId);
    const stats = usage && selectModelCooldown(usage, params.forModel);
    if (!stats) {
      continue;
    }

    const disabledActive = isActiveUnusableWindow(stats.disabledUntil, now);
    if (
      disabledActive &&
      stats.disabledReason &&
      AUTH_PROFILE_FAILURE_REASONS.has(stats.disabledReason)
    ) {
      addScore(stats.disabledReason, 1_000);
      continue;
    }

    if (isBlockedWindowActiveForModel(stats, now, params.forModel)) {
      addScore("rate_limit", 1_000);
      continue;
    }

    const cooldownActive = isActiveUnusableWindow(stats.cooldownUntil, now);
    if (!cooldownActive || isCooldownScopedToDifferentModel(stats, params.forModel)) {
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

export function resolveProfileUnusableUntilForDisplay(
  store: AuthProfileStore,
  profileId: string,
): number | null {
  const stats = readAuthProfileUsageStats(store, profileId);
  if (!stats) {
    return null;
  }
  return resolveProfileUnusableUntil(stats);
}
