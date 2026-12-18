import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import type {
  ProviderCatalogOutcome,
  ProviderCatalogResult,
} from "../plugins/provider-catalog.types.js";
import {
  isProviderCatalogSourceAllowed,
  resolveConfiguredProviderCatalogBaseUrl,
} from "../plugins/provider-config-owner.js";
import {
  normalizePluginDiscoveryResult,
  type runProviderCatalog,
} from "../plugins/provider-discovery.js";
import { matchesProviderPluginRef } from "../plugins/provider-registry-shared.js";
import type { ProviderPlugin } from "../plugins/types.js";
import { isTrustedSecretSurfaceUnavailableError } from "../secrets/runtime-degraded-state.js";
import {
  withCurrentReadAuthority,
  type CurrentReadAuthority,
} from "../shared/current-read-authority.js";
import { resolveRegisteredAgentIdForDir } from "./agent-dir-registry.js";
import { buildOAuthRefreshFailureLoginCommand } from "./auth-profiles/oauth-refresh-failure.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { ProviderDiscoveryScope } from "./models-config.providers.discovery-scope.js";
import type {
  ProviderAuthResolver,
  ProviderConfig,
} from "./models-config.providers.secret-helpers.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import { resolveProviderIdForAuth } from "./provider-auth-aliases.js";

const log = createSubsystemLogger("agents/model-providers");

type CatalogContext = {
  config?: OpenClawConfig;
  discoveryAuthConfig?: OpenClawConfig;
  explicitProviders?: Record<string, ProviderConfig> | null;
};

export function buildPluginCatalogConfig(
  ctx: CatalogContext,
  provider: ProviderPlugin,
): OpenClawConfig {
  const providers = { ...ctx.config?.models?.providers, ...ctx.explicitProviders };
  if (Object.keys(providers).length === 0) {
    return ctx.config ?? {};
  }
  for (const [providerId, source] of Object.entries(providers)) {
    const runtime = findNormalizedProviderValue(
      ctx.discoveryAuthConfig?.models?.providers,
      providerId,
    );
    if (runtime && matchesProviderPluginRef(provider, providerId)) {
      providers[providerId] = { ...source, headers: runtime.headers, request: runtime.request };
    }
  }
  return {
    ...ctx.config,
    models: {
      ...ctx.config?.models,
      providers,
    },
  };
}

function catalogPreparesOAuth(provider: ProviderPlugin, providerIds?: readonly string[]) {
  return (
    provider.auth.some((method) => method.kind === "oauth" || method.kind === "device_code") &&
    (providerIds === undefined || providerIds.some((id) => matchesProviderPluginRef(provider, id)))
  );
}

export async function listCatalogOAuthRuntimeOwners(params: {
  providers: readonly ProviderPlugin[];
  providerIds: readonly string[];
  discoveryScope: ProviderDiscoveryScope;
  registered: ReadonlySet<string>;
  config: OpenClawConfig;
  manifests: PluginMetadataSnapshot["byPluginId"];
  authStore: AuthProfileStore;
  resolveProviderAuth: ProviderAuthResolver;
}) {
  const { selectExpiringCatalogOAuthProfile } =
    await import("./models-config.providers.discovery-auth.runtime.js");
  return params.providers.flatMap((provider) => {
    if (!provider.pluginId || params.registered.has(provider.pluginId) || !provider.catalog) {
      return [];
    }
    const plugin = params.manifests.get(provider.pluginId);
    const ownerRefs = params.discoveryScope.get(provider.pluginId);
    const eligibleRefs = params.providerIds.filter(
      (ref) =>
        ownerRefs?.includes(normalizeProviderId(ref)) &&
        isProviderCatalogSourceAllowed({
          provider: ref,
          config: params.config,
          plugin,
          sourceBaseUrl: resolveConfiguredProviderCatalogBaseUrl(params.config, ref),
        }),
    );
    return catalogPreparesOAuth(provider, eligibleRefs) &&
      selectExpiringCatalogOAuthProfile(params.authStore, params.resolveProviderAuth, provider.id)
      ? [provider.pluginId]
      : [];
  });
}

export async function prepareProviderCatalogRun(
  params: Parameters<typeof runProviderCatalog>[0] & {
    agentDir: string;
    authStore: AuthProfileStore;
    selectedProfileId?: string;
    isActive: () => boolean;
    timeoutMs?: number | null;
    preparationAuthority?: CurrentReadAuthority;
  },
): Promise<
  Parameters<typeof runProviderCatalog>[0] & {
    timeoutMs?: number | null;
    finalizeCatalogResult?: (result: ProviderCatalogResult) => ProviderCatalogResult;
  }
> {
  const { authStore, selectedProfileId, isActive, preparationAuthority, ...catalogParams } = params;
  const agentId = resolveRegisteredAgentIdForDir(params.agentDir, params.env);
  const resolveMediaProfileExclusions =
    !selectedProfileId && params.config.tools?.media?.models?.some((entry) => entry.profile)
      ? await withCurrentReadAuthority(preparationAuthority, async () => {
          const { createMediaEndpointProfileResolver } =
            await import("./media-endpoint-profiles.js");
          return createMediaEndpointProfileResolver({
            cfg: params.config,
            store: authStore,
            agentId,
            workspaceDir: params.workspaceDir,
            env: params.env,
          });
        })
      : undefined;
  const excludedProfiles = (provider: string, baseUrl?: string) => {
    const route = findNormalizedProviderValue(params.config.models?.providers, provider);
    return (
      resolveMediaProfileExclusions?.({
        provider,
        api: route?.api,
        baseUrl: route?.baseUrl,
        resolvedBaseUrl: baseUrl,
      }) ?? []
    );
  };
  const failedProfileIds = new Set<string>();
  let resolveCatalogAuth: typeof params.resolveProviderAuth = (providerId, options) => {
    const provider = providerId?.trim() || params.provider.id;
    return params.resolveProviderAuth(provider, {
      ...options,
      excludeProfileIds: [
        ...(options?.excludeProfileIds ?? []),
        ...excludedProfiles(provider, options?.baseUrl),
      ],
    });
  };
  catalogParams.resolveProviderApiKey = (providerId, options) => {
    const provider = providerId?.trim() || params.provider.id;
    return params.resolveProviderApiKey(provider, {
      ...options,
      excludeProfileIds: [
        ...(options?.excludeProfileIds ?? []),
        ...excludedProfiles(provider, options?.baseUrl),
        ...failedProfileIds,
      ],
    });
  };
  catalogParams.resolveRuntimeProviderAuth = async (providerId, options) => {
    const provider = providerId?.trim() || params.provider.id;
    if (selectedProfileId && options?.profileId && options.profileId !== selectedProfileId) {
      return undefined;
    }
    const auth = resolveCatalogAuth(provider, options);
    if (auth.preparationFailed) {
      return undefined;
    }
    const excluded = new Set([
      ...(options?.excludeProfileIds ?? []),
      ...excludedProfiles(provider, options?.baseUrl),
      ...failedProfileIds,
    ]);
    const profileId = selectedProfileId ?? options?.profileId ?? auth.profileId;
    if (profileId && excluded.has(profileId)) {
      return undefined;
    }
    let store = authStore;
    if (excluded.size) {
      const [{ cloneAuthProfileStore }, { resolveProviderEntryApiKeyProfileReference }] =
        await Promise.all([
          import("./auth-profiles/clone.js"),
          import("./model-auth-provider-config.js"),
        ]);
      const binding = resolveProviderEntryApiKeyProfileReference({
        cfg: params.config,
        provider,
        store: authStore,
      });
      if ("profileId" in binding && excluded.has(binding.profileId)) {
        return undefined;
      }
      store = cloneAuthProfileStore(authStore);
      for (const id of excluded) {
        delete store.profiles[id];
      }
    }
    const { resolveApiKeyForProviderCore } = await import("./model-auth-provider.js");
    return withCurrentReadAuthority(preparationAuthority, () =>
      resolveApiKeyForProviderCore({
        provider,
        cfg: params.config,
        store,
        agentDir: params.agentDir,
        workspaceDir: params.workspaceDir,
        ...(profileId ? { profileId, lockedProfile: true } : {}),
      }),
    );
  };
  if (!catalogPreparesOAuth(params.provider, params.providerIds)) {
    return { ...catalogParams, resolveProviderAuth: resolveCatalogAuth };
  }
  const { prepareProviderCatalogOAuthAuth } =
    await import("./models-config.providers.discovery-auth.runtime.js");
  const reportedOutcomes: ProviderCatalogOutcome[] = [];
  const { resolveProviderAuth, failures } = await withCurrentReadAuthority(
    preparationAuthority,
    () =>
      prepareProviderCatalogOAuthAuth(
        {
          agentDir: params.agentDir,
          authStore,
          env: params.env,
          provider: params.provider.id,
          resolveProviderAuth: resolveCatalogAuth,
          isActive,
          onPreparationFailure: (profileIds) => {
            for (const profileId of profileIds) {
              failedProfileIds.add(profileId);
            }
          },
        },
        params.config,
      ),
  );
  await withCurrentReadAuthority(preparationAuthority, () => {});
  resolveCatalogAuth = resolveProviderAuth;
  return {
    ...catalogParams,
    reportCatalogOutcome: (outcome) => {
      reportedOutcomes.push({ ...outcome });
      params.reportCatalogOutcome?.(outcome);
    },
    resolveProviderAuth,
    finalizeCatalogResult: (result) => {
      if (failedProfileIds.size === 0 && failures.length === 0) {
        return result;
      }
      const providers = normalizePluginDiscoveryResult({ provider: params.provider, result });
      const origins = [
        ...new Set(
          Object.values(providers).flatMap(({ baseUrl }) => {
            const origin = URL.parse(baseUrl)?.origin;
            return origin ? [origin] : [];
          }),
        ),
      ];
      const destination = origins.length
        ? `the live catalog returned ${origins.join(", ")}`
        : "no live provider catalog was returned";
      for (const failure of failures) {
        const login = buildOAuthRefreshFailureLoginCommand(params.provider.id, {
          profileId: failure.profileId,
          agentId,
        });
        log.warn(
          `${params.provider.id}: OAuth profile ${JSON.stringify(failure.profileId)} could not be resolved (${failure.message}); ${destination}. Re-authenticate with ${login}.`,
        );
      }
      if (failedProfileIds.size > 0) {
        const providersWithOutcomes = new Set(
          reportedOutcomes.map((outcome) => normalizeProviderId(outcome.provider)),
        );
        const aliasContext = { config: params.config, env: params.env };
        const authProvider = resolveProviderIdForAuth(params.provider.id, aliasContext);
        for (const provider of params.providerIds ?? [params.provider.id]) {
          const normalized = normalizeProviderId(provider);
          if (
            resolveProviderIdForAuth(provider, aliasContext) !== authProvider ||
            providers[normalized] ||
            providersWithOutcomes.has(normalized)
          ) {
            continue;
          }
          for (const profileId of failedProfileIds) {
            const outcome: ProviderCatalogOutcome = { provider, profileId, status: "unavailable" };
            reportedOutcomes.push(outcome);
            params.reportCatalogOutcome?.(outcome);
          }
        }
      }
      return result ? { providers, outcomes: reportedOutcomes } : result;
    },
  };
}

export async function reportProviderCatalogSecretFailure(
  error: unknown,
  params: {
    provider: { id: string };
    providerIds?: readonly string[];
    reportCatalogOutcome?: (outcome: ProviderCatalogOutcome) => void;
  },
): Promise<boolean> {
  if (!isTrustedSecretSurfaceUnavailableError(error)) {
    return false;
  }
  const { resolveUnavailableDiscoveryAuthProfileId } =
    await import("./models-config.providers.discovery-auth.runtime.js");
  const profileId = resolveUnavailableDiscoveryAuthProfileId(error);
  for (const provider of params.providerIds ?? [params.provider.id]) {
    params.reportCatalogOutcome?.({
      provider,
      ...(profileId ? { profileId } : {}),
      status: "unavailable",
    });
  }
  return true;
}

export async function loadSelectedProviderAccountCatalog(params: {
  provider: ProviderPlugin;
  providerId: string;
  profileId: string;
  authStore: AuthProfileStore;
  config: OpenClawConfig;
  agentDir: string;
  workspaceDir: string;
  refresh?: boolean;
  isCurrent: () => boolean;
  assertCurrent: () => void;
  withCurrent?: CurrentReadAuthority["withCurrent"];
  beforeRequest?: () => void;
}): Promise<readonly ProviderCatalogOutcome[]> {
  const { providerId, profileId, authStore } = params;
  const assertCurrent = () => {
    params.assertCurrent();
    if (!params.isCurrent()) {
      throw new PreparedModelRuntimePublicationSupersededError("Selected account catalog changed");
    }
  };
  const authority = { assertCurrent, withCurrent: params.withCurrent };
  const credential = authStore.profiles[profileId];
  if (!credential) {
    return [];
  }
  const [{ runProviderCatalogWithTimeout }, { createProviderAuthResolver }] = await Promise.all([
    import("./models-config.providers.implicit.js"),
    import("./models-config.providers.secrets.js"),
  ]);
  await withCurrentReadAuthority(authority, () => {});
  const selectedStore = { ...authStore, profiles: { [profileId]: credential } };
  const authProvider = resolveProviderIdForAuth(providerId, { config: params.config });
  const selectedProviders = Object.fromEntries(
    Object.entries(params.config.models?.providers ?? {}).map(([id, provider]) => {
      if (resolveProviderIdForAuth(id, { config: params.config }) !== authProvider) {
        return [id, provider];
      }
      const { apiKey: _apiKey, auth: _auth, ...route } = provider;
      return [id, route];
    }),
  );
  const selectedConfig = {
    ...params.config,
    models: { ...params.config.models, providers: selectedProviders },
    auth: {
      ...params.config.auth,
      order: { ...params.config.auth?.order, [providerId]: [profileId] },
    },
  };
  const preparedAuth = await withCurrentReadAuthority(authority, () =>
    createProviderAuthResolver(process.env, selectedStore, selectedConfig)(providerId),
  );
  const lockedAuth: ReturnType<typeof createProviderAuthResolver> = (requested, options) => {
    assertCurrent();
    if (
      preparedAuth.profileId !== profileId ||
      options?.excludeProfileIds?.includes(profileId) ||
      resolveProviderIdForAuth(requested, { config: selectedConfig }) !== authProvider
    ) {
      return { apiKey: undefined, mode: "none", source: "none", preparationFailed: true };
    }
    return {
      ...preparedAuth,
      ...(preparedAuth.mode === "oauth" ? { apiKey: options?.oauthMarker } : {}),
    };
  };
  const acquired: ProviderCatalogOutcome[] = [];
  const hook = params.provider.catalog;
  const catalogRequest = {
    provider: {
      ...params.provider,
      ...(hook
        ? {
            catalog: {
              ...hook,
              run: async (context: Parameters<typeof hook.run>[0]) => {
                const result = await withCurrentReadAuthority(authority, () => hook.run(context));
                return withCurrentReadAuthority(authority, () => result);
              },
            },
          }
        : {}),
    },
    preparationAuthority: authority,
    providerIds: [providerId],
    config: params.config,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    env: process.env,
    authStore: selectedStore,
    selectedProfileId: profileId,
    timeoutMs: 5_000,
    resolveProviderAuth: (
      requested: string | undefined,
      options: Parameters<typeof lockedAuth>[1],
    ) => lockedAuth(requested ?? providerId, options),
    resolveProviderApiKey: (requested?: string, options?: Parameters<typeof lockedAuth>[1]) => {
      const { mode, ...auth } = lockedAuth(requested ?? providerId, options);
      return {
        ...auth,
        ...(mode === "api_key" || mode === "oauth" || mode === "token" ? { mode } : {}),
      };
    },
    isActive: params.isCurrent,
    reportCatalogOutcome: (outcome: ProviderCatalogOutcome) => {
      assertCurrent();
      if (normalizeProviderId(outcome.provider) === providerId && outcome.profileId === profileId) {
        acquired.push(outcome);
      }
    },
  } satisfies Parameters<typeof runProviderCatalogWithTimeout>[0] & {
    preparationAuthority: CurrentReadAuthority;
  };
  await withCurrentReadAuthority(authority, () =>
    withGuardedFetchRequestAuthority(
      assertCurrent,
      async () =>
        captureProviderCatalogExpiries(() => runProviderCatalogWithTimeout(catalogRequest), {
          refresh: params.refresh,
        }),
      params.beforeRequest,
    ),
  );
  return withCurrentReadAuthority(authority, () => acquired);
}
