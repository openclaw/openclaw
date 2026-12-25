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
  return resolveModelAuthLabelFromStore(params, store);
}

export async function resolveModelAuthLabelAsync(
  params: ModelAuthLabelParams,
): Promise<string | undefined> {
  if (!params.provider?.trim()) {
    return undefined;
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
  return resolveModelAuthLabelFromStore(params, store);
}

function resolveModelAuthLabelFromStore(
  params: ModelAuthLabelParams,
  store: AuthProfileStore,
): string | undefined {
  const resolvedProvider = params.provider?.trim();
  if (!resolvedProvider) {
    return undefined;
  }

  const providerKey = normalizeProviderId(resolvedProvider);
  const profileOverride = params.sessionEntry?.authProfileOverride?.trim();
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
    resolveCollapsedSessionAuthPinSource(params.sessionEntry) !== "user" &&
    providerEntryProfileRef.kind === "literal" &&
    shouldPreferExplicitConfigApiKeyAuth(params.cfg, providerKey)
  ) {
    return "api-key (models.json)";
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
    const label = isUserModelAuthProfileId(profileId)
      ? "personal account"
      : resolveAuthProfileDisplayLabel({ cfg: params.cfg, store, profileId });
    if (
      profileId === profileOverride &&
      describeIneligibleProviderAuth({
        cfg: params.cfg,
        store,
        provider: profile.provider,
        requiredAuthProfileId: profileId,
      })
    ) {
      continue;
    }
    const mode = profile.type === "api_key" ? "api-key" : profile.type;
    return `${mode}${label ? ` (${label})` : ""}`;
  }

  if (providerEntryProfileRef.kind === "profile") {
    const label = resolveAuthProfileDisplayLabel({
      cfg: params.cfg,
      store,
      profileId: providerEntryProfileRef.profileId,
    });
    const mode = providerEntryProfileRef.mode === "token" ? "token" : "api-key";
    return `${mode}${label ? ` (${label})` : ""}`;
  }
  if (providerEntryProfileRef.kind === "profile-incompatible") {
    return "unknown";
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
    return "oauth (codex-cli)";
  }

  const envKey = resolveEnvApiKey(providerKey, process.env, {
    config: params.cfg,
    workspaceDir: params.workspaceDir,
  });
  if (envKey?.apiKey) {
    const mode = envKey.source.includes("OAUTH_TOKEN") ? "oauth" : "api-key";
    return `${mode} (${envKey.source})`;
  }

  if (
    providerKey === "codex" &&
    readCodexCliCredentialsCached({ ttlMs: 5_000, allowKeychainPrompt: false })
  ) {
    return "oauth (codex-cli)";
  }
  if (providerKey === "claude-cli") {
    return "native (claude-cli)";
  }

  const customKey = resolveUsableCustomProviderApiKey({
    cfg: params.cfg,
    provider: providerKey,
  });
  if (customKey) {
    return `api-key (models.json)`;
  }

  for (const provider of acceptedProviderKeys) {
    const unavailable = describeIneligibleProviderAuth({
      cfg: params.cfg,
      store,
      provider,
      requiredAuthProfileId:
        resolveCollapsedSessionAuthPinSource(params.sessionEntry) === "user"
          ? profileOverride
          : undefined,
    });
    if (unavailable) {
      return INELIGIBLE_PROVIDER_AUTH_LABELS[unavailable.reasonCode];
    }
  }

  return "unknown";
}
