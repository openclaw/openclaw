import { asDateTimestampMs, asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isStringOption } from "../../utils/string-readers.js";
import { boundModelCooldowns } from "./model-cooldowns.js";
import type {
  AuthProfileBlockedReason,
  AuthProfileBlockedSource,
  AuthProfileCooldownClassification,
  ProfileUsageStats,
} from "./types.js";
import { AUTH_PROFILE_FAILURE_REASONS, isRetiredLocalCooldownReason } from "./usage-state.js";

const AUTH_COOLDOWN_CLASSIFICATIONS = new Set<AuthProfileCooldownClassification>([
  "wham_token_expired",
  "wham_account_dead",
]);
const AUTH_BLOCKED_REASONS = new Set<AuthProfileBlockedReason>(["subscription_limit"]);
const AUTH_BLOCKED_SOURCES = new Set<AuthProfileBlockedSource>(["codex_rate_limits", "wham"]);

function normalizeEnumValue<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
): T | undefined {
  return isStringOption(value, allowed) ? value : undefined;
}

function normalizeFailureCounts(raw: unknown): ProfileUsageStats["failureCounts"] {
  if (!isRecord(raw)) {
    return undefined;
  }
  const normalized: NonNullable<ProfileUsageStats["failureCounts"]> = {};
  for (const [rawReason, count] of Object.entries(raw)) {
    const reason = normalizeEnumValue(rawReason, AUTH_PROFILE_FAILURE_REASONS);
    if (reason === undefined || reason === "rate_limit" || isRetiredLocalCooldownReason(reason)) {
      continue;
    }
    if (typeof count !== "number" || !Number.isFinite(count) || count <= 0) {
      continue;
    }
    normalized[reason] = Math.trunc(count);
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

/** Normalizes one credential owner's persisted cooldown and usage record. */
export function coerceProfileUsageStats(raw: unknown): ProfileUsageStats | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const cooldownReason = normalizeEnumValue(raw.cooldownReason, AUTH_PROFILE_FAILURE_REASONS);
  const cooldownClassification = normalizeEnumValue(
    raw.cooldownClassification,
    AUTH_COOLDOWN_CLASSIFICATIONS,
  );
  const stats: ProfileUsageStats = {};
  function setStat<K extends keyof ProfileUsageStats>(key: K, value: ProfileUsageStats[K]): void {
    if (value !== undefined) {
      stats[key] = value;
    }
  }
  setStat("lastUsed", asFiniteNumber(raw.lastUsed));
  setStat("blockedUntil", asFiniteNumber(raw.blockedUntil));
  setStat("blockedReason", normalizeEnumValue(raw.blockedReason, AUTH_BLOCKED_REASONS));
  setStat("blockedSource", normalizeEnumValue(raw.blockedSource, AUTH_BLOCKED_SOURCES));
  setStat("blockedModel", normalizeOptionalString(raw.blockedModel));
  setStat("blockedScope", raw.blockedScope === "model" ? "model" : undefined);
  setStat("cooldownUntil", asFiniteNumber(raw.cooldownUntil));
  setStat("cooldownReason", cooldownReason);
  setStat(
    "cooldownClassification",
    (cooldownClassification === "wham_token_expired" && cooldownReason === "auth") ||
      (cooldownClassification === "wham_account_dead" && cooldownReason === "auth_permanent")
      ? cooldownClassification
      : undefined,
  );
  setStat("cooldownModel", normalizeOptionalString(raw.cooldownModel));
  if (stats.cooldownUntil && isRecord(raw.rateLimitReset)) {
    const at = asFiniteNumber(raw.rateLimitReset.at);
    const model = normalizeOptionalString(raw.rateLimitReset.model);
    if (at !== undefined && at > 0 && (raw.rateLimitReset.model === undefined || model)) {
      setStat("rateLimitReset", { at, model });
    }
  }
  setStat("disabledUntil", asFiniteNumber(raw.disabledUntil));
  setStat("disabledReason", normalizeEnumValue(raw.disabledReason, AUTH_PROFILE_FAILURE_REASONS));
  setStat("errorCount", asFiniteNumber(raw.errorCount));
  setStat("failureCounts", normalizeFailureCounts(raw.failureCounts));
  setStat("lastFailureAt", asFiniteNumber(raw.lastFailureAt));
  setStat("lastRateLimitAt", asFiniteNumber(raw.lastRateLimitAt));
  setStat("lastProbeAt", asFiniteNumber(raw.lastProbeAt));
  const windows = new Map<string, number>();
  function addWindow(model: string, value: unknown) {
    const key = model.trim();
    const until = asDateTimestampMs(value);
    if (key && until !== undefined && until > 0) {
      windows.set(key, Math.max(windows.get(key) ?? 0, until));
    }
  }
  if (isRecord(raw.modelCooldowns)) {
    for (const [model, until] of Object.entries(raw.modelCooldowns)) {
      addWindow(model, until);
    }
  }
  const rawCounts = isRecord(raw.failureCounts) ? raw.failureCounts : {};
  // The retired local 429 backoff was the only writer of this counter.
  const localRateLimitCount = Math.max(0, asFiniteNumber(rawCounts.rate_limit) ?? 0);
  if (localRateLimitCount > 0) {
    stats.lastRateLimitAt ??= stats.lastFailureAt ?? 0;
  }
  const retiredCount = ["timeout", "model_not_found", "overloaded"].reduce(
    (count, reason) => count + Math.max(0, Math.trunc(asFiniteNumber(rawCounts[reason]) ?? 0)),
    Math.trunc(localRateLimitCount),
  );
  if (retiredCount > 0 && stats.errorCount !== undefined) {
    const remaining = stats.errorCount - retiredCount;
    if (remaining > 0) {
      stats.errorCount = remaining;
    } else {
      delete stats.errorCount;
    }
  }
  const retiredLocalCooldown = isRetiredLocalCooldownReason(cooldownReason);
  const { cooldownModel: scopedModel, cooldownUntil: scalarUntil, rateLimitReset: reset } = stats;
  // The legacy writer could relabel an active account window with a later transient failure.
  const survivingCooldownReason =
    retiredLocalCooldown && scopedModel === undefined && stats.failureCounts
      ? [...AUTH_PROFILE_FAILURE_REASONS].find(
          (reason) =>
            reason !== "billing" &&
            reason !== "auth_permanent" &&
            reason !== "rate_limit" &&
            !isRetiredLocalCooldownReason(reason) &&
            (stats.failureCounts?.[reason] ?? 0) > 0,
        )
      : undefined;
  let releaseScalar = retiredLocalCooldown && !survivingCooldownReason;
  if (cooldownReason === "rate_limit") {
    // A shorter tagged reset does not explain a longer enforced, model-scoped hold.
    const liftAttributedReset =
      scopedModel !== undefined && reset?.model === scopedModel && (scalarUntil ?? 0) <= reset.at;
    releaseScalar = localRateLimitCount > 0 || liftAttributedReset;
    if (localRateLimitCount === 0 && liftAttributedReset) {
      addWindow(scopedModel, reset.at);
    }
  }
  if (releaseScalar || survivingCooldownReason) {
    if (survivingCooldownReason) {
      stats.cooldownReason = survivingCooldownReason;
    } else {
      delete stats.cooldownUntil;
      delete stats.cooldownReason;
    }
    delete stats.cooldownClassification;
    delete stats.cooldownModel;
    delete stats.rateLimitReset;
    // A later transient failure could relabel the scalar without clearing the provider reset.
    if (retiredLocalCooldown && reset) {
      const sameScopedModel =
        !survivingCooldownReason && scopedModel !== undefined && reset.model === scopedModel;
      if (sameScopedModel && (scalarUntil ?? 0) <= reset.at) {
        addWindow(scopedModel, reset.at);
      } else {
        stats.cooldownUntil = Math.max(scalarUntil ?? 0, reset.at);
        stats.cooldownReason ??= "rate_limit";
        if (sameScopedModel) {
          stats.cooldownModel = scopedModel;
        }
        stats.rateLimitReset = reset;
      }
    }
  }
  if (releaseScalar && !stats.cooldownUntil) {
    // A timed 429 could replace an expired account hold without resetting its counts.
    const { billing, auth_permanent: authPermanent } =
      asDateTimestampMs(stats.disabledUntil) !== undefined && (stats.disabledUntil ?? 0) > 0
        ? (stats.failureCounts ?? {})
        : {};
    const remaining = (billing ?? 0) + (authPermanent ?? 0);
    if (remaining > 0) {
      stats.failureCounts = {
        ...(billing ? { billing } : {}),
        ...(authPermanent ? { auth_permanent: authPermanent } : {}),
      };
      stats.errorCount = remaining;
    } else {
      delete stats.failureCounts;
      delete stats.errorCount;
    }
  }
  setStat("modelCooldowns", boundModelCooldowns([...windows]));
  return Object.keys(stats).length > 0 ? stats : undefined;
}
