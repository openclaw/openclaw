import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { resolveConfigSecretRef } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveProviderSyntheticAuthWithPlugin } from "../plugins/provider-runtime.js";
import { resolveNonEnvSecretRefApiKeyMarker } from "../secrets/provider-credential-values.js";
import { secretRefKey } from "../secrets/ref-contract.js";
import { SecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import { appendConfigPathSegment } from "../shared/dot-path.js";
import { isOAuthRefreshFence } from "./auth-profiles/oauth-refresh-marker.js";
import { resolveAuthProfileEligibility, resolveAuthProfileOrder } from "./auth-profiles/order.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveProviderEnvAuthLookupMaps } from "./model-auth-env-vars.js";
import {
  isKnownEnvApiKeyMarker,
  isNonSecretApiKeyMarker,
  resolveOAuthApiKeyMarker,
} from "./model-auth-markers.js";
import { createMediaEndpointProfileFilter } from "./model-auth-media-endpoint.js";
import {
  resolveProviderConfigSecretInput,
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";
import { resolveDirectProviderCredentialMode } from "./model-auth-runtime-shared.js";
import {
  resolveApiKeyFromCredential,
  resolveApiKeyFromProfiles,
  resolveEnvApiKeyVarName,
  toDiscoveryApiKey,
  type ProviderApiKeyResolver,
  type ProviderAuthResolver,
} from "./models-config.providers.secret-helpers.js";
import type { AuthStorageData } from "./sessions/index.js";

export type {
  ProviderApiKeyResolver,
  ProviderAuthResolver,
  ProviderConfig,
  SecretDefaults,
} from "./models-config.providers.secret-helpers.js";

export {
  normalizeApiKeyConfig,
  resolveMissingProviderApiKey,
} from "./models-config.providers.secret-helpers.js";

type ProviderAuthLookupCaches = ReturnType<typeof resolveProviderEnvAuthLookupMaps>;
type CatalogAuth = {
  apiKey: string;
  discoveryApiKey?: string;
  mode: "api_key" | "oauth" | "token";
  source?: "env" | "profile" | "none";
  profileId?: string;
};

function resolveCatalogProviderEntryAuth(params: {
  provider: string;
  config?: OpenClawConfig;
  sourceConfigForSecrets?: OpenClawConfig;
  authStore: AuthProfileStore;
  env: NodeJS.ProcessEnv;
}): CatalogAuth | undefined {
  const input = resolveProviderConfigSecretInput(
    params.config,
    params.provider,
    params.sourceConfigForSecrets,
  );
  if (input.ref || typeof input.providerConfig?.apiKey !== "string") {
    return undefined;
  }
  const store = params.authStore;
  const reference = resolveProviderEntryApiKeyProfileReference({
    cfg: params.config,
    sourceConfig: params.sourceConfigForSecrets,
    provider: params.provider,
    store,
  });
  if (reference.kind === "profile-incompatible") {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" references an incompatible auth profile.`,
    );
  }
  if (reference.kind !== "profile") {
    return undefined;
  }
  if (
    !resolveAuthProfileEligibility({
      cfg: params.config,
      store,
      provider: reference.credential.provider,
      profileId: reference.profileId,
      authAliasLookupParams: { config: params.config, env: params.env },
    }).eligible
  ) {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" matched an unusable stored profile.`,
    );
  }
  const resolved = resolveApiKeyFromCredential(reference.credential, params.env);
  if (!resolved) {
    throw new Error(
      `Per-entry apiKey "${reference.profileId}" for provider "${params.provider}" matched a stored profile but failed to resolve.`,
    );
  }
  return {
    apiKey: resolved.apiKey,
    discoveryApiKey: resolved.discoveryApiKey,
    mode: reference.credential.type === "token" ? "token" : "api_key",
    source: "profile",
    profileId: reference.profileId,
  };
}

function resolveCatalogAuthProfileOrder(params: {
  config?: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  provider: string;
  store: AuthProfileStore;
  acceptsProfile: ReturnType<typeof createMediaEndpointProfileFilter>;
  selectedProfileId?: string;
}): string[] {
  return resolveAuthProfileOrder({
    cfg: params.config,
    provider: params.provider,
    store: params.store,
    authAliasLookupParams: {
      config: params.config,
      env: params.env,
    },
    candidateFilter: (profileId) =>
      params.acceptsProfile({
        provider: params.provider,
        profileId,
        profile: params.store.profiles[profileId],
        boundProfileId: params.selectedProfileId,
      }),
    cooldownScope: "all-models",
    readinessMode: "read-only",
  });
}

function resolveCatalogDirectAuthMode(
  config: OpenClawConfig | undefined,
  provider: string,
): NonNullable<ReturnType<ProviderApiKeyResolver>["mode"]> {
  const mode = resolveDirectProviderCredentialMode({
    cfg: config,
    provider,
    inferredMode: "api-key",
  });
  return mode === "oauth" || mode === "token" ? mode : "api_key";
}

export function createProviderApiKeyResolverFromPreparedCredentials(
  env: NodeJS.ProcessEnv,
  credentials: Readonly<AuthStorageData>,
  config?: OpenClawConfig,
  workspaceDir?: string,
  selectedProfileIds?: ReadonlyMap<string, string>,
  agentId?: string,
): ProviderApiKeyResolver {
  const resolveConfiguredOrEnvironment = createProviderApiKeyResolver(
    env,
    { version: 1, profiles: {} },
    config,
    undefined,
    workspaceDir,
    env,
    agentId,
  );
  const acceptsProfile = createMediaEndpointProfileFilter({ config, env, workspaceDir, agentId });
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider: string) => {
    const authProvider = resolveProviderIdForAuthFromCaches(provider, getLookupCaches());
    const credential = credentials[authProvider];
    const profileId = selectedProfileIds?.get(authProvider);
    const configured = resolveProviderConfigSecretInput(config, provider);
    if (
      !credential ||
      (profileId &&
        !acceptsProfile({
          provider,
          profileId,
          profile: credential,
          boundProfileId:
            !configured.ref && configured.providerConfig?.apiKey === profileId
              ? profileId
              : undefined,
        }))
    ) {
      return resolveConfiguredOrEnvironment(provider);
    }
    if (credential.type === "oauth") {
      if (isOAuthRefreshFence(credential)) {
        return resolveConfiguredOrEnvironment(provider);
      }
      return {
        apiKey: resolveOAuthApiKeyMarker(authProvider),
        discoveryApiKey: toDiscoveryApiKey(credential.access),
        ...(profileId ? { profileId } : {}),
        mode: "oauth",
      };
    }
    const apiKey = credential.type === "token" ? credential.token : credential.key;
    if (
      !apiKey.trim() ||
      (credential.type === "token" &&
        credential.expires !== undefined &&
        Date.now() >= credential.expires)
    ) {
      return resolveConfiguredOrEnvironment(provider);
    }
    return {
      apiKey,
      discoveryApiKey: toDiscoveryApiKey(apiKey),
      ...(profileId ? { profileId } : {}),
      mode: credential.type,
    };
  };
}

function createProviderAuthLookupCaches(
  env: NodeJS.ProcessEnv,
  config?: OpenClawConfig,
): () => ProviderAuthLookupCaches {
  let caches: ProviderAuthLookupCaches | undefined;
  return () => (caches ??= resolveProviderEnvAuthLookupMaps({ config, env }));
}

function resolveProviderIdForAuthFromCaches(
  provider: string,
  caches: ProviderAuthLookupCaches,
): string {
  const normalized = normalizeProviderId(provider);
  if (!normalized) {
    return normalized;
  }
  return caches.aliasMap[normalized] ?? normalized;
}

export function createProviderApiKeyResolver(
  env: NodeJS.ProcessEnv,
  authStore: AuthProfileStore,
  config?: OpenClawConfig,
  sourceConfigForSecrets?: OpenClawConfig,
  workspaceDir?: string,
  syntheticAuthEnv = env,
  agentId?: string,
): ProviderApiKeyResolver {
  const acceptsProfile = createMediaEndpointProfileFilter({ config, env, workspaceDir, agentId });
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider: string) => {
    const lookupCaches = getLookupCaches();
    const authProvider = resolveProviderIdForAuthFromCaches(provider, lookupCaches);
    const direct = resolveDirectCatalogAuth({
      provider: authProvider,
      config,
      env,
      lookupCaches,
      sourceConfigForSecrets,
      workspaceDir,
      syntheticAuthEnv,
      authStore,
    });
    if (direct?.apiKey) {
      return {
        apiKey: direct.apiKey,
        discoveryApiKey: direct.discoveryApiKey,
        mode: direct.mode,
        ...(direct.profileId ? { profileId: direct.profileId } : {}),
      };
    }
    const fromProfiles = resolveApiKeyFromProfiles({
      provider: authProvider,
      store: authStore,
      env,
      profileIds: resolveCatalogAuthProfileOrder({
        config,
        env,
        provider,
        store: authStore,
        acceptsProfile,
      }),
    });
    return fromProfiles?.apiKey
      ? {
          apiKey: fromProfiles.apiKey,
          discoveryApiKey: fromProfiles.discoveryApiKey,
          profileId: fromProfiles.profileId,
          mode: fromProfiles.mode,
        }
      : { apiKey: undefined, discoveryApiKey: undefined };
  };
}

export function createProviderAuthResolver(
  env: NodeJS.ProcessEnv,
  authStore: AuthProfileStore,
  config?: OpenClawConfig,
  sourceConfigForSecrets?: OpenClawConfig,
  workspaceDir?: string,
  syntheticAuthEnv = env,
  agentId?: string,
  selectedProfileId?: string,
): ProviderAuthResolver {
  const acceptsProfile = createMediaEndpointProfileFilter({ config, env, workspaceDir, agentId });
  const getLookupCaches = createProviderAuthLookupCaches(env, config);
  return (provider, options) => {
    const lookupCaches = getLookupCaches();
    const authProvider = resolveProviderIdForAuthFromCaches(provider, lookupCaches);
    const binding = resolveCatalogProviderEntryAuth({
      provider: authProvider,
      config,
      sourceConfigForSecrets,
      authStore,
      env,
    });
    if (binding) {
      return options?.excludeProfileIds?.includes(binding.profileId ?? "")
        ? { apiKey: undefined, mode: "none", source: "none" }
        : { ...binding, source: "profile" };
    }
    const configured = resolveProviderConfigSecretInput(
      config,
      authProvider,
      sourceConfigForSecrets,
    );
    if (
      configured.ref ||
      (typeof configured.providerConfig?.apiKey === "string" &&
        isKnownEnvApiKeyMarker(configured.providerConfig.apiKey)) ||
      shouldPreferExplicitConfigApiKeyAuth(config, authProvider)
    ) {
      const direct = resolveConfigBackedProviderAuth({
        provider: authProvider,
        config,
        sourceConfigForSecrets,
        authStore,
        env,
        workspaceDir,
        syntheticAuthEnv,
      });
      return direct
        ? { ...direct, source: direct.source ?? "none" }
        : { apiKey: undefined, mode: "none", source: "none" };
    }
    const excludedProfileIds = new Set(options?.excludeProfileIds);
    const ids = resolveCatalogAuthProfileOrder({
      config,
      env,
      provider,
      store: authStore,
      acceptsProfile,
      selectedProfileId,
    });
    for (const id of ids) {
      if (excludedProfileIds.has(id)) {
        continue;
      }
      const cred = authStore.profiles[id];
      if (!cred) {
        continue;
      }
      if (cred.type === "oauth") {
        if (isOAuthRefreshFence(cred)) {
          continue;
        }
        return {
          apiKey: options?.oauthMarker,
          discoveryApiKey: toDiscoveryApiKey(cred.access),
          mode: "oauth",
          ...(cred.authFlow ? { authFlow: cred.authFlow } : {}),
          source: "profile",
          profileId: id,
        };
      }
      const resolved = resolveApiKeyFromCredential(cred, env);
      if (!resolved) {
        continue;
      }
      return {
        apiKey: resolved.apiKey,
        discoveryApiKey: resolved.discoveryApiKey,
        mode: cred.type,
        source: "profile" as const,
        profileId: id,
      };
    }

    return (
      resolveDirectCatalogAuth({
        provider: authProvider,
        config,
        env,
        lookupCaches,
        sourceConfigForSecrets,
        workspaceDir,
        syntheticAuthEnv,
        authStore,
      }) ?? { apiKey: undefined, discoveryApiKey: undefined, mode: "none", source: "none" }
    );
  };
}

function resolveDirectCatalogAuth(
  params: Parameters<typeof resolveConfigBackedProviderAuth>[0] & {
    env: NodeJS.ProcessEnv;
    lookupCaches: ProviderAuthLookupCaches;
  },
) {
  const envVar = resolveEnvApiKeyVarName(params.provider, params.env, {
    aliasMap: params.lookupCaches.aliasMap,
    candidateMap: params.lookupCaches.envCandidateMap,
    authEvidenceMap: params.lookupCaches.authEvidenceMap,
  });
  const auth: CatalogAuth | undefined = envVar
    ? {
        apiKey: envVar,
        discoveryApiKey: toDiscoveryApiKey(params.env[envVar]),
        mode: resolveCatalogDirectAuthMode(params.config, params.provider),
      }
    : resolveConfigBackedProviderAuth(params);
  return auth
    ? {
        apiKey: auth.apiKey,
        discoveryApiKey: auth.discoveryApiKey,
        mode: auth.mode,
        source: envVar ? ("env" as const) : (auth.source ?? "none"),
        ...(auth.profileId ? { profileId: auth.profileId } : {}),
      }
    : undefined;
}

function resolveConfigBackedProviderAuth(params: {
  provider: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  sourceConfigForSecrets?: OpenClawConfig;
  workspaceDir?: string;
  syntheticAuthEnv?: NodeJS.ProcessEnv;
  authStore: AuthProfileStore;
}): CatalogAuth | undefined {
  const authProvider = params.provider;
  const mode = resolveCatalogDirectAuthMode(params.config, authProvider);
  const apiKeyPath = `${appendConfigPathSegment("models.providers", authProvider)}.apiKey`;
  const sourceRef = resolveConfigSecretRef({
    config: params.sourceConfigForSecrets,
    path: apiKeyPath,
    value: params.sourceConfigForSecrets?.models?.providers?.[authProvider]?.apiKey,
    defaults: params.sourceConfigForSecrets?.secrets?.defaults,
  });
  if (sourceRef && sourceRef.source !== "env") {
    const discoveryApiKey = params.config?.models?.providers?.[authProvider]?.apiKey;
    if (typeof discoveryApiKey !== "string" || !discoveryApiKey.trim()) {
      throw new SecretSurfaceUnavailableError({
        ownerKind: "provider",
        ownerId: authProvider,
        state: "unavailable",
        paths: [apiKeyPath],
        refKeys: [secretRefKey(sourceRef)],
        reason: "secret reference was not materialized by the active runtime",
      });
    }
    return {
      apiKey: resolveNonEnvSecretRefApiKeyMarker(sourceRef.source),
      discoveryApiKey,
      mode,
    };
  }
  const binding = resolveCatalogProviderEntryAuth({
    ...params,
    env: params.env ?? process.env,
  });
  if (binding) {
    return binding;
  }
  const synthetic = resolveProviderSyntheticAuthWithPlugin({
    provider: authProvider,
    config: params.config,
    env: params.syntheticAuthEnv ?? params.env,
    workspaceDir: params.workspaceDir,
    context: {
      config: params.config,
      provider: authProvider,
      providerConfig: params.config?.models?.providers?.[authProvider],
    },
  });
  const apiKey = synthetic?.apiKey?.trim();
  if (apiKey) {
    return {
      apiKey: isNonSecretApiKeyMarker(apiKey) ? apiKey : resolveNonEnvSecretRefApiKeyMarker("file"),
      discoveryApiKey: toDiscoveryApiKey(apiKey),
      mode,
    };
  }

  const configuredProvider = params.config?.models?.providers?.[authProvider];
  const configuredProviderApiKey = configuredProvider?.apiKey;
  const configuredApiKeyRef = resolveConfigSecretRef({
    config: params.config,
    path: apiKeyPath,
    value: configuredProviderApiKey,
    defaults: params.config?.secrets?.defaults,
  });
  if (configuredApiKeyRef && configuredApiKeyRef.source !== "env") {
    return {
      apiKey: resolveNonEnvSecretRefApiKeyMarker(configuredApiKeyRef.source),
      mode,
    };
  }
  const configuredApiKey =
    configuredApiKeyRef?.id.trim() ??
    (typeof configuredProviderApiKey === "string" ? configuredProviderApiKey.trim() : undefined);
  if (configuredApiKey === undefined || (!configuredApiKeyRef && !configuredApiKey)) {
    return undefined;
  }
  const discoveryValue =
    configuredApiKeyRef || isKnownEnvApiKeyMarker(configuredApiKey)
      ? params.env?.[configuredApiKey]?.trim()
      : configuredApiKey;
  if (!discoveryValue) {
    return undefined;
  }
  return {
    apiKey: configuredApiKey,
    discoveryApiKey: toDiscoveryApiKey(discoveryValue),
    mode,
  };
}
