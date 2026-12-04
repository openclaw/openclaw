/**
 * Auth profile usage accounting and cooldown mutation.
 * Records failures under the store lock, applies WHAM usage probes for Codex
 * subscription OAuth profiles, and exposes display helpers for unavailable profiles.
 */
import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { omitNullRequestHeaders } from "../../../packages/llm-core/src/utils/request-headers.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { cancelUnreadResponseBody } from "../../infra/http-body.js";
import { sqlitePrimaryResultCode } from "../../infra/sqlite-error-diagnostics.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  decodeOpenAICodexJwtPayload,
  resolveOpenAICodexAuthIdentity,
} from "../../plugin-sdk/provider-openai-chatgpt-auth.js";
import { resolveProviderManagesOwnAvailability } from "../../plugins/provider-availability-policy.js";
import { isUserModelAuthProfileId } from "../../state/user-model-account-id.js";
import { fingerprintResolvedProviderAuth } from "../execution-auth-binding.js";
import { hasSharedRateLimitEvidence } from "../failover/retry-evidence.js";
import type { FailoverSignal } from "../failover/signal.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import { readProviderJsonResponse } from "../provider-http-errors.js";
import { resolveProviderRequestHeaders } from "../provider-request-config.js";
import { persistInlineAuthFailure } from "./inline-usage.js";
import { isSettledOAuthRefreshFailure } from "./oauth-refresh-failure.js";
import { resolveAuthProfileOrder } from "./order.js";
import { resolveSharedAuthStorePath } from "./path-resolve.js";
import { serializeAuthProfileCredential } from "./persisted-credential.js";
import { preparePersonalAuthProfileUsage } from "./personal-usage.js";
import { resolveAuthProfileDatabasePath } from "./sqlite.js";
import { logDroppedAuthProfileBookkeeping } from "./state-observation.js";
import {
  loadAuthProfileStoreWithoutExternalProfilesAsync,
  resolvePersistedAuthProfileOwnerAgentDirAsync,
  updateAuthProfileStoreWithLock,
} from "./store-runtime.js";
import { applyScopedAuthReadThrough } from "./store.js";
import type {
  AuthProfileBlockedSource,
  AuthProfileCredential,
  AuthProfileFailureReason,
  AuthProfileStore,
  OAuthCredential,
  ProfileUsageStats,
} from "./types.js";
import { runAuthProfileUsage } from "./usage-lifecycle.js";
import {
  isSameWhamCredential,
  reconcileSubscriptionBlock,
  resolveActiveWindowUntil,
  type WhamCooldownProbeResult,
} from "./usage-reduction.js";
import {
  isActiveUnusableWindow,
  isAuthCooldownBypassedForProvider,
  isBlockedWindowActiveForModel,
  isCooldownScopedToDifferentModel,
  projectVerifiedModelCooldownRecovery,
  resolveInlineProviderApiKeyUsageId,
} from "./usage-state.js";
import {
  classifyWhamUsage,
  WHAM_PROBE_FAILURE_COOLDOWN_MS,
  whamUsageSchema,
} from "./usage-wham.js";
import { withAuthProfileUsage } from "./usage-write.js";

const authProfileUsageLog = createSubsystemLogger("agent/embedded");
export {
  clearExpiredCooldowns,
  getSoonestCooldownExpiry,
  isProfileInCooldown,
  resolveInlineProviderApiKeyUsageId,
  resolveProfilesUnavailableReason,
  resolveProfileUnusableUntilForDisplay,
} from "./usage-state.js";

const testing = {
  resetWhamReprobeStateForTest() {
    whamReprobesInFlight.clear();
  },
};
if (process.env.VITEST || process.env.NODE_ENV === "test") {
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("openclaw.authProfileUsageTestApi")] =
    testing;
}

async function updateOwnedAuthProfileUsage(
  store: AuthProfileStore,
  profileId: string,
  update: Parameters<typeof updateAuthProfileStoreWithLock>[0],
) {
  // Inherited credentials exist only in the owner's SQLite store. A child lock
  // cannot persist their health state, so resolve the owner before the write.
  let changed = false;
  const updated = await updateAuthProfileStoreWithLock({
    ...update,
    profileId,
    agentDir: await resolvePersistedAuthProfileOwnerAgentDirAsync({
      agentDir: update.agentDir,
      profileId,
    }),
    updater: (freshStore) => {
      changed = update.updater(freshStore);
      return changed;
    },
  });
  const usage = changed ? updated?.usageStats?.[profileId] : undefined;
  if (usage) {
    store.usageStats = { ...store.usageStats, [profileId]: usage };
  }
  return updated;
}

/** Prepare a single pinned request without changing the owner's health until verified success. */
export function prepareAuthProfileModelProbe(params: {
  store: AuthProfileStore;
  profileId: string;
  modelId: string;
  agentDir?: string;
}) {
  const { store, profileId, modelId, agentDir } = params;
  const stats = store.usageStats?.[profileId];
  const recovered = projectVerifiedModelCooldownRecovery(stats, modelId);
  const profile = store.profiles[profileId];
  const fingerprint = (apiKey?: string) =>
    fingerprintResolvedProviderAuth({ mode: "token", source: profileId, apiKey });
  const saved = fingerprint(
    profile?.type === "oauth"
      ? profile.access
      : profile?.type === "token"
        ? profile.token
        : undefined,
  );
  const binding = {
    matchesBearer: (sent: string) => saved !== undefined && fingerprint(sent) === saved,
    async recordSharedLimit({ message, retryAfterMs }: FailoverSignal) {
      if (retryAfterMs && hasSharedRateLimitEvidence(message)) {
        await markAuthProfileFailure({ ...params, reason: "rate_limit", message, retryAfterMs });
      }
    },
  };
  if (!recovered || !profile) {
    return { ...binding, authStore: store };
  }
  const credential = serializeAuthProfileCredential(profile);
  return {
    ...binding,
    authStore: { ...store, usageStats: { ...store.usageStats, [profileId]: recovered } },
    async settle() {
      const updated = await updateOwnedAuthProfileUsage(store, profileId, {
        agentDir,
        updater(current) {
          if (
            !isDeepStrictEqual(current.profiles[profileId], credential) ||
            !isDeepStrictEqual(current.usageStats?.[profileId], stats)
          ) {
            throw new Error("The checked account or its cooldown changed during the check.");
          }
          current.usageStats = { ...current.usageStats, [profileId]: recovered };
          return true;
        },
      });
      if (!updated) {
        throw new Error("Could not save the checked account's recovery.");
      }
    },
  };
}

const WHAM_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const WHAM_TIMEOUT_MS = 3_000;
const WHAM_HTTP_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
const WHAM_TOKEN_EXPIRED_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const WHAM_DEAD_ACCOUNT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const WHAM_HALF_OPEN_REPROBE_INTERVAL_MS = 5 * 60 * 1000;
type WhamReprobeResult = { requiresAuthPreparation: true } | undefined;

const whamReprobesInFlight = new Map<string, Promise<WhamReprobeResult>>();

function isWhamOAuthProfile(
  profile: AuthProfileCredential | undefined,
): profile is OAuthCredential {
  return (
    profile?.type === "oauth" &&
    Boolean(profile.access) &&
    normalizeProviderId(profile.provider) === "openai" &&
    resolveProviderModelAuthPolicy({
      provider: profile.provider,
      mode: profile.type,
      authFlow: profile.authFlow,
    }).authRequirement === "subscription"
  );
}

function shouldProbeWhamForFailure(
  profile: AuthProfileCredential | undefined,
  reason: AuthProfileFailureReason,
): profile is OAuthCredential {
  return (
    isWhamOAuthProfile(profile) &&
    // Expired access tokens are routine and refreshable; probing with one
    // guarantees a 401 that looks like a 12h token-family outage.
    isFutureDateTimestampMs(profile.expires) &&
    (reason === "rate_limit" ||
      reason === "empty_response" ||
      reason === "no_error_details" ||
      reason === "unclassified" ||
      reason === "unknown")
  );
}

async function probeWhamForCooldown(
  profile: OAuthCredential,
  profileId: string,
): Promise<WhamCooldownProbeResult> {
  try {
    const version = process.env.OPENCLAW_VERSION?.trim();
    const defaultHeaders: Record<string, string> = {
      Authorization: `Bearer ${profile.access}`,
      Accept: "application/json",
      originator: "openclaw",
      ...(version ? { version } : {}),
      "User-Agent": `openclaw/${version || "dev"}`,
    };
    if (profile.accountId) {
      defaultHeaders["ChatGPT-Account-Id"] = profile.accountId;
    }
    const headers =
      resolveProviderRequestHeaders({
        provider: "openai",
        baseUrl: WHAM_USAGE_URL,
        capability: "other",
        transport: "http",
        defaultHeaders,
      }) ?? defaultHeaders;

    const res = await fetch(WHAM_USAGE_URL, {
      method: "GET",
      headers: omitNullRequestHeaders(headers),
      signal: AbortSignal.timeout(WHAM_TIMEOUT_MS),
    });

    if (!res.ok) {
      await cancelUnreadResponseBody(res);
      if (res.status === 401 || res.status === 403) {
        const tokenExpired = res.status === 401;
        const result: WhamCooldownProbeResult = {
          cooldownMs: tokenExpired ? WHAM_TOKEN_EXPIRED_COOLDOWN_MS : WHAM_DEAD_ACCOUNT_COOLDOWN_MS,
          cooldownClassification: tokenExpired ? "wham_token_expired" : "wham_account_dead",
        };
        authProfileUsageLog.warn("WHAM check classified auth profile unavailable", {
          event: "auth_profile_wham_auth_classification",
          profileId,
          status: res.status,
          cooldownClassification: result.cooldownClassification,
          cooldownMs: result.cooldownMs,
          tags: ["auth_profiles", "provider_probe"],
        });
        return result;
      }
      return { cooldownMs: WHAM_HTTP_ERROR_COOLDOWN_MS };
    }

    const parsed = whamUsageSchema.safeParse(
      await readProviderJsonResponse<unknown>(res, "WHAM usage check"),
    );
    if (!parsed.success) {
      return { cooldownMs: WHAM_PROBE_FAILURE_COOLDOWN_MS };
    }
    const usage = parsed.data;
    if (usage.account_id != null || usage.user_id != null) {
      // Codex's external-token login uses the bearer as its ID token when none is saved.
      const identity = asNonArrayRecord(
        decodeOpenAICodexJwtPayload(profile.idToken ?? profile.access)?.[
          "https://api.openai.com/auth"
        ],
      );
      const accountId = profile.accountId ?? resolveOpenAICodexAuthIdentity(profile).accountId;
      if (
        (usage.account_id != null && usage.account_id !== accountId) ||
        (usage.user_id != null && usage.user_id !== (identity.chatgpt_user_id ?? identity.user_id))
      ) {
        return { cooldownMs: WHAM_PROBE_FAILURE_COOLDOWN_MS };
      }
    }
    const result = classifyWhamUsage(usage, Date.now());
    // An unscoped usage snapshot can describe exhaustion, but cannot release a saved block.
    return result.available && (!usage.account_id || !usage.user_id)
      ? { cooldownMs: WHAM_PROBE_FAILURE_COOLDOWN_MS }
      : result;
  } catch {
    return { cooldownMs: WHAM_PROBE_FAILURE_COOLDOWN_MS };
  }
}

function shouldHalfOpenProbeWhamBlock(params: {
  store: AuthProfileStore;
  profileId: string;
  forModel?: string;
  now: number;
}): boolean {
  const profile = params.store.profiles[params.profileId];
  const stats = params.store.usageStats?.[params.profileId];
  if (
    !stats ||
    stats.blockedReason !== "subscription_limit" ||
    !isBlockedWindowActiveForModel(stats, params.now, params.forModel) ||
    (isActiveUnusableWindow(stats.cooldownUntil, params.now) &&
      !isCooldownScopedToDifferentModel(stats, params.forModel) &&
      !(
        stats.cooldownReason === "rate_limit" &&
        isBlockedWindowActiveForModel(stats, params.now, stats.cooldownModel ?? null)
      )) ||
    isActiveUnusableWindow(stats.disabledUntil, params.now) ||
    !isWhamOAuthProfile(profile)
  ) {
    return false;
  }
  const sinceLastProbeMs = params.now - (stats.lastProbeAt ?? 0);
  return sinceLastProbeMs >= WHAM_HALF_OPEN_REPROBE_INTERVAL_MS;
}

async function runWhamHalfOpenReprobe(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  cfg?: OpenClawConfig;
  forModel?: string;
  expectedProfile: OAuthCredential;
  startedAt: number;
}): Promise<WhamReprobeResult> {
  let expectedProfile = params.expectedProfile;
  if (!isFutureDateTimestampMs(expectedProfile.expires)) {
    // A due quota check may outlive its bearer; the credential owner renews it.
    const { resolveApiKeyForProfile } = await import("./oauth.js");
    const resolved = await resolveApiKeyForProfile({
      store: params.store,
      profileId: params.profileId,
      agentDir: params.agentDir,
      cfg: params.cfg,
      allowProfileFallback: false,
    });
    if (!shouldProbeWhamForFailure(resolved?.credential, "rate_limit")) {
      return { requiresAuthPreparation: true };
    }
    expectedProfile = resolved.credential;
  }
  let didClaim = false;
  const claimed = await updateOwnedAuthProfileUsage(params.store, params.profileId, {
    agentDir: params.agentDir,
    updater: (freshStore) => {
      const currentProfile = freshStore.profiles[params.profileId];
      const currentStats = freshStore.usageStats?.[params.profileId];
      if (
        !currentStats ||
        !isSameWhamCredential(expectedProfile, currentProfile) ||
        !shouldProbeWhamForFailure(currentProfile, "rate_limit") ||
        !shouldHalfOpenProbeWhamBlock({
          store: freshStore,
          profileId: params.profileId,
          forModel: params.forModel,
          now: params.startedAt,
        })
      ) {
        return false;
      }
      currentStats.lastProbeAt = params.startedAt;
      didClaim = true;
      return true;
    },
  });
  if (claimed === null) {
    logDroppedAuthProfileBookkeeping("wham_half_open_claim", params.profileId);
  }
  const claimedStats = claimed?.usageStats?.[params.profileId];
  if (!didClaim || !claimedStats) {
    return undefined;
  }
  const result = await probeWhamForCooldown(expectedProfile, params.profileId);
  if (!result.available && !result.blockedUntil) {
    return undefined;
  }
  const updated = await updateOwnedAuthProfileUsage(params.store, params.profileId, {
    agentDir: params.agentDir,
    updater: (freshStore) => {
      const currentProfile = freshStore.profiles[params.profileId];
      const currentStats = freshStore.usageStats?.[params.profileId];
      if (
        !currentStats ||
        currentStats.blockedReason !== "subscription_limit" ||
        !isSameWhamCredential(expectedProfile, currentProfile)
      ) {
        return false;
      }
      Object.assign(
        currentStats,
        reconcileSubscriptionBlock(currentStats, result, params.startedAt),
      );
      return true;
    },
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("wham_half_open_reprobe", params.profileId);
  }
  return undefined;
}

/** Reconciles subscription blocks before the caller decides whether to admit a turn. */
export async function maybeReprobeWhamBlockedProfiles(params: {
  store: AuthProfileStore;
  profileIds: string[];
  agentDir?: string;
  cfg?: OpenClawConfig;
  forModel?: string;
  now?: number;
}): Promise<WhamReprobeResult> {
  const now = params.now ?? Date.now();
  const results = await Promise.allSettled(
    params.profileIds.map(async (profileId) => {
      const shouldProbe = shouldHalfOpenProbeWhamBlock({ ...params, profileId, now });
      if (!shouldProbe && whamReprobesInFlight.size === 0) {
        return undefined;
      }
      const profile = params.store.profiles[profileId];
      if (!isWhamOAuthProfile(profile)) {
        return undefined;
      }
      const ownerAgentDir = await resolvePersistedAuthProfileOwnerAgentDirAsync({
        agentDir: params.agentDir,
        profileId,
      });
      const ownerPath = ownerAgentDir
        ? resolveAuthProfileDatabasePath(ownerAgentDir)
        : resolveSharedAuthStorePath();
      const probeKey = `${ownerPath}\u0000${profileId}`;
      let task = whamReprobesInFlight.get(probeKey);
      if (!task) {
        if (!shouldProbe) {
          return undefined;
        }
        task = runWhamHalfOpenReprobe({
          ...params,
          profileId,
          expectedProfile: profile,
          startedAt: now,
        })
          .catch((error: unknown) => {
            const code = sqlitePrimaryResultCode(error);
            if (code !== 8 && code !== 10 && code !== 13) {
              throw error;
            }
            return undefined;
          })
          .finally(() => {
            whamReprobesInFlight.delete(probeKey);
          });
        whamReprobesInFlight.set(probeKey, task);
      }
      let outcome: WhamReprobeResult;
      try {
        outcome = await task;
      } catch (error) {
        if (!isSettledOAuthRefreshFailure(error)) {
          throw error;
        }
        authProfileUsageLog.debug("Quota credential refresh failed before auth preparation", {
          error: formatErrorMessage(error),
        });
        outcome = { requiresAuthPreparation: true };
      }
      // Refresh can rotate a token, and a child can gain its own credential while waiting.
      const settled = await loadAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir, {
        profileId,
      });
      const credential = settled.profiles[profileId];
      if (credential) {
        params.store.profiles[profileId] = credential;
      } else {
        delete params.store.profiles[profileId];
      }
      const usage = settled.usageStats?.[profileId];
      if (usage) {
        params.store.usageStats = { ...params.store.usageStats, [profileId]: usage };
      } else {
        delete params.store.usageStats?.[profileId];
      }
      return outcome;
    }),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  // Join peer work before reporting failure. Storage, admission and incomplete
  // refresh cleanup cannot authorize another account or model attempt.
  if (failures.length > 0) {
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, "Quota reconciliation failed", { cause: failures[0] });
  }
  // Both failed refreshes and unavailable credentials belong to normal auth
  // selection. Neither a stale profile list nor quota state can replace it.
  return results.some((result) => result.status === "fulfilled" && result.value)
    ? { requiresAuthPreparation: true }
    : undefined;
}

/** Refreshes the selected provider's quota facts before direct runtime admission. */
export async function reconcileAuthProfileQuotaBlocks(params: {
  authProfileStore?: AuthProfileStore;
  provider: string;
  config?: OpenClawConfig;
  agentDir?: string;
  modelId: string;
  sessionAuthProfileId?: string;
  sessionAuthProfileSource?: "auto" | "user" | "user-link";
}): Promise<void> {
  const store = params.authProfileStore;
  if (!store || normalizeProviderId(params.provider) !== "openai") {
    return;
  }
  const lockedProfileId =
    params.sessionAuthProfileSource === "user" || params.sessionAuthProfileSource === "user-link"
      ? params.sessionAuthProfileId
      : undefined;
  await maybeReprobeWhamBlockedProfiles({
    store,
    agentDir: params.agentDir,
    cfg: params.config,
    forModel: params.modelId,
    profileIds: lockedProfileId
      ? [lockedProfileId]
      : resolveAuthProfileOrder({
          store,
          cfg: params.config,
          provider: params.provider,
          preferredProfile: params.sessionAuthProfileId,
          forModel: params.modelId,
          includePendingOAuthRefresh: true,
        }),
  });
}

/**
 * Mark a profile as failed for a specific reason. Billing and permanent-auth
 * failures are treated as "disabled" (longer backoff) vs the regular cooldown
 * window.
 */
export async function markAuthProfileFailure(params: {
  store: AuthProfileStore;
  profileId: string;
  reason: AuthProfileFailureReason;
  cfg?: OpenClawConfig;
  agentDir?: string;
  runId?: string;
  modelId?: string;
  message?: string;
  retryAfterMs?: number;
}): Promise<void> {
  const { store, profileId, reason, agentDir, modelId } = params;
  const profile = store.profiles[profileId];
  if (
    !profile ||
    profile.setup?.replacement ||
    isAuthCooldownBypassedForProvider(profile.provider, reason)
  ) {
    return;
  }

  const shouldProbeWham = shouldProbeWhamForFailure(profile, reason);
  // A detail-less provider failure carries no credential-health evidence.
  // Only Codex subscription OAuth can disambiguate it with the canonical WHAM probe.
  if (reason === "no_error_details" && !shouldProbeWham) {
    return;
  }
  const providerManagesAvailability = resolveProviderManagesOwnAvailability(profile.provider);

  const result = await runAuthProfileUsage(async () => {
    const personal = isUserModelAuthProfileId(profileId)
      ? preparePersonalAuthProfileUsage(store, profileId)
      : undefined;
    const record = async (
      persist: (
        reduction: import("./usage-reduction.js").PersonalAuthProfileUsageReduction,
      ) => Promise<ProfileUsageStats | null | undefined>,
    ) => {
      const observedAt = Date.now();
      const whamResult = shouldProbeWham ? await probeWhamForCooldown(profile, profileId) : null;
      return persist({
        kind: "failure",
        expectedProfile: profile,
        observedAt,
        reason,
        modelId,
        sharedRateLimit:
          reason === "rate_limit" && profile.provider === "anthropic"
            ? hasSharedRateLimitEvidence(params.message)
            : undefined,
        retryAfterMs: params.retryAfterMs,
        whamResult,
        probeEligible: shouldProbeWham,
        providerManagesAvailability,
      });
    };
    if (personal) {
      return record((reduction) => personal.record(reduction));
    }
    return withAuthProfileUsage(store, profileId, agentDir, (usage) =>
      record(async (reduction) => {
        const receipt = await usage.record(reduction);
        return receipt === null ? null : receipt.result;
      }),
    );
  });
  if (result === null) {
    logDroppedAuthProfileBookkeeping("failure", profileId);
  }
}

/** Record fresh, account-matched ordinary capacity without claiming a successful model request. */
export async function recordAuthProfileQuotaAvailable(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir: string;
  observedAt: number;
}): Promise<void> {
  const { store, profileId, agentDir, observedAt } = params;
  const expected = store.profiles[profileId];
  if (!expected || expected.setup?.replacement || isUserModelAuthProfileId(profileId)) {
    return;
  }
  const updated = await updateOwnedAuthProfileUsage(store, profileId, {
    agentDir,
    updater: (fresh) => {
      const stats = fresh.usageStats?.[profileId];
      if (
        stats?.blockedReason !== "subscription_limit" ||
        (stats.lastProbeAt ?? 0) > observedAt ||
        (stats.lastRateLimitAt ?? 0) > observedAt ||
        !isDeepStrictEqual(fresh.profiles[profileId], expected)
      ) {
        return false;
      }
      const next = reconcileSubscriptionBlock(
        stats,
        { available: true, ordinaryOnly: true },
        observedAt,
      );
      if (next === stats) {
        return false;
      }
      Object.assign(stats, next, { lastProbeAt: observedAt });
      return true;
    },
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("quota_available", profileId);
  }
}

/** Marks a profile blocked until a provider-reported reset timestamp. */
export async function markAuthProfileBlockedUntil(params: {
  store: AuthProfileStore;
  profileId: string;
  blockedUntil: number;
  source: AuthProfileBlockedSource;
  agentDir?: string;
  runId?: string;
  modelId?: string;
}): Promise<void> {
  const { store, profileId, blockedUntil, agentDir, modelId, source } = params;
  const profile = store.profiles[profileId];
  if (!profile || !isFutureDateTimestampMs(blockedUntil)) {
    return;
  }

  const updated = await updateOwnedAuthProfileUsage(store, profileId, {
    agentDir,
    updater: (freshStore) => {
      const profileLocal = freshStore.profiles[profileId];
      if (!profileLocal) {
        return false;
      }
      const now = asDateTimestampMs(Date.now());
      if (now === undefined) {
        return false;
      }
      const previousStats = freshStore.usageStats?.[profileId];
      const activeBlockedUntil = resolveActiveWindowUntil(previousStats?.blockedUntil, now);
      // Mixed or unknown model observations widen an existing block to the profile.
      const blockedModel =
        activeBlockedUntil === 0
          ? modelId
          : previousStats?.blockedScope === "model" &&
              previousStats.blockedModel === modelId &&
              modelId
            ? modelId
            : undefined;
      const nextStats: ProfileUsageStats = {
        ...previousStats,
        blockedUntil: Math.max(activeBlockedUntil, blockedUntil),
        blockedReason: "subscription_limit",
        blockedSource: source,
        blockedModel,
        blockedScope: blockedModel ? "model" : undefined,
        cooldownUntil: undefined,
        cooldownReason: undefined,
        cooldownClassification: undefined,
        cooldownModel: undefined,
        rateLimitReset: undefined,
        lastFailureAt: now,
        lastRateLimitAt: now,
      };
      freshStore.usageStats ??= {};
      freshStore.usageStats[profileId] = nextStats;
      return true;
    },
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("blocked_until", profileId);
  }
}

export async function markInlineProviderApiKeyFailure(params: {
  store: AuthProfileStore;
  provider: string;
  reason: AuthProfileFailureReason;
  cfg?: OpenClawConfig;
  agentDir: string;
  runId?: string;
  modelId?: string;
}): Promise<void> {
  const { store, provider, reason, agentDir, modelId } = params;
  if (reason !== "auth" && reason !== "auth_permanent" && reason !== "billing") {
    return;
  }

  const usageId = resolveInlineProviderApiKeyUsageId(provider);

  const receipt = await persistInlineAuthFailure(agentDir, { provider, reason, modelId });
  if (receipt) {
    store.usageStats = applyScopedAuthReadThrough(receipt.store).usageStats;
    return;
  }
  logDroppedAuthProfileBookkeeping("inline_api_key_failure", usageId);
}
