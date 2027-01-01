import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import type { SessionEntry } from "../config/sessions.js";
import { resolveCollapsedSessionAuthPinSource } from "../config/sessions/auth-profile-override-provenance.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isUserModelAuthProfileId } from "../state/user-model-account-id.js";
import {
  externalCliDiscoveryForProviderAuth,
  ensureAuthProfileStore,
  ensureAuthProfileStoreAsync,
  ensureAuthProfileStoreWithoutExternalProfilesAsync,
  loadAuthProfileStoreWithoutExternalProfiles,
  resolveAuthProfileDisplayLabel,
  resolveAuthProfileOrder,
} from "./auth-profiles.js";
import {
  describeIneligibleProviderAuth,
  INELIGIBLE_PROVIDER_AUTH_LABELS,
  isStoredCredentialCompatibleWithAuthProvider,
} from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { readCodexCliCredentialsCached } from "./cli-credentials.js";
import {
  resolveEnvApiKey,
  resolveProviderEntryApiKeyProfileReference,
  resolveUsableCustomProviderApiKey,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth.js";

type ModelAuthLabelParams = {
  provider?: string;
  cfg?: OpenClawConfig;
  sessionEntry?: Partial<
    Pick<
      SessionEntry,
      "authProfileOverride" | "authProfileOverrideSource" | "authProfileOverrideCompactionCount"
    >
  >;
  agentDir?: string;
  workspaceDir?: string;
  codexCliCredentialsHome?: string;
  includeExternalProfiles?: boolean;
  acceptedProviderIds?: readonly string[];
  authStore?: AuthProfileStore;
};

type ModelAuthDisplay = {
  authLabel?: string;
  authProfileId?: string;
};

type ModelAuthDisplayParams = ModelAuthLabelParams & { requirePinnedProfile?: boolean };

/** @deprecated Retained for the synchronous Plugin SDK model-header API. Use resolveModelAuthLabelAsync. */
export function resolveModelAuthLabel(params: ModelAuthLabelParams): string | undefined {
  if (!params.provider?.trim()) {
    return undefined;
  }
  const profileOverride = params.sessionEntry?.authProfileOverride?.trim();
  const store =
    params.authStore ??
    (params.includeExternalProfiles === false
      ? loadAuthProfileStoreWithoutExternalProfiles(params.agentDir, { profileId: profileOverride })
      : ensureAuthProfileStore(params.agentDir, {
          profileId: profileOverride,
          externalCli: externalCliDiscoveryForProviderAuth({
            cfg: params.cfg,
            provider: normalizeProviderId(params.provider ?? ""),
            preferredProfile: profileOverride,
          }),
        }));
  return resolveModelAuthDisplayFromStore(params, store).authLabel;
}

export async function resolveModelAuthLabelAsync(
  params: ModelAuthLabelParams,
): Promise<string | undefined> {
  return (await resolveModelAuthDisplayAsync(params)).authLabel;
}

export async function resolveModelAuthDisplayAsync(
  params: ModelAuthDisplayParams,
): Promise<ModelAuthDisplay> {
  if (!params.provider?.trim()) {
    return {};
  }
  const profileOverride = params.sessionEntry?.authProfileOverride?.trim();
  const store =
    params.authStore ??
    (params.includeExternalProfiles === false
      ? await ensureAuthProfileStoreWithoutExternalProfilesAsync(params.agentDir, {
          profileId: profileOverride,
        })
      : await ensureAuthProfileStoreAsync(params.agentDir, {
          profileId: profileOverride,
          externalCli: externalCliDiscoveryForProviderAuth({
            cfg: params.cfg,
            provider: normalizeProviderId(params.provider),
            preferredProfile: profileOverride,
          }),
        }));
  return resolveModelAuthDisplayFromStore(params, store);
}

function resolveModelAuthDisplayFromStore(
  params: ModelAuthDisplayParams,
  store: AuthProfileStore,
): ModelAuthDisplay {
  const resolvedProvider = params.provider?.trim();
  if (!resolvedProvider) {
    return {};
  }

  const providerKey = normalizeProviderId(resolvedProvider);
  const profileOverride = params.sessionEntry?.authProfileOverride?.trim();
  const requiredAuthProfileId =
    resolveCollapsedSessionAuthPinSource(params.sessionEntry) === "user"
      ? profileOverride
      : undefined;
  if (
    params.requirePinnedProfile &&
    requiredAuthProfileId &&
    !store.profiles[requiredAuthProfileId]
  ) {
    return { authLabel: "unknown" };
  }
  const acceptedProviderKeys = uniqueStrings(
    [...(params.acceptedProviderIds ?? []).map(normalizeProviderId), providerKey].filter(Boolean),
  );
  const order = uniqueStrings(
    acceptedProviderKeys.flatMap((acceptedProvider) =>
      resolveAuthProfileOrder({
        cfg: params.cfg,
        store,
        provider: acceptedProvider,
        preferredProfile: profileOverride,
        quotaReserveLast: true,
      }),
    ),
  );
  const automaticOverride =
    profileOverride !== undefined &&
    order.includes(profileOverride) &&
    resolveCollapsedSessionAuthPinSource(params.sessionEntry) !== "user";
  const candidates = (automaticOverride ? order : [profileOverride, ...order]).filter(
    Boolean,
  ) as string[];
  const providerEntryProfileRef = resolveProviderEntryApiKeyProfileReference({
    cfg: params.cfg,
    provider: providerKey,
    store,
  });
  if (
    !requiredAuthProfileId &&
    providerEntryProfileRef.kind === "literal" &&
    shouldPreferExplicitConfigApiKeyAuth(params.cfg, providerKey)
  ) {
    return { authLabel: "api-key (models.json)" };
  }

  for (const profileId of candidates) {
    const profile = store.profiles[profileId];
    if (
      !profile ||
      !acceptedProviderKeys.some((acceptedProvider) =>
        isStoredCredentialCompatibleWithAuthProvider({
          cfg: params.cfg,
          provider: acceptedProvider,
          credential: profile,
        }),
      )
    ) {
      continue;
    }
    if (profileId === profileOverride) {
      const unavailable = describeIneligibleProviderAuth({
        cfg: params.cfg,
        store,
        provider: profile.provider,
        requiredAuthProfileId: profileId,
      });
      if (unavailable) {
        if (params.requirePinnedProfile && requiredAuthProfileId) {
          return { authLabel: INELIGIBLE_PROVIDER_AUTH_LABELS[unavailable.reasonCode] };
        }
        continue;
      }
    }
    const label = isUserModelAuthProfileId(profileId)
      ? "personal account"
      : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store, profileId });
    const mode = profile.type === "api_key" ? "api-key" : profile.type;
    return { authLabel: `${mode}${label ? ` (${label})` : ""}`, authProfileId: profileId };
  }

  if (providerEntryProfileRef.kind === "profile") {
    const label = resolveAuthProfileDisplayLabel({
      cfg: params.cfg,
      store,
      profileId: providerEntryProfileRef.profileId,
    });
    const mode = providerEntryProfileRef.mode === "token" ? "token" : "api-key";
    return {
      authLabel: `${mode}${label ? ` (${label})` : ""}`,
      authProfileId: providerEntryProfileRef.profileId,
    };
  }
  if (providerEntryProfileRef.kind === "profile-incompatible") {
    return { authLabel: "unknown" };
  }

  if (
    params.codexCliCredentialsHome &&
    (providerKey === "openai" || providerKey === "codex") &&
    readCodexCliCredentialsCached({
      codexHome: params.codexCliCredentialsHome,
      ttlMs: 5_000,
      allowKeychainPrompt: false,
    })
  ) {
    return { authLabel: "oauth (codex-cli)" };
  }

  const envKey = resolveEnvApiKey(providerKey, process.env, {
    config: params.cfg,
    workspaceDir: params.workspaceDir,
  });
  if (envKey?.apiKey) {
    const mode = envKey.source.includes("OAUTH_TOKEN") ? "oauth" : "api-key";
    return { authLabel: `${mode} (${envKey.source})` };
  }

  if (
    providerKey === "codex" &&
    readCodexCliCredentialsCached({ ttlMs: 5_000, allowKeychainPrompt: false })
  ) {
    return { authLabel: "oauth (codex-cli)" };
  }
  if (providerKey === "claude-cli") {
    return { authLabel: "native (claude-cli)" };
  }

  const customKey = resolveUsableCustomProviderApiKey({
    cfg: params.cfg,
    provider: providerKey,
  });
  if (customKey) {
    return { authLabel: "api-key (models.json)" };
  }

  for (const provider of acceptedProviderKeys) {
    const unavailable = describeIneligibleProviderAuth({
      cfg: params.cfg,
      store,
      provider,
      requiredAuthProfileId,
    });
    if (unavailable) {
      return { authLabel: INELIGIBLE_PROVIDER_AUTH_LABELS[unavailable.reasonCode] };
    }
  }

  return { authLabel: "unknown" };
}
