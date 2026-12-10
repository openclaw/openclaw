/**
 * Auth profile health summarization.
 * Classifies stored and runtime credentials into profile/provider rollups for
 * status commands and doctor output without prompting keychain access.
 */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  DEFAULT_OAUTH_REFRESH_MARGIN_MS,
  type AuthCredentialReasonCode,
  evaluateStoredCredentialEligibility,
  hasRefreshableOAuthGrant,
  resolveTokenExpiryState,
} from "./auth-profiles/credential-state.js";
import { resolveAuthProfileDisplayLabel } from "./auth-profiles/display.js";
import { resolveEffectiveOAuthCredential } from "./auth-profiles/effective-oauth.js";
import { resolveExplicitAuthOrderSelection } from "./auth-profiles/explicit-order.js";
import { resolveAuthProfileOrder } from "./auth-profiles/order.js";
import type {
  AuthProfileCredential,
  AuthProfileStore,
  OAuthCredential,
} from "./auth-profiles/types.js";
import {
  type ProviderAuthAliasLookupParams,
  resolveProviderIdForAuth,
} from "./provider-auth-aliases.js";

export type AuthProfileHealthStatus = "ok" | "expiring" | "expired" | "missing" | "static";

type AuthProfileHealth = {
  profileId: string;
  provider: string;
  type: "oauth" | "token" | "api_key";
  status: AuthProfileHealthStatus;
  reasonCode?: AuthCredentialReasonCode;
  expiresAt?: number;
  remainingMs?: number;
  refreshExpiresAt?: number;
  expiringRefreshGrantAt?: number;
  source: "store";
  label: string;
};

export type AuthProviderHealthStatus = AuthProfileHealthStatus;

export type AuthProviderHealth = {
  provider: string;
  status: AuthProviderHealthStatus;
  expiresAt?: number;
  remainingMs?: number;
  /**
   * Full credential inventory stays in `profiles`; provider rollups use this
   * effective subset after auth order, aliases, and explicit exclusions apply.
   */
  effectiveProfiles?: AuthProfileHealth[];
  profiles: AuthProfileHealth[];
};

export type AuthHealthSummary = {
  now: number;
  warnAfterMs: number;
  profiles: AuthProfileHealth[];
  providers: AuthProviderHealth[];
};

export const DEFAULT_OAUTH_WARN_MS = 24 * 60 * 60 * 1000;

/** Format a remaining-duration value for compact auth status displays. */
export function formatRemainingShort(
  remainingMs?: number,
  opts?: {
    underMinuteLabel?: string;
  },
): string {
  if (remainingMs === undefined || Number.isNaN(remainingMs)) {
    return "unknown";
  }
  if (remainingMs <= 0) {
    return "0m";
  }
  const minutes = Math.round(remainingMs / 60_000);
  if (minutes < 1) {
    return opts?.underMinuteLabel ?? "1m";
  }
  if (minutes < 60) {
    return `${minutes}m`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return `${hours}h`;
  }
  const days = Math.round(hours / 24);
  return `${days}d`;
}

function canRenewAccessToken(credential: OAuthCredential, now: number): boolean {
  return (
    hasRefreshableOAuthGrant(credential, now) &&
    (credential.refreshExpiresAt === undefined || credential.refreshExpiresAt > credential.expires)
  );
}

async function supportsOAuthRefresh(credential: OAuthCredential, cfg?: OpenClawConfig) {
  const { canRefreshOAuthCredential } =
    await import("./auth-profiles/oauth-provider-operations.js");
  return canRefreshOAuthCredential(credential.provider, cfg, {
    tokenEndpoint: credential.tokenEndpoint,
  }).catch(() => false);
}

export async function describeOAuthExpiry(
  profile: AuthProfileHealth,
  store: AuthProfileStore,
  cfg: OpenClawConfig,
  now: number,
): Promise<{ message: string; requiresSignIn: boolean } | undefined> {
  const credential = store.profiles[profile.profileId];
  if (profile.status !== "expiring" || profile.type !== "oauth" || credential?.type !== "oauth") {
    return undefined;
  }
  const grantExpiry = profile.expiringRefreshGrantAt;
  if (
    grantExpiry === undefined ||
    profile.expiresAt === undefined ||
    profile.expiresAt < grantExpiry
  ) {
    const effective = resolveEffectiveOAuthCredential({
      profileId: profile.profileId,
      credential,
      now,
    });
    if (!canRenewAccessToken(effective, now) || !(await supportsOAuthRefresh(effective, cfg))) {
      return undefined;
    }
  }
  if (grantExpiry !== undefined) {
    return {
      message: `Refresh grant expires in ${formatRemainingShort(grantExpiry - now)}. Sign in again before then.`,
      requiresSignIn: true,
    };
  }
  return {
    message: `Access token expires in ${formatRemainingShort(profile.remainingMs)} (auto-refresh configured).`,
    requiresSignIn: false,
  };
}

function resolveOAuthStatus(
  expiresAt: number | undefined,
  now: number,
  expiringWithinMs: number,
): { status: AuthProfileHealthStatus; expiresAt?: number; remainingMs?: number } {
  const normalizedExpiresAt = asDateTimestampMs(expiresAt);
  if (normalizedExpiresAt === undefined || normalizedExpiresAt <= 0) {
    return { status: "missing" };
  }
  const remainingMs = normalizedExpiresAt - now;
  const expiryState = resolveTokenExpiryState(normalizedExpiresAt, now, {
    expiringWithinMs,
  });
  if (expiryState === "invalid_expires" || expiryState === "missing") {
    return { status: "missing" };
  }
  return {
    status: expiryState === "valid" ? "ok" : expiryState,
    expiresAt: normalizedExpiresAt,
    remainingMs,
  };
}

/** A grant that existed and lapsed or failed to refresh is expired, not missing. */
function isExpiredReason(reasonCode: AuthCredentialReasonCode): boolean {
  return reasonCode === "expired" || reasonCode === "refresh_failed";
}

type HealthParams = {
  store: AuthProfileStore;
  cfg?: OpenClawConfig;
  warnAfterMs?: number;
  providers?: string[];
  runtimeCredentialsByProvider?: ReadonlyMap<string, AuthProfileCredential>;
  /** Exact prepared metadata for request paths that must not rediscover plugin aliases. */
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
};

function collectProfileHealth(
  params: HealthParams,
  refreshChecks?: Map<AuthProfileHealth, OAuthCredential>,
) {
  const now = Date.now();
  const warnAfterMs = params.warnAfterMs ?? DEFAULT_OAUTH_WARN_MS;
  const providerFilter = params.providers
    ? new Set(normalizeUniqueStringEntries(params.providers.map((p) => normalizeProviderId(p))))
    : null;

  const profiles = Object.entries(params.store.profiles)
    .filter(([, cred]) =>
      providerFilter ? providerFilter.has(normalizeProviderId(cred.provider)) : true,
    )
    .map(([profileId, credential]): AuthProfileHealth => {
      const runtimeCredential = params.runtimeCredentialsByProvider?.get(
        normalizeProviderId(credential.provider),
      );
      const store = params.store;
      const cfg = params.cfg;
      const profileWarnAfterMs = params.warnAfterMs;
      const label = resolveAuthProfileDisplayLabel({ cfg, store, profileId });
      const healthCredential = runtimeCredential ?? credential;
      const profile: Omit<AuthProfileHealth, "status"> = {
        profileId,
        provider: normalizeProviderId(healthCredential.provider),
        type: healthCredential.type,
        source: "store" as const,
        label,
      };
      const expiringProfileHealth = (
        expires: number | undefined,
        expiringWithinMs: number,
        includeExpiredReason = false,
      ): AuthProfileHealth => {
        const { status, expiresAt, remainingMs } = resolveOAuthStatus(
          expires,
          now,
          expiringWithinMs,
        );
        return {
          ...profile,
          status,
          ...(includeExpiredReason
            ? { reasonCode: status === "expired" ? "expired" : undefined }
            : {}),
          expiresAt,
          remainingMs,
        };
      };

      if (credential.setup?.replacement) {
        return Object.assign({}, profile, {
          type: credential.type,
          status: "missing",
          reasonCode: "setup_inactive",
          label: `${label} (saved, inactive)`,
        } satisfies Partial<AuthProfileHealth>);
      }

      const storedEligibility = evaluateStoredCredentialEligibility({
        credential: healthCredential,
        now,
      });
      if (
        !storedEligibility.eligible &&
        (healthCredential.type !== "oauth" || storedEligibility.reasonCode === "unresolved_ref")
      ) {
        return Object.assign({}, profile, {
          status: isExpiredReason(storedEligibility.reasonCode) ? "expired" : "missing",
          reasonCode: storedEligibility.reasonCode,
        } satisfies Partial<AuthProfileHealth>);
      }

      if (healthCredential.type === "api_key") {
        return Object.assign({}, profile, {
          status: "static",
        } satisfies Partial<AuthProfileHealth>);
      }

      if (healthCredential.type === "token") {
        const expiryState = resolveTokenExpiryState(healthCredential.expires, now);
        const expiresAt = expiryState === "valid" ? healthCredential.expires : undefined;
        if (!expiresAt) {
          return Object.assign({}, profile, {
            status: "static",
          } satisfies Partial<AuthProfileHealth>);
        }
        return expiringProfileHealth(expiresAt, profileWarnAfterMs ?? DEFAULT_OAUTH_WARN_MS, true);
      }

      const effectiveCredential = resolveEffectiveOAuthCredential({
        profileId,
        credential: healthCredential,
        now,
      });
      const grantExpiry = effectiveCredential.refreshExpiresAt;
      if (grantExpiry !== undefined) {
        profile.refreshExpiresAt = grantExpiry;
      }
      const eligibility = evaluateStoredCredentialEligibility({
        credential: effectiveCredential,
        now,
      });
      if (!eligibility.eligible) {
        return Object.assign({}, profile, {
          status: isExpiredReason(eligibility.reasonCode) ? "expired" : "missing",
          reasonCode: eligibility.reasonCode,
        } satisfies Partial<AuthProfileHealth>);
      }

      const shortLived =
        (effectiveCredential.accessTokenLifetimeMs ?? Infinity) <= DEFAULT_OAUTH_WARN_MS;
      const useRefreshMargin =
        canRenewAccessToken(effectiveCredential, now) &&
        (refreshChecks ? shortLived : profileWarnAfterMs === undefined);
      const access = expiringProfileHealth(
        effectiveCredential.expires,
        useRefreshMargin
          ? DEFAULT_OAUTH_REFRESH_MARGIN_MS
          : Math.max(warnAfterMs, DEFAULT_OAUTH_REFRESH_MARGIN_MS),
      );
      if (
        grantExpiry !== undefined &&
        (access.status === "ok" || access.status === "expiring") &&
        resolveTokenExpiryState(grantExpiry, now, { expiringWithinMs: warnAfterMs }) === "expiring"
      ) {
        access.status = "expiring";
        access.expiringRefreshGrantAt = grantExpiry;
        access.expiresAt = Math.min(effectiveCredential.expires, grantExpiry);
        access.remainingMs = access.expiresAt - now;
      } else if (
        useRefreshMargin &&
        access.status === "ok" &&
        access.remainingMs !== undefined &&
        access.remainingMs <= warnAfterMs
      ) {
        refreshChecks?.set(access, effectiveCredential);
      }
      return access;
    })
    .toSorted((a, b) => {
      if (a.provider !== b.provider) {
        return a.provider.localeCompare(b.provider);
      }
      return a.profileId.localeCompare(b.profileId);
    });

  return { now, warnAfterMs, providerFilter, profiles };
}

export function buildAuthHealthSummary(params: HealthParams): AuthHealthSummary {
  return summarizeProviderHealth(params, collectProfileHealth(params));
}

export async function buildCommandAuthHealthSummary(
  params: HealthParams,
): Promise<AuthHealthSummary> {
  const refreshChecks = new Map<AuthProfileHealth, OAuthCredential>();
  const health = collectProfileHealth(params, refreshChecks);
  await Promise.all(
    Array.from(refreshChecks, async ([profile, credential]) => {
      if (!(await supportsOAuthRefresh(credential, params.cfg))) {
        profile.status = "expiring";
      }
    }),
  );
  return summarizeProviderHealth(params, health);
}

function summarizeProviderHealth(
  params: HealthParams,
  { now, warnAfterMs, providerFilter, profiles }: ReturnType<typeof collectProfileHealth>,
): AuthHealthSummary {
  const providersMap = new Map<string, AuthProviderHealth>();
  const providerHealth = (provider: string) => {
    const health: AuthProviderHealth = providersMap.get(provider) ?? {
      provider,
      status: "missing",
      profiles: [],
    };
    providersMap.set(provider, health);
    return health;
  };
  for (const profile of profiles) {
    providerHealth(profile.provider).profiles.push(profile);
  }
  for (const provider of providerFilter ?? []) {
    providerHealth(provider);
  }

  const profilesById = new Map(profiles.map((profile) => [profile.profileId, profile]));
  const resolveProviderStatusProfiles = (provider: AuthProviderHealth): AuthProfileHealth[] => {
    const storedAuthKey = (providerId: string) =>
      resolveProviderIdForAuth(providerId, {
        config: params.cfg,
        ...params.authAliasLookupParams,
        storedCredential: true,
      });
    const providerAuthKey = storedAuthKey(provider.provider);
    const { order: explicitOrder } = resolveExplicitAuthOrderSelection({
      storeOrder: params.store.order,
      configuredOrder: params.cfg?.auth?.order,
      providerKey: provider.provider,
      providerAuthKey,
    });
    if (explicitOrder && explicitOrder.length === 0) {
      return [];
    }

    const ordered = resolveAuthProfileOrder({
      cfg: params.cfg,
      store: params.store,
      provider: provider.provider,
      authAliasLookupParams: params.authAliasLookupParams,
    });
    // Auth order is keyed by the auth provider, so a runtime alias such as
    // claude-cli is served by profiles stored under its auth provider.
    const profilesForOrder = (profileIds: readonly string[]) =>
      profileIds.flatMap((profileId) => {
        const profile = profilesById.get(profileId);
        return profile &&
          (profile.provider === provider.provider ||
            storedAuthKey(profile.provider) === providerAuthKey)
          ? [profile]
          : [];
      });
    const orderedProfiles = profilesForOrder(ordered);

    if (orderedProfiles.length > 0) {
      return orderedProfiles;
    }

    return explicitOrder ? profilesForOrder(explicitOrder) : provider.profiles;
  };

  for (const provider of providersMap.values()) {
    const effectiveProfiles = resolveProviderStatusProfiles(provider);
    provider.effectiveProfiles = effectiveProfiles;
    if (effectiveProfiles.length === 0) {
      provider.status = "missing";
      provider.expiresAt = undefined;
      provider.remainingMs = undefined;
      continue;
    }

    const expirableProfiles = effectiveProfiles.filter((profile) => profile.type !== "api_key");
    const statuses = new Set(effectiveProfiles.map((profile) => profile.status));
    provider.status =
      (["expired", "missing", "expiring"] as const).find((status) => statuses.has(status)) ??
      (expirableProfiles.length > 0 ? "ok" : "static");

    let earliestExpiry: number | undefined;
    for (const profile of expirableProfiles) {
      if (profile.expiresAt !== undefined) {
        earliestExpiry =
          earliestExpiry === undefined
            ? profile.expiresAt
            : Math.min(earliestExpiry, profile.expiresAt);
      }
    }

    if (earliestExpiry !== undefined) {
      provider.expiresAt = earliestExpiry;
      provider.remainingMs = provider.expiresAt - now;
    }
  }

  const providers = Array.from(providersMap.values()).toSorted((a, b) =>
    a.provider.localeCompare(b.provider),
  );

  return { now, warnAfterMs, profiles, providers };
}
