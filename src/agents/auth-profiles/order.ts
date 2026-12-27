import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveProviderEnvAuthEvidence } from "../model-auth-env.js";
import { resolveProviderModelAuthPolicy } from "../model-auth-policy.js";
import {
  type ProviderAuthAliasLookupParams,
  resolveProviderIdForAuth,
} from "../provider-auth-aliases.js";
import {
  evaluateStoredCredentialEligibility,
  resolveTokenExpiryState,
  type AuthCredentialReasonCode,
} from "./credential-state.js";
import { resolveExplicitAuthOrderSelection } from "./explicit-order.js";
import { isAgentKeyProfileId } from "./identity.js";
import { isPendingOAuthRefreshFence } from "./oauth-refresh-marker.js";
import { dedupeProfileIds } from "./profile-list.js";
import { isSetupCredentialAccessible } from "./setup-access.js";
import type { AuthProfileCredential, AuthProfileStore, RuntimeAuthProfileStore } from "./types.js";
import {
  clearExpiredCooldowns,
  isProfileInCooldown,
  readAuthProfileUsageStats,
  resolveProfileUnusableUntil,
} from "./usage-state.js";

export { resolveExplicitAuthOrderSelection };

export type AuthProfileEligibilityReasonCode =
  | AuthCredentialReasonCode
  | "profile_missing"
  | "provider_mismatch"
  | "mode_mismatch";

type AuthProfileEligibility = {
  eligible: boolean;
  reasonCode: AuthProfileEligibilityReasonCode;
};

function prepareProviderCompatibility(params: {
  cfg?: OpenClawConfig;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  provider: string;
}) {
  const lookup = {
    config: params.cfg,
    ...params.authAliasLookupParams,
  };
  const providerAuthKey = resolveProviderIdForAuth(params.provider, lookup);
  return {
    providerAuthKey,
    matchesStoredProvider: (provider: string) =>
      resolveProviderIdForAuth(provider, { ...lookup, storedCredential: true }) === providerAuthKey,
  };
}

export function isStoredCredentialCompatibleWithAuthProvider(params: {
  cfg?: OpenClawConfig;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  provider: string;
  credential: Pick<AuthProfileCredential, "provider">;
}): boolean {
  return prepareProviderCompatibility(params).matchesStoredProvider(params.credential.provider);
}

export function isConfiguredAwsSdkAuthProfileForProvider(params: {
  cfg?: OpenClawConfig;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  provider: string;
  profileId: string;
}): boolean {
  const profileConfig = params.cfg?.auth?.profiles?.[params.profileId];
  if (!profileConfig || profileConfig.mode !== "aws-sdk") {
    return false;
  }
  const { providerAuthKey, matchesStoredProvider } = prepareProviderCompatibility(params);
  if (!matchesStoredProvider(profileConfig.provider)) {
    return false;
  }
  return (
    findNormalizedProviderValue(params.cfg?.models?.providers, providerAuthKey)?.auth === "aws-sdk"
  );
}

export function resolveAuthProfileEligibility(params: {
  cfg?: OpenClawConfig;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  store: AuthProfileStore;
  provider: string;
  profileId: string;
  now?: number;
  includePendingOAuthRefresh?: boolean;
}): AuthProfileEligibility {
  const { matchesStoredProvider } = prepareProviderCompatibility(params);
  const cred = params.store.profiles[params.profileId];
  if (!cred) {
    if (
      isConfiguredAwsSdkAuthProfileForProvider({
        cfg: params.cfg,
        authAliasLookupParams: params.authAliasLookupParams,
        provider: params.provider,
        profileId: params.profileId,
      })
    ) {
      return { eligible: true, reasonCode: "ok" };
    }
    return { eligible: false, reasonCode: "profile_missing" };
  }
  if (!isSetupCredentialAccessible({ profileId: params.profileId, credential: cred })) {
    return { eligible: false, reasonCode: "setup_inactive" };
  }
  if (!matchesStoredProvider(cred.provider)) {
    return { eligible: false, reasonCode: "provider_mismatch" };
  }
  const profileConfig = params.cfg?.auth?.profiles?.[params.profileId];
  if (profileConfig) {
    if (!matchesStoredProvider(profileConfig.provider)) {
      return { eligible: false, reasonCode: "provider_mismatch" };
    }
    if (profileConfig.mode !== cred.type) {
      const oauthCompatible = profileConfig.mode === "oauth" && cred.type === "token";
      if (!oauthCompatible) {
        return { eligible: false, reasonCode: "mode_mismatch" };
      }
    }
  }
  const credentialEligibility = evaluateStoredCredentialEligibility({
    credential: cred,
    now: params.now,
  });
  if (
    params.includePendingOAuthRefresh === true &&
    credentialEligibility.reasonCode === "expired" &&
    cred.type === "oauth" &&
    isPendingOAuthRefreshFence(cred)
  ) {
    return { eligible: true, reasonCode: "ok" };
  }
  return credentialEligibility;
}

type ResolveAuthProfileOrderParams = {
  cfg?: OpenClawConfig;
  store: RuntimeAuthProfileStore;
  provider: string;
  authAliasLookupParams?: ProviderAuthAliasLookupParams;
  preferredProfile?: string;
  inheritedProfile?: string;
  forModel?: string;
  cooldownScope?: "all-models";
  readinessMode?: "execution" | "read-only";
  includePendingOAuthRefresh?: boolean;
};

export type AuthProfileOrderResolution = {
  profileIds: string[];
  hasExplicitOrder: boolean;
  unavailableReason?: "expired";
  subscriptionProfileId?: string;
  pendingKeyOrder?: string[];
};

export function prependAuthProfilePin(
  resolution: AuthProfileOrderResolution,
  profileId: string | undefined,
): AuthProfileOrderResolution {
  return profileId
    ? {
        ...resolution,
        profileIds: [profileId, ...resolution.profileIds.filter((id) => id !== profileId)],
      }
    : resolution;
}

function resolveAuthProfileCandidateOrder(
  params: Pick<
    ResolveAuthProfileOrderParams,
    "cfg" | "store" | "provider" | "authAliasLookupParams" | "forModel" | "inheritedProfile"
  >,
) {
  const { cfg, store, provider } = params;
  const providerKey = normalizeProviderId(provider);
  const { providerAuthKey, matchesStoredProvider } = prepareProviderCompatibility(params);
  const { order: explicitOrder, fromStore: explicitOrderFromStore } =
    resolveExplicitAuthOrderSelection({
      storeOrder: store.order,
      configuredOrder: cfg?.auth?.order,
      providerKey,
      providerAuthKey,
    });
  const compatibleProfileIds = (profiles: Record<string, { provider: string }>) =>
    Object.entries(profiles)
      .filter(([, profile]) => matchesStoredProvider(profile.provider))
      .map(([profileId]) => profileId);
  const storeProfiles = compatibleProfileIds(store.profiles);
  const explicitProfiles = [
    ...compatibleProfileIds(cfg?.auth?.profiles ?? {}),
    ...storeProfiles.filter(isAgentKeyProfileId),
  ];
  const baseOrder =
    explicitOrder ?? (explicitProfiles.length > 0 ? explicitProfiles : storeProfiles);
  const repairedFallbackToStoreProfiles =
    baseOrder.length > 0 &&
    baseOrder.every((profileId) => !store.profiles[profileId]) &&
    (explicitOrderFromStore || explicitProfiles.length > 0) &&
    !baseOrder.some((profileId) =>
      isConfiguredAwsSdkAuthProfileForProvider({ ...params, profileId }),
    );
  const candidates = repairedFallbackToStoreProfiles ? storeProfiles : baseOrder;
  const automatic = !explicitOrder || repairedFallbackToStoreProfiles;
  let profileIds = candidates;
  let subscriptionProfileId: string | undefined;
  let pendingKeyOrder: string[] | undefined;
  if (params.forModel !== undefined) {
    const keyMode = resolveMergedModelProviderConfig(cfg, provider)?.auth === "api-key";
    const isSignIn = (profileId: string) => {
      const credential = store.profiles[profileId];
      return (
        (credential?.type === "oauth" || credential?.type === "token") &&
        isSetupCredentialAccessible({ profileId, credential }) &&
        (credential.type !== "oauth" ||
          !credential.authFlow ||
          resolveProviderModelAuthPolicy({
            provider,
            mode: credential.type,
            authFlow: credential.authFlow,
          }).authRequirement !== null)
      );
    };
    let signIns = keyMode ? [] : candidates.filter(isSignIn);
    if (
      !keyMode &&
      explicitOrder &&
      !automatic &&
      candidates.some((id) => store.profiles[id]?.type === "api_key")
    ) {
      const orders = explicitOrderFromStore ? store.confirmedOrder : store.generatedOrder;
      const recorded =
        findNormalizedProviderValue(orders, providerAuthKey) ??
        findNormalizedProviderValue(orders, providerKey);
      const matches = recorded === JSON.stringify(explicitOrder);
      const mixed =
        signIns.length > 0 ||
        candidates.some((id) => {
          const mode = !store.profiles[id] && cfg?.auth?.profiles?.[id]?.mode;
          return mode === "oauth" || mode === "token";
        });
      if (explicitOrderFromStore ? !matches && mixed : matches) {
        pendingKeyOrder = explicitOrder;
      }
    }
    const local = store.runtimeLocalProfileIds;
    const agentKeysOnly = candidates.every((id) => isAgentKeyProfileId(id) && local?.includes(id));
    if ((automatic && !agentKeysOnly) || pendingKeyOrder) {
      if (!keyMode && !signIns.length) {
        signIns = storeProfiles.filter(isSignIn);
      }
      if (pendingKeyOrder && !signIns.length) {
        signIns = pendingKeyOrder.filter((id) => !store.profiles[id]);
      }
      const ownKeys =
        !signIns.length && local?.length && storeProfiles.some((id) => !local.includes(id))
          ? storeProfiles.filter(
              (id) =>
                local.includes(id) &&
                store.profiles[id]?.type === "api_key" &&
                isSetupCredentialAccessible({ profileId: id, credential: store.profiles[id] }),
            )
          : [];
      if (ownKeys.length) {
        profileIds = ownKeys;
      } else if (
        signIns.length ||
        (!keyMode &&
          candidates.some((id) => store.profiles[id]?.type === "api_key") &&
          resolveProviderEnvAuthEvidence(providerAuthKey, params.authAliasLookupParams?.env, {
            config: cfg,
            workspaceDir: params.authAliasLookupParams?.workspaceDir,
          })?.mode === "oauth")
      ) {
        const pin = params.inheritedProfile;
        profileIds =
          automatic && pin && storeProfiles.includes(pin) && store.profiles[pin]?.type === "api_key"
            ? [pin, ...signIns]
            : signIns;
      }
    }
    subscriptionProfileId = signIns[0];
  }
  return {
    baseOrder: profileIds,
    explicitOrder,
    hasExplicitOrder: explicitOrder !== undefined && !pendingKeyOrder,
    repairedFallbackToStoreProfiles,
    subscriptionProfileId,
    pendingKeyOrder,
  };
}

export function resolveAuthProfileOrderWithMetadata(
  params: ResolveAuthProfileOrderParams,
): AuthProfileOrderResolution {
  const { cfg, store, provider, preferredProfile, forModel } = params;
  const now = Date.now();
  if (params.readinessMode !== "read-only") {
    clearExpiredCooldowns(store, now);
  }
  const {
    baseOrder,
    explicitOrder,
    hasExplicitOrder,
    repairedFallbackToStoreProfiles,
    subscriptionProfileId,
    pendingKeyOrder,
  } = resolveAuthProfileCandidateOrder(params);
  if (baseOrder.length === 0) {
    return { profileIds: [], hasExplicitOrder };
  }

  let allProfilesExpired = true;
  const isValidProfile = (profileId: string): boolean => {
    const eligibility = resolveAuthProfileEligibility({
      cfg,
      authAliasLookupParams: params.authAliasLookupParams,
      store,
      provider,
      profileId,
      now,
      includePendingOAuthRefresh: params.includePendingOAuthRefresh,
    });
    allProfilesExpired &&= eligibility.reasonCode === "expired";
    return (
      eligibility.eligible ||
      (params.readinessMode === "read-only" && eligibility.reasonCode === "unresolved_ref")
    );
  };
  const filtered = baseOrder.filter(isValidProfile);
  const deduped = dedupeProfileIds(filtered);
  const cooldownModel = params.cooldownScope === "all-models" ? null : forModel;
  const isInCooldown = (profileId: string) =>
    isProfileInCooldown(store, profileId, now, cooldownModel);
  const unusableUntil = (profileId: string) =>
    resolveProfileUnusableUntil(readAuthProfileUsageStats(store, profileId) ?? {}, cooldownModel);

  const available: string[] = [];
  const inCooldown: Array<{ profileId: string; cooldownUntil: number }> = [];
  for (const profileId of deduped) {
    if (isInCooldown(profileId)) {
      inCooldown.push({ profileId, cooldownUntil: unusableUntil(profileId) ?? now });
    } else {
      available.push(profileId);
    }
  }

  const ordered = [
    ...(explicitOrder && explicitOrder.length > 0 && !repairedFallbackToStoreProfiles
      ? available
      : orderProfilesByMode(available, store, now)),
    ...inCooldown
      .toSorted((a, b) => a.cooldownUntil - b.cooldownUntil)
      .map((entry) => entry.profileId),
  ];
  return prependAuthProfilePin(
    {
      profileIds: ordered,
      hasExplicitOrder,
      ...(subscriptionProfileId ? { subscriptionProfileId } : {}),
      ...(pendingKeyOrder ? { pendingKeyOrder } : {}),
      ...(allProfilesExpired ? { unavailableReason: "expired" as const } : {}),
    },
    preferredProfile && ordered.includes(preferredProfile) ? preferredProfile : undefined,
  );
}

export function resolveAuthProfileOrder(params: ResolveAuthProfileOrderParams): string[] {
  return resolveAuthProfileOrderWithMetadata(params).profileIds;
}

export const INELIGIBLE_PROVIDER_AUTH_LABELS = {
  expired: "sign-in expired",
  refresh_failed: "sign-in expired",
  missing_credential: "not signed in",
  unresolved_ref: "not signed in",
} as const;

export function describeIneligibleProviderAuth(params: {
  cfg?: OpenClawConfig;
  store: AuthProfileStore;
  provider: string;
  requiredAuthProfileId?: string;
}): { reasonCode: keyof typeof INELIGIBLE_PROVIDER_AUTH_LABELS; profileCount: number } | undefined {
  let reasonCode: keyof typeof INELIGIBLE_PROVIDER_AUTH_LABELS | undefined;
  let profileCount = 0;
  const candidates = params.requiredAuthProfileId
    ? [params.requiredAuthProfileId]
    : resolveAuthProfileCandidateOrder(params).baseOrder;
  for (const profileId of dedupeProfileIds(candidates)) {
    const credential = params.store.profiles[profileId];
    if (!credential || !isStoredCredentialCompatibleWithAuthProvider({ ...params, credential })) {
      continue;
    }
    const eligibility = resolveAuthProfileEligibility({
      ...params,
      profileId,
      includePendingOAuthRefresh: true,
    });
    if (eligibility.eligible) {
      return undefined;
    }
    const reason = eligibility.reasonCode;
    if (
      reason === "mode_mismatch" ||
      reason === "provider_mismatch" ||
      reason === "setup_inactive"
    ) {
      continue;
    }
    if (
      reason !== "expired" &&
      reason !== "refresh_failed" &&
      reason !== "missing_credential" &&
      reason !== "unresolved_ref"
    ) {
      return undefined;
    }
    profileCount += 1;
    reasonCode ??= reason;
  }
  return reasonCode ? { reasonCode, profileCount } : undefined;
}

function orderProfilesByMode(order: string[], store: AuthProfileStore, now: number): string[] {
  const scored = order.map((profileId) => {
    const profile = store.profiles[profileId];
    const type = profile?.type;
    const typeScore = type === "oauth" ? 0 : type === "token" ? 1 : type === "api_key" ? 2 : 3;
    const expiryScore =
      profile?.type === "oauth" && resolveTokenExpiryState(profile.expires, now) === "expired"
        ? 1
        : 0;
    const lastUsed = store.usageStats?.[profileId]?.lastUsed ?? 0;
    return { profileId, typeScore, expiryScore, lastUsed };
  });

  return scored
    .toSorted(
      (a, b) =>
        a.typeScore - b.typeScore || a.expiryScore - b.expiryScore || a.lastUsed - b.lastUsed,
    )
    .map((entry) => entry.profileId);
}
