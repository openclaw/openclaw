import { isDeepStrictEqual } from "node:util";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  asDateTimestampMs,
  isFutureDateTimestampMs,
} from "@openclaw/normalization-core/number-coercion";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { omitNullRequestHeaders } from "../../../packages/llm-core/src/utils/request-headers.js";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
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
import {
  isSettledOAuthRefreshFailure,
  OAuthManagerRefreshError,
  OAuthRefreshFailureError,
  OAuthRefreshOwnerError,
} from "./oauth-refresh-failure.js";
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
  reconcileWhamBlock,
  resolveActiveWindowUntil,
  type WhamCooldownProbeResult,
} from "./usage-reduction.js";
import {
  hasPermanentSignInFailure,
  isActiveUnusableWindow,
  isAuthCooldownBypassedForProvider,
  isBlockedWindowActiveForModel,
  isCooldownScopedToDifferentModel,
  projectVerifiedModelCooldownRecovery,
  releaseModelCooldown,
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

export async function recordSetupKeyCheck(params: {
  store: AuthProfileStore;
  profileId: string;
  agentDir?: string;
  config: OpenClawConfig;
  model: { provider: string; model: string };
  rejected: boolean;
}) {
  const { store, profileId, rejected } = params;
  const profile = store.profiles[profileId];
  if (profile?.type !== "api_key" || !profile.setup) {
    return false;
  }
  const { provider, model } = params.model;
  const config = resolveMergedModelProviderConfig(params.config, provider);
  const auth = config?.request?.auth;
  const selected = findConfiguredProviderModel(config, provider, model);
  const headers = [config?.headers, config?.request?.headers, selected?.headers];
  if (
    (auth && auth.mode !== "provider-default") ||
    headers.some((values) =>
      Object.keys(values ?? {}).some((name) =>
        /^(?:authorization|api-key|x-api-key|x-goog-api-key)$/i.test(name.trim()),
      ),
    )
  ) {
    return false;
  }
  const credential = serializeAuthProfileCredential(profile);
  const updated = await updateOwnedAuthProfileUsage(store, profileId, {
    agentDir: params.agentDir,
    updater(current) {
      if (!isDeepStrictEqual(current.profiles[profileId], credential)) {
        return false;
      }
      current.usageStats ??= {};
      current.usageStats[profileId] = {
        ...current.usageStats[profileId],
        signInRejected: rejected || undefined,
      };
      return true;
    },
  });
  return Boolean(updated) && Boolean(store.usageStats?.[profileId]?.signInRejected) === rejected;
}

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

type WhamReprobeFlight = {
  task: Promise<WhamReprobeResult>;
  controller: AbortController;
  waiters: number;
};

const whamReprobesInFlight = new Map<string, WhamReprobeFlight>();

function waitForWhamReprobe(flight: WhamReprobeFlight, signal?: AbortSignal) {
  flight.waiters++;
  return racePromiseWithAbortSignal(flight.task, signal, (stopped) => {
    if (--flight.waiters === 0) {
      flight.controller.abort(stopped.reason);
    }
    return stopped.reason;
  });
}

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
  refreshSignal: AbortSignal;
}): Promise<WhamReprobeResult> {
  const resolveProbeCredential = async (rejectedAccessToken?: string) => {
    const forceRefresh = rejectedAccessToken !== undefined;
    const { resolveApiKeyForProfileInternal } = await import("./oauth.js");
    const resolved = await resolveApiKeyForProfileInternal(
      {
        store: params.store,
        profileId: params.profileId,
        agentDir: params.agentDir,
        cfg: params.cfg,
        forceRefresh,
        allowProfileFallback: false,
        signal: forceRefresh ? params.refreshSignal : undefined,
      },
      rejectedAccessToken,
    );
    return shouldProbeWhamForFailure(resolved?.credential, "rate_limit")
      ? resolved.credential
      : undefined;
  };
  const alreadyRefreshed = !isFutureDateTimestampMs(params.expectedProfile.expires);
  const expectedProfile = alreadyRefreshed
    ? await resolveProbeCredential()
    : params.expectedProfile;
  if (!expectedProfile) {
    return { requiresAuthPreparation: true };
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
  const probedAccess = expectedProfile.access;
  let probedProfile = expectedProfile;
  let result = await probeWhamForCooldown(probedProfile, params.profileId);
  if (result.cooldownClassification === "wham_token_expired") {
    if (
      alreadyRefreshed ||
      params.refreshSignal.aborted ||
      !isSameWhamCredential(expectedProfile, params.store.profiles[params.profileId])
    ) {
      return undefined;
    }
    let refreshed: OAuthCredential | undefined;
    try {
      refreshed = await resolveProbeCredential(probedAccess);
    } catch (error) {
      if (
        error instanceof OAuthRefreshOwnerError ||
        (error instanceof OAuthRefreshFailureError &&
          error.cause instanceof OAuthManagerRefreshError &&
          (error.cause.observerTimedOut ||
            error.cause.code === "refresh_contention" ||
            error.cause.code === "OAUTH_PROVIDER_CONFIGURED_UNAVAILABLE") &&
          !(error.cause.cause instanceof AggregateError) &&
          !isSettledOAuthRefreshFailure(error))
      ) {
        return undefined;
      }
      throw error;
    }
    if (!refreshed) {
      return { requiresAuthPreparation: true };
    }
    if (refreshed.access === probedAccess) {
      return undefined;
    }
    probedProfile = refreshed;
    result = await probeWhamForCooldown(probedProfile, params.profileId);
  }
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
        !isSameWhamCredential(probedProfile, currentProfile)
      ) {
        return false;
      }
      Object.assign(currentStats, reconcileWhamBlock(currentStats, result, params.startedAt));
      return true;
    },
  });
  if (updated === null) {
    logDroppedAuthProfileBookkeeping("wham_half_open_reprobe", params.profileId);
  }
  return undefined;
}

export async function maybeReprobeWhamBlockedProfiles(params: {
  store: AuthProfileStore;
  profileIds: string[];
  signal?: AbortSignal;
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
      params.signal?.throwIfAborted();
      let flight = whamReprobesInFlight.get(probeKey);
      if (flight?.controller.signal.aborted) {
        return undefined;
      }
      if (!flight) {
        if (!shouldProbe) {
          return undefined;
        }
        const controller = new AbortController();
        const task = runWhamHalfOpenReprobe({
          ...params,
          refreshSignal: controller.signal,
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
        flight = { task, controller, waiters: 0 };
        whamReprobesInFlight.set(probeKey, flight);
      }
      let outcome: WhamReprobeResult;
      try {
        outcome = await waitForWhamReprobe(flight, params.signal);
      } catch (error) {
        if (!isSettledOAuthRefreshFailure(error)) {
          throw error;
        }
        authProfileUsageLog.debug("Quota credential refresh failed before auth preparation", {
          error: formatErrorMessage(error),
        });
        outcome = { requiresAuthPreparation: true };
      }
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
  params.signal?.throwIfAborted();
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length > 0) {
    throw failures.length === 1
      ? failures[0]
      : new AggregateError(failures, "Quota reconciliation failed", { cause: failures[0] });
  }
  return results.some((result) => result.status === "fulfilled" && result.value)
    ? { requiresAuthPreparation: true }
    : undefined;
}

export async function reconcileAuthProfileQuotaBlocks(params: {
  authProfileStore?: AuthProfileStore;
  signal?: AbortSignal;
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
    signal: params.signal,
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

export async function markAuthProfileFailure(params: {
  store: AuthProfileStore;
  profileId: string;
  reason: AuthProfileFailureReason;
  observedAt?: number;
  rejectedOAuthAccessHash?: string;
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
      const observedAt = params.observedAt ?? Date.now();
      const whamResult = shouldProbeWham ? await probeWhamForCooldown(profile, profileId) : null;
      return persist({
        kind: "failure",
        expectedProfile: profile,
        rejectedOAuthAccessHash: params.rejectedOAuthAccessHash,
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
        ...releaseModelCooldown(previousStats, blockedModel),
        ...(hasPermanentSignInFailure(previousStats) && { signInRejected: true }),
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
