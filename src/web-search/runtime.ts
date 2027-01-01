import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { resolveDefaultAgentDir } from "../agents/agent-scope-config.js";
import { authProfileRuntimeMode } from "../agents/auth-profiles/runtime-scope.js";
import { getRuntimeAuthProfileStoreSnapshotCore } from "../agents/auth-profiles/runtime-snapshots.js";
import { ensureAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { isTrustedToolExecutionPreflightError } from "../agents/tool-execution-error.js";
import { hasAuthProfileForProvider } from "../agents/tools/model-config.helpers.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { coerceSecretRef, isUnresolvedSecretInputError } from "../config/types.secrets.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import { resolveManifestContractOwnerPluginId } from "../plugins/plugin-registry-contributions.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { setPathExistingStrict } from "../secrets/path-utils.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import { parseDotPath } from "../secrets/shared.js";
import { normalizeSecretInput } from "../utils/normalize-secret-input.js";
import {
  hasWebProviderEntryCredential,
  providerRequiresCredential,
  readWebProviderEnvValue,
  resolveWebProviderConfig,
  type WebProviderWithCredential,
} from "../web/provider-runtime-shared.js";
import { isMissingCredentialCode, WebSearchProviderError } from "./runtime-error.js";
import type {
  ResolveWebSearchDefinitionParams,
  RunWebSearchParams,
  RunWebSearchResult,
  RuntimeWebSearchConfig as WebSearchConfig,
} from "./runtime-types.js";

const log = createSubsystemLogger("web-search");

function resolveSearchConfig(cfg?: OpenClawConfig): WebSearchConfig {
  return resolveWebProviderConfig(cfg, "search") as NonNullable<WebSearchConfig> | undefined;
}

function resolveWebSearchRuntimeConfig(params?: {
  config?: OpenClawConfig;
  preferInputConfig?: boolean;
}): OpenClawConfig | undefined {
  if (params?.preferInputConfig && params.config) {
    return params.config;
  }
  return selectLiveRuntimeConfig(params?.config);
}

function hasEntryCredential(
  provider: WebProviderWithCredential,
  config: OpenClawConfig | undefined,
  authStore?: AuthProfileStore,
  onAuthStoreNeeded?: () => void,
): boolean {
  return hasWebProviderEntryCredential({
    provider,
    config,
    resolveEnvValue: (configuredEnvVarId) =>
      (configuredEnvVarId ? readWebProviderEnvValue([configuredEnvVarId]) : undefined) ??
      readWebProviderEnvValue(provider.envVars),
    resolveProviderAuthValue: (providerId) => {
      if (!authStore) {
        onAuthStoreNeeded?.();
      }
      return hasAuthProfileForProvider({
        provider: providerId,
        authStore,
        capability: "web-search",
      });
    },
  });
}

function hasImplicitProviderSelectionSignal(
  provider: Parameters<typeof hasEntryCredential>[0],
  config: OpenClawConfig | undefined,
  authStore?: AuthProfileStore,
  onAuthStoreNeeded?: () => void,
): boolean {
  if (!providerRequiresCredential(provider)) {
    return false;
  }
  return hasEntryCredential(provider, config, authStore, onAuthStoreNeeded);
}

export function isWebSearchProviderConfigured(params: {
  provider: Pick<
    PluginWebSearchProviderEntry,
    | "credentialPath"
    | "id"
    | "authProviderId"
    | "envVars"
    | "getConfiguredCredentialValue"
    | "getConfiguredCredentialFallback"
    | "getCredentialValue"
    | "requiresCredential"
  >;
  config?: OpenClawConfig;
  agentDir?: string;
  authStore?: AuthProfileStore;
}): boolean {
  const config = resolveWebSearchRuntimeConfig({ config: params.config });
  return hasEntryCredential(params.provider, config, params.authStore);
}

export function listWebSearchProviders(params?: {
  config?: OpenClawConfig;
  includeUnloadedCandidates?: boolean;
}): PluginWebSearchProviderEntry[] {
  const config = resolveWebSearchRuntimeConfig({ config: params?.config });
  return resolvePluginWebSearchProviders(
    params?.includeUnloadedCandidates ? { config, includeUnloadedCandidates: true } : { config },
  );
}

export async function listWebSearchProvidersAsync(params?: {
  config?: OpenClawConfig;
  includeUnloadedCandidates?: boolean;
}): Promise<PluginWebSearchProviderEntry[]> {
  await prepareBundledDiscoveryMode();
  return listWebSearchProviders(params);
}

export function resolveWebSearchProviderId(params: {
  search?: WebSearchConfig;
  config?: OpenClawConfig;
  agentDir?: string;
  providers?: PluginWebSearchProviderEntry[];
  authStore?: AuthProfileStore;
  onAuthStoreNeeded?: () => void;
}): string {
  const config = resolveWebSearchRuntimeConfig({ config: params.config });
  const search = params.search ?? resolveSearchConfig(config);
  const providers = sortPluginEntriesForAutoDetect(
    params.providers ??
      resolvePluginWebSearchProviders({
        config,
      }),
  );
  const raw =
    search && "provider" in search ? normalizeLowercaseStringOrEmpty(search.provider) : "";

  if (raw) {
    const explicit = providers.find((provider) => provider.id === raw);
    if (explicit) {
      return explicit.id;
    }
  }

  if (!raw) {
    for (const provider of providers) {
      if (
        !hasImplicitProviderSelectionSignal(
          provider,
          config,
          params.authStore,
          params.onAuthStoreNeeded,
        )
      ) {
        continue;
      }
      return provider.id;
    }
  }

  return "";
}

type WebSearchRequestContext = {
  config?: OpenClawConfig;
  search?: WebSearchConfig;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
};

function resolveWebSearchRequestContext(
  options?: Pick<
    ResolveWebSearchDefinitionParams,
    "config" | "preferInputConfig" | "runtimeWebSearch"
  >,
): WebSearchRequestContext {
  const config = resolveWebSearchRuntimeConfig({
    config: options?.config,
    preferInputConfig: options?.preferInputConfig,
  });
  return {
    config,
    search: resolveSearchConfig(config),
    runtimeWebSearch:
      options?.runtimeWebSearch ?? getActiveRuntimeWebToolsMetadataFromState()?.search,
  };
}

function loadSortedWebSearchProviders(
  params: WebSearchRequestContext & { providerId?: string },
): PluginWebSearchProviderEntry[] {
  const providerId =
    normalizeOptionalLowercaseString(params.providerId) ??
    normalizeOptionalLowercaseString(params.search?.provider);
  const pluginId = providerId
    ? resolveManifestContractOwnerPluginId({
        config: params.config,
        contract: "webSearchProviders",
        value: providerId,
      })
    : undefined;
  return sortPluginEntriesForAutoDetect(
    resolvePluginWebSearchProviders({
      config: params.config,
      ...(pluginId ? { onlyPluginIds: [pluginId], providerId } : {}),
    }),
  );
}

async function resolveWebSearchCandidates(
  options?: ResolveWebSearchDefinitionParams,
  context = resolveWebSearchRequestContext(options),
): Promise<PluginWebSearchProviderEntry[]> {
  const { config, search } = context;
  if (search?.enabled === false) {
    return [];
  }

  await prepareBundledDiscoveryMode();
  const providers = loadSortedWebSearchProviders({ ...context, providerId: options?.providerId });
  if (providers.length === 0) {
    return [];
  }

  const agentDir = options?.agentDir?.trim() || resolveDefaultAgentDir(config ?? {});
  const preparedAuthStore =
    options?.authStore ??
    (authProfileRuntimeMode.getStore()
      ? undefined
      : getRuntimeAuthProfileStoreSnapshotCore(agentDir));
  const preparedOptions = preparedAuthStore
    ? { ...options, authStore: preparedAuthStore }
    : options;
  let needsAuthSource = false;
  try {
    const candidates = selectWebSearchCandidates(preparedOptions, context, providers, () => {
      needsAuthSource = true;
    });
    if (!needsAuthSource) {
      return candidates;
    }
  } catch (error) {
    if (!needsAuthSource) {
      throw error;
    }
  }
  const authStore = await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
  return selectWebSearchCandidates({ ...options, authStore }, context, providers);
}

function selectWebSearchCandidates(
  options: ResolveWebSearchDefinitionParams | undefined,
  context: WebSearchRequestContext,
  providers: PluginWebSearchProviderEntry[],
  onAuthStoreNeeded?: () => void,
): PluginWebSearchProviderEntry[] {
  const { config, search, runtimeWebSearch } = context;

  function resolveRuntimePreferredWebSearchProviderId(): string | undefined {
    const runtimeProviderId = normalizeOptionalLowercaseString(
      runtimeWebSearch?.selectedProvider ?? runtimeWebSearch?.providerConfigured,
    );
    if (!runtimeProviderId) {
      return undefined;
    }
    const configuredProviderId =
      search && "provider" in search
        ? normalizeOptionalLowercaseString(search.provider)
        : undefined;
    if (configuredProviderId) {
      const configuredProvider = providers.find((entry) => entry.id === configuredProviderId);
      return configuredProvider?.id === runtimeProviderId ? runtimeProviderId : undefined;
    }
    if (runtimeWebSearch?.providerSource === "configured") {
      return runtimeProviderId;
    }
    const provider = providers.find((entry) => entry.id === runtimeProviderId);
    if (
      !provider ||
      !hasImplicitProviderSelectionSignal(provider, config, options?.authStore, onAuthStoreNeeded)
    ) {
      return undefined;
    }
    if (runtimeWebSearch?.selectedProviderKeySource === "env") {
      return undefined;
    }
    return provider.id;
  }

  const preferredIds = uniqueStrings(
    [
      options?.providerId,
      resolveRuntimePreferredWebSearchProviderId(),
      resolveWebSearchProviderId({
        config,
        authStore: options?.authStore,
        search,
        providers,
        onAuthStoreNeeded,
      }),
    ].filter((value): value is string => Boolean(value)),
  );

  const explicitProviderId = options?.providerId?.trim();
  if (explicitProviderId && !providers.some((entry) => entry.id === explicitProviderId)) {
    throw new Error(`Unknown web_search provider "${explicitProviderId}".`);
  }
  const explicitSelection = hasExplicitWebSearchSelection({
    search,
    runtimeWebSearch,
    providerId: options?.providerId,
    providers,
  });
  if (preferredIds.length === 0 && !explicitSelection) {
    return [];
  }
  const fallbackProviders = explicitSelection
    ? providers
    : providers.filter((provider) =>
        hasImplicitProviderSelectionSignal(provider, config, options?.authStore, onAuthStoreNeeded),
      );

  return [
    ...preferredIds
      .map((id) => providers.find((entry) => entry.id === id))
      .filter((entry): entry is PluginWebSearchProviderEntry => Boolean(entry)),
    ...fallbackProviders.filter((entry) => !preferredIds.includes(entry.id)),
  ];
}

type WebSearchConfigurationParams = ResolveWebSearchDefinitionParams & {
  onAuthStoreNeeded?: () => void;
};

export function hasConfiguredWebSearchProvider(
  options: WebSearchConfigurationParams = {},
): boolean {
  const context = resolveWebSearchRequestContext(options);
  const { config, search, runtimeWebSearch } = context;
  if (
    search?.provider?.trim() ||
    runtimeWebSearch?.selectedProvider ||
    runtimeWebSearch?.providerConfigured ||
    runtimeWebSearch?.diagnostics.some(
      (diagnostic) => diagnostic.code === "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK",
    )
  ) {
    return true;
  }
  return loadSortedWebSearchProviders(context).some(
    (provider) =>
      providerRequiresCredential(provider) &&
      (Boolean(coerceSecretRef(provider.getConfiguredCredentialValue?.(config))) ||
        Boolean(coerceSecretRef(provider.getConfiguredCredentialFallback?.(config)?.value)) ||
        hasEntryCredential(provider, config, options.authStore, options.onAuthStoreNeeded)),
  );
}

export async function prepareWebSearchConfiguration(
  options: WebSearchConfigurationParams = {},
  prepareAuthStore: (
    agentDir: string,
  ) => Promise<AuthProfileStore> = ensureAuthProfileStoreWithoutExternalProfilesAsync,
): Promise<boolean> {
  await prepareBundledDiscoveryMode();
  if (options.authStore) {
    return hasConfiguredWebSearchProvider(options);
  }
  const agentDir = options.agentDir?.trim() || resolveDefaultAgentDir(options.config ?? {});
  const authStore = authProfileRuntimeMode.getStore()
    ? undefined
    : getRuntimeAuthProfileStoreSnapshotCore(agentDir);
  if (authStore) {
    return hasConfiguredWebSearchProvider({ ...options, agentDir, authStore });
  }
  let needsAuthSource = false;
  const configured = hasConfiguredWebSearchProvider({
    ...options,
    onAuthStoreNeeded: () => {
      needsAuthSource = true;
    },
  });
  if (configured || !needsAuthSource) {
    return configured;
  }
  const preparedAuthStore = await prepareAuthStore(agentDir);
  return hasConfiguredWebSearchProvider({
    ...options,
    agentDir,
    authStore: preparedAuthStore,
  });
}

export async function hasUsableWebSearchProvider(
  options?: ResolveWebSearchDefinitionParams,
): Promise<boolean> {
  if (normalizeOptionalLowercaseString(options?.runtimeWebSearch?.selectedProvider)) {
    return true;
  }
  return (await resolveWebSearchCandidates(options)).length > 0;
}

function hasExplicitWebSearchSelection(params: {
  search?: WebSearchConfig;
  runtimeWebSearch?: RuntimeWebSearchMetadata;
  providerId?: string;
  providers?: PluginWebSearchProviderEntry[];
}): boolean {
  if (params.providerId?.trim()) {
    return true;
  }
  const availableProviderIds = new Set(
    (params.providers ?? []).map((provider) => normalizeLowercaseStringOrEmpty(provider.id)),
  );
  const configuredProviderId =
    params.search && "provider" in params.search && typeof params.search.provider === "string"
      ? normalizeLowercaseStringOrEmpty(params.search.provider)
      : "";
  if (configuredProviderId && availableProviderIds.has(configuredProviderId)) {
    return true;
  }
  const runtimeConfiguredId = normalizeOptionalLowercaseString(
    params.runtimeWebSearch?.selectedProvider ?? params.runtimeWebSearch?.providerConfigured,
  );
  if (
    params.runtimeWebSearch?.providerSource === "configured" &&
    runtimeConfiguredId &&
    availableProviderIds.has(runtimeConfiguredId)
  ) {
    return true;
  }
  return false;
}

export async function runWebSearch(params: RunWebSearchParams): Promise<RunWebSearchResult> {
  const context = resolveWebSearchRequestContext(params);
  const { config, search, runtimeWebSearch } = context;
  const candidates = await resolveWebSearchCandidates(params, context);
  if (candidates.length === 0) {
    const selectedProviderId = normalizeOptionalLowercaseString(search?.provider);
    throw new Error(
      selectedProviderId
        ? `web_search provider "${selectedProviderId}" is selected, but its plugin is disabled or not loaded.`
        : "web_search is disabled or no provider is available.",
    );
  }
  const allowAutomaticFallback = !hasExplicitWebSearchSelection({
    search,
    runtimeWebSearch,
    providerId: params.providerId,
    providers: candidates,
  });
  const assertCurrent = params.assertCurrent;
  return await withGuardedFetchRequestAuthority(
    assertCurrent
      ? () => {
          params.signal?.throwIfAborted();
          return assertCurrent();
        }
      : undefined,
    async (assertRequestCurrent) => {
      let firstFailure: WebSearchProviderError | undefined;
      for (const candidate of candidates) {
        const allowFallback =
          allowAutomaticFallback &&
          !(
            params.modelSelection?.authProfileId &&
            candidate.authProviderId === params.modelSelection.provider
          );
        params.signal?.throwIfAborted();
        assertRequestCurrent?.();
        let unavailableFallbackStoreKey = false;
        try {
          let candidateConfig = config;
          if (allowFallback && candidate !== candidates[0] && config) {
            const configuredValue =
              candidate.getConfiguredCredentialValue?.(config) ??
              candidate.getCredentialValue(search);
            const configuredRef = coerceSecretRef(configuredValue, config.secrets?.defaults);
            const fallback =
              !configuredRef &&
              !normalizeSecretInput(configuredValue) &&
              !readWebProviderEnvValue(candidate.envVars)
                ? candidate.getConfiguredCredentialFallback?.(config)
                : undefined;
            const ref = configuredRef ?? coerceSecretRef(fallback?.value, config.secrets?.defaults);
            if (ref?.source === "store") {
              const { resolveSecretRefString } = await import("../secrets/resolve.js");
              const value = await resolveSecretRefString(ref, {
                config,
                assertCurrent: assertRequestCurrent,
              }).catch((error: unknown) => {
                if (isTrustedToolExecutionPreflightError(error)) {
                  throw error;
                }
                unavailableFallbackStoreKey = true;
                return undefined;
              });
              params.signal?.throwIfAborted();
              assertRequestCurrent?.();
              if (value !== undefined) {
                candidateConfig = cloneConfigWithResolutionFacts(config);
                if (!fallback && candidate.setConfiguredCredentialValue) {
                  candidate.setConfiguredCredentialValue(candidateConfig, value);
                } else {
                  setPathExistingStrict(
                    candidateConfig,
                    parseDotPath(fallback?.path ?? candidate.credentialPath),
                    value,
                  );
                }
              }
            }
          }
          const definition = candidate.createTool({
            config: candidateConfig,
            agentDir: params.agentDir,
            searchConfig: resolveSearchConfig(candidateConfig),
            runtimeMetadata: runtimeWebSearch,
          });
          if (!definition) {
            if (!allowFallback) {
              throw new Error(`web_search provider "${candidate.id}" is not available.`);
            }
            continue;
          }
          const executed = await definition.execute(params.args, {
            signal: params.signal,
            ...(params.modelSelection ? { modelSelection: params.modelSelection } : {}),
            ...(assertRequestCurrent ? { assertCurrent: assertRequestCurrent } : {}),
          });
          params.signal?.throwIfAborted();
          assertRequestCurrent?.();
          if (
            allowFallback &&
            typeof executed === "object" &&
            executed !== null &&
            isMissingCredentialCode(executed.error)
          ) {
            if (unavailableFallbackStoreKey) {
              log.warn(
                `web_search skipped provider "${candidate.id}": its store-backed API key is unavailable.`,
              );
            }
            firstFailure ??= new WebSearchProviderError(
              candidate.id,
              new Error(`web_search provider "${candidate.id}" returned ${executed.error}`),
              executed,
            );
            continue;
          }
          return { provider: candidate.id, result: executed };
        } catch (error) {
          params.signal?.throwIfAborted();
          assertRequestCurrent?.();
          if (isTrustedToolExecutionPreflightError(error)) {
            throw error;
          }
          if (unavailableFallbackStoreKey && isUnresolvedSecretInputError(error)) {
            log.warn(
              `web_search skipped provider "${candidate.id}": its store-backed API key is unavailable.`,
            );
          }
          const failure = new WebSearchProviderError(candidate.id, error);
          firstFailure ??= failure;
          if (!allowFallback) {
            throw failure;
          }
        }
      }
      throw (
        firstFailure ?? new Error("web_search is enabled but no provider is currently available.")
      );
    },
  );
}
