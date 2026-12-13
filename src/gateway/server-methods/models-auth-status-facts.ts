import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  buildAuthHealthSummary,
  DEFAULT_OAUTH_WARN_MS,
  type AuthHealthSummary,
} from "../../agents/auth-health.js";
import { DEFAULT_OAUTH_REFRESH_MARGIN_MS } from "../../agents/auth-profiles/credential-state.js";
import { isExternalCliAuthProfileInScope } from "../../agents/auth-profiles/external-cli-sync.js";
import { getRuntimeAuthProfileStoreSnapshotsRevision } from "../../agents/auth-profiles/runtime-snapshots.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  listProviderEnvAuthLookupKeys,
  resolveProviderEnvAuthLookupMaps,
} from "../../agents/model-auth-env-vars.js";
import { resolveProviderEnvAuthEvidence } from "../../agents/model-auth-env.js";
import {
  isKnownEnvApiKeyMarker,
  isNonSecretApiKeyMarker,
} from "../../agents/model-auth-markers.js";
import { resolveProviderConfigSecretInput } from "../../agents/model-auth-provider-config.js";
import {
  resolveProviderEntryApiKeyProfileReference,
  resolveUsableCustomProviderApiKey,
  shouldPreferExplicitConfigApiKeyAuth,
} from "../../agents/model-auth.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import type { OpenClawConfig } from "../../config/config.js";
import { hasConfiguredSecretInput } from "../../config/types.secrets.js";
import { resolveUsageProviderId } from "../../infra/provider-usage.shared.js";
import type { UsageProviderId } from "../../infra/provider-usage.types.js";
import { NON_ENV_SECRETREF_MARKER } from "../../secrets/provider-credential-values.js";
import { getOrCreateWeakOwnerMap } from "../../shared/weak-owner-map.js";
import type { PreparedGatewayModelCatalogSnapshot } from "../server-model-catalog-auth.js";
import { resolveModelProviderCapabilities } from "./model-provider-capabilities.js";
import { resolveConfigBoundProfileIds } from "./models-auth-status-config.js";
import type { ModelAuthStatusProvider } from "./models-auth-status.types.js";

const apiKeyUsageStatusProviders = new Set<UsageProviderId>(["clawrouter", "deepseek"]);

type ModelAuthStatusFacts = ReturnType<typeof buildModelAuthStatusFacts>;
const authStatusFacts = new WeakMap<
  PreparedGatewayModelCatalogSnapshot["isCurrent"],
  Map<
    string,
    {
      profiles: AuthProfileStore["profiles"];
      config: OpenClawConfig;
      metadata: PreparedGatewayModelCatalogSnapshot["metadataSnapshot"];
      agentDir: string;
      workspaceDir: string;
      revision: number;
      facts: ModelAuthStatusFacts;
    }
  >
>();

function resolveEnvVarName(source: string): string | undefined {
  const match = /^(?:shell env|env): ([A-Z][A-Z0-9_]*)$/u.exec(source);
  return match?.[1];
}

function buildModelAuthStatusFacts(
  preparedSnapshot: PreparedGatewayModelCatalogSnapshot,
  now: number,
) {
  const { config: cfg, authStore: store, workspaceDir } = preparedSnapshot;
  // Generic auth helpers may consult provider metadata indirectly. Carry this owner's exact
  // snapshot through them so a global miss cannot rediscover plugins on the event loop.
  const authAliasLookupParams = {
    config: cfg,
    workspaceDir,
    metadataSnapshot: preparedSnapshot.metadataSnapshot,
    includeUntrustedWorkspacePlugins: false,
  };
  const lookupMaps = resolveProviderEnvAuthLookupMaps({
    ...authAliasLookupParams,
    config: cfg,
    env: process.env,
  });
  const providerIds = new Set<string>([
    ...Object.keys(cfg.models?.providers ?? {}),
    ...Object.values(cfg.auth?.profiles ?? {})
      .map((profile) => profile?.provider)
      .filter((provider): provider is string => typeof provider === "string"),
    ...listProviderEnvAuthLookupKeys(lookupMaps),
  ]);
  const apiKeys = new Map<string, ModelAuthStatusProvider["apiKey"]>();
  const explicitConfigApiKeyProviders = new Set<string>();
  for (const rawProvider of providerIds) {
    const provider = normalizeProviderId(rawProvider);
    if (!provider) {
      continue;
    }
    const { providerConfig, ref } = resolveProviderConfigSecretInput(cfg, provider);
    if (hasConfiguredSecretInput(providerConfig?.apiKey, cfg.secrets?.defaults)) {
      const profileReference = resolveProviderEntryApiKeyProfileReference({
        cfg,
        authAliasLookupParams,
        provider,
        store,
      });
      if (profileReference.kind !== "profile" && profileReference.kind !== "profile-incompatible") {
        if (ref && ref.source !== "env") {
          apiKeys.set(provider, { source: "config" });
          continue;
        }
        const available = resolveUsableCustomProviderApiKey({ cfg, provider, env: process.env });
        if (available) {
          const rawKey =
            typeof providerConfig?.apiKey === "string" ? providerConfig.apiKey.trim() : "";
          if (rawKey && isNonSecretApiKeyMarker(rawKey, { includeEnvVarName: false })) {
            continue;
          }
          const envVar =
            ref?.source === "env"
              ? ref.id
              : profileReference.kind === "marker" && isKnownEnvApiKeyMarker(rawKey)
                ? rawKey
                : resolveEnvVarName(available.source);
          apiKeys.set(provider, envVar ? { source: "env", envVar } : { source: "config" });
          if (shouldPreferExplicitConfigApiKeyAuth(cfg, provider)) {
            explicitConfigApiKeyProviders.add(provider);
          }
          continue;
        }
      }
    }
    const envEvidence = resolveProviderEnvAuthEvidence(provider, process.env, {
      aliasMap: lookupMaps.aliasMap,
      candidateMap: lookupMaps.envCandidateMap,
      authEvidenceMap: lookupMaps.authEvidenceMap,
    });
    if (envEvidence?.mode === "api-key") {
      const envVar = resolveEnvVarName(envEvidence.source);
      apiKeys.set(provider, { source: "env", ...(envVar ? { envVar } : {}) });
    }
  }
  const statusProviderIds = new Set<string>();
  const expectsOAuth = new Set<string>();
  const includeConfiguredAuthProvider = (provider: string, mode: string | undefined) => {
    if (apiKeys.has(provider)) {
      return;
    }
    statusProviderIds.add(provider);
    if (mode === "oauth") {
      expectsOAuth.add(provider);
    }
  };
  for (const [id, provider] of Object.entries(cfg.models?.providers ?? {})) {
    const normalized = normalizeProviderId(id);
    if (!normalized) {
      continue;
    }
    const rawKey = typeof provider?.apiKey === "string" ? provider.apiKey.trim() : "";
    const hasApiKey =
      hasConfiguredSecretInput(provider?.apiKey, cfg.secrets?.defaults) &&
      (rawKey === NON_ENV_SECRETREF_MARKER ||
        !isNonSecretApiKeyMarker(rawKey, { includeEnvVarName: false }));
    const mode = provider?.auth;
    if (mode !== "oauth" && mode !== "token" && !hasApiKey) {
      continue;
    }
    includeConfiguredAuthProvider(normalized, mode);
  }
  // auth.profiles opt in via `mode: oauth | token`; API-key profiles have no lifecycle.
  for (const profile of Object.values(cfg.auth?.profiles ?? {})) {
    const provider = profile?.provider;
    const mode = profile?.mode;
    if (
      typeof provider !== "string" ||
      provider.length === 0 ||
      (mode !== "oauth" && mode !== "token")
    ) {
      continue;
    }
    const normalized = normalizeProviderId(provider);
    if (!normalized) {
      continue;
    }
    includeConfiguredAuthProvider(normalized, mode);
  }
  for (const provider of apiKeys.keys()) {
    statusProviderIds.add(provider);
  }
  for (const profile of Object.values(store.profiles)) {
    const provider = normalizeProviderId(profile.provider);
    if (provider) {
      statusProviderIds.add(provider);
    }
  }
  const readAuthHealth = (
    oauthRefreshConfigured: PreparedGatewayModelCatalogSnapshot["oauthRefreshConfigured"],
  ): AuthHealthSummary =>
    buildAuthHealthSummary({
      store,
      cfg,
      oauthRefreshConfigured,
      providers: statusProviderIds.size > 0 ? [...statusProviderIds] : undefined,
      authAliasLookupParams,
    });
  const authHealth = readAuthHealth(preparedSnapshot.oauthRefreshConfigured);
  // File-backed bootstrap can change without a Gateway publication. Its reader owns freshness.
  const readsExternalAuth = authHealth.profiles.some(
    (profile) =>
      profile.type === "oauth" &&
      isExternalCliAuthProfileInScope({ store, profileId: profile.profileId }),
  );

  // Usage queries usually need refreshable credentials. Keep API-key status
  // enrichment explicit so static auth providers are not polled by default.
  const usageProviderIds = [
    ...new Set(
      authHealth.profiles.flatMap((profile) => {
        const provider = resolveUsageProviderId(profile.provider, { credentialType: profile.type });
        return provider &&
          (profile.type === "oauth" ||
            profile.type === "token" ||
            apiKeyUsageStatusProviders.has(provider))
          ? [provider]
          : [];
      }),
    ),
  ];

  const externalProfileIds = new Set(store.runtimeExternalProfileIds ?? []);
  const logoutProfileIds = new Set(
    Object.entries(store.profiles)
      .filter(
        ([profileId, profile]) =>
          !externalProfileIds.has(profileId) && (profile.type !== "api_key" || !profile.keyRef),
      )
      .map(([profileId]) => profileId),
  );
  const configBoundProfileIds = resolveConfigBoundProfileIds(cfg, store, authAliasLookupParams);
  // Priority mutations cover the whole auth owner, including profiles under aliases.
  // Every alias must advertise that same lock while profile source/logout stays individual.
  const configBoundAuthProviders = new Set(
    Object.entries(store.profiles)
      .filter(([profileId]) => configBoundProfileIds.has(profileId))
      .map(([, profile]) =>
        resolveProviderIdForAuth(profile.provider, {
          ...authAliasLookupParams,
          storedCredential: true,
        }),
      ),
  );
  const providerCapabilities = resolveModelProviderCapabilities({
    config: cfg,
    workspaceDir,
    metadataSnapshot: preparedSnapshot.metadataSnapshot,
  }).capabilities;
  // Credential warning/expiry boundaries are semantic invalidations, not a polling TTL.
  let refreshAt = Infinity;
  for (const profile of authHealth.profiles) {
    if (profile.expiresAt === undefined) {
      continue;
    }
    for (const margin of [DEFAULT_OAUTH_WARN_MS, DEFAULT_OAUTH_REFRESH_MARGIN_MS, 0]) {
      const at = profile.expiresAt - margin;
      if (at > now) {
        refreshAt = Math.min(refreshAt, at);
      }
    }
  }
  return {
    authAliasLookupParams,
    apiKeys,
    explicitConfigApiKeyProviders,
    expectsOAuth,
    authHealth,
    readAuthHealth: readsExternalAuth ? readAuthHealth : undefined,
    usageProviderIds,
    externalProfileIds,
    logoutProfileIds,
    configBoundProfileIds,
    configBoundAuthProviders,
    providerCapabilities,
    refreshAt,
  };
}

export function readModelAuthStatusFacts(
  snapshot: PreparedGatewayModelCatalogSnapshot,
  refresh: boolean,
  now: number,
) {
  const agents = getOrCreateWeakOwnerMap(authStatusFacts, snapshot.isCurrent);
  const revision = getRuntimeAuthProfileStoreSnapshotsRevision();
  const cached = agents.get(snapshot.agentId);
  if (
    !refresh &&
    cached &&
    cached.revision === revision &&
    cached.profiles === snapshot.authStore.profiles &&
    cached.config === snapshot.config &&
    cached.metadata === snapshot.metadataSnapshot &&
    cached.agentDir === snapshot.agentDir &&
    cached.workspaceDir === snapshot.workspaceDir &&
    now < cached.facts.refreshAt
  ) {
    return cached.facts.readAuthHealth
      ? {
          ...cached.facts,
          authHealth: cached.facts.readAuthHealth(snapshot.oauthRefreshConfigured),
        }
      : cached.facts;
  }
  // Preparation is synchronous after acquiring the published owner: concurrent connections
  // reuse this result before another request can begin the same computation.
  const facts = buildModelAuthStatusFacts(snapshot, now);
  agents.set(snapshot.agentId, {
    profiles: snapshot.authStore.profiles,
    config: snapshot.config,
    metadata: snapshot.metadataSnapshot,
    agentDir: snapshot.agentDir,
    workspaceDir: snapshot.workspaceDir,
    revision,
    facts,
  });
  return facts;
}
