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
import { selectLiveRuntimeConfig } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { coerceSecretRef } from "../config/types.secrets.js";
import { withGuardedFetchRequestAuthority } from "../infra/net/fetch-request-authority.js";
import { prepareBundledDiscoveryMode } from "../plugins/bundled-discovery-state.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import { resolveManifestContractOwnerPluginId } from "../plugins/plugin-registry-contributions.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import {
  resolvePluginWebSearchProviders,
  resolveRuntimeWebSearchProviders,
  resolveRuntimeWebSearchProvidersAsync,
} from "../plugins/web-search-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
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

/** Lists runtime web_search providers after applying runtime config snapshots. */
export function listWebSearchProviders(params?: {
  config?: OpenClawConfig;
}): PluginWebSearchProviderEntry[] {
  const config = resolveWebSearchRuntimeConfig({ config: params?.config });
  return resolveRuntimeWebSearchProviders({
    config,
  });
}

/** Prepare machine-owned discovery policy before enumerating runtime providers. */
export async function listWebSearchProvidersAsync(params?: {
  config?: OpenClawConfig;
}): Promise<PluginWebSearchProviderEntry[]> {
  await prepareBundledDiscoveryMode();
  return listWebSearchProviders(params);
}

/** Lists plugin-configured web_search providers without runtime-only providers. */
export function listConfiguredWebSearchProviders(params?: {
  config?: OpenClawConfig;
}): PluginWebSearchProviderEntry[] {
  const config = resolveWebSearchRuntimeConfig({ config: params?.config });
  return resolvePluginWebSearchProviders({
    config,
  });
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
  sandboxed?: boolean;
};

function resolveWebSearchRequestContext(
  options?: Pick<
    ResolveWebSearchDefinitionParams,
    "config" | "preferInputConfig" | "runtimeWebSearch" | "sandboxed"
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
    sandboxed: options?.sandboxed,
  };
}

function loadSortedWebSearchProviders(
  params: WebSearchRequestContext & {
    providerId?: string;
    preferRuntimeProviders?: boolean;
  },
): PluginWebSearchProviderEntry[] {
  const runtimeProviderId =
    params.preferRuntimeProviders && params.runtimeWebSearch?.providerSource === "configured"
      ? normalizeOptionalLowercaseString(
          params.runtimeWebSearch.selectedProvider ?? params.runtimeWebSearch.providerConfigured,
        )
      : undefined;
  const providerId =
    normalizeOptionalLowercaseString(params.providerId) ??
    runtimeProviderId ??
    normalizeOptionalLowercaseString(params.search?.provider);
  const pluginId = providerId
    ? resolveManifestContractOwnerPluginId({
        config: params.config,
        contract: "webSearchProviders",
        value: providerId,
      })
    : undefined;
  const resolveProviders = params.preferRuntimeProviders
    ? resolveRuntimeWebSearchProviders
    : resolvePluginWebSearchProviders;
  return sortPluginEntriesForAutoDetect(
    resolveProviders({
      config: params.config,
      sandboxed: params.sandboxed,
      ...(pluginId ? { onlyPluginIds: [pluginId] } : {}),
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
  const providers = loadSortedWebSearchProviders({
    ...context,
    providerId: options?.providerId,
    preferRuntimeProviders: options?.preferRuntimeProviders,
  });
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
    // Resolve the earlier profile gate before reporting a later selection error.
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
    // The secrets snapshot cannot see OAuth profiles. Let the credential-aware
    // order choose ahead of its env-keyed winner, which remains eligible for fallback.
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

/** Configuration presence, not credential validity or network health. */
export function hasConfiguredWebSearchProvider(
  options: WebSearchConfigurationParams = {},
): boolean {
  const context = resolveWebSearchRequestContext(options);
  return (
    hasConfiguredWebSearchSelection(context) ||
    hasConfiguredWebSearchCredential(
      options,
      context,
      loadSortedWebSearchProviders({ ...context, preferRuntimeProviders: true }),
    )
  );
}

function hasConfiguredWebSearchSelection({
  search,
  runtimeWebSearch,
}: WebSearchRequestContext): boolean {
  // A pinned, missing, or degraded provider must retain its existing actionable
  // execution error. Do not misdescribe configured-but-unavailable as no setup.
  return Boolean(
    search?.provider?.trim() ||
    runtimeWebSearch?.selectedProvider ||
    runtimeWebSearch?.providerConfigured ||
    runtimeWebSearch?.diagnostics.some(
      (diagnostic) => diagnostic.code === "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK",
    ),
  );
}

function hasConfiguredWebSearchCredential(
  options: WebSearchConfigurationParams,
  { config }: WebSearchRequestContext,
  providers: PluginWebSearchProviderEntry[],
): boolean {
  return providers.some(
    (provider) =>
      providerRequiresCredential(provider) &&
      (Boolean(coerceSecretRef(provider.getConfiguredCredentialValue?.(config))) ||
        Boolean(coerceSecretRef(provider.getConfiguredCredentialFallback?.(config)?.value)) ||
        hasEntryCredential(provider, config, options.authStore, options.onAuthStoreNeeded)),
  );
}

/** Prepare provider inventory and the agent-owned store without a synchronous registry load. */
export async function prepareWebSearchConfiguration(
  options: WebSearchConfigurationParams = {},
  prepareAuthStore: (
    agentDir: string,
  ) => Promise<AuthProfileStore> = ensureAuthProfileStoreWithoutExternalProfilesAsync,
): Promise<boolean> {
  await prepareBundledDiscoveryMode();
  const context = resolveWebSearchRequestContext(options);
  if (hasConfiguredWebSearchSelection(context)) {
    return true;
  }
  // CLI tool projection precedes MCP initialization. Use the yielding loader here;
  // a synchronous cold registry load also blocks other loopback clients' handshakes.
  const providers = await resolveRuntimeWebSearchProvidersAsync({
    config: context.config,
    sandboxed: context.sandboxed,
  });
  const isConfigured = (prepared: WebSearchConfigurationParams) =>
    hasConfiguredWebSearchCredential(prepared, context, providers);
  if (options.authStore) {
    return isConfigured(options);
  }
  const agentDir = options.agentDir?.trim() || resolveDefaultAgentDir(options.config ?? {});
  // Published agent snapshots include inherited credentials, including authoritative
  // emptiness. Isolated auth scopes must keep their filtered store owner instead.
  const authStore = authProfileRuntimeMode.getStore()
    ? undefined
    : getRuntimeAuthProfileStoreSnapshotCore(agentDir);
  if (authStore) {
    return isConfigured({ ...options, agentDir, authStore });
  }
  let needsAuthSource = false;
  const configured = isConfigured({
    ...options,
    onAuthStoreNeeded: () => {
      needsAuthSource = true;
    },
  });
  if (configured || !needsAuthSource) {
    return configured;
  }
  const preparedAuthStore = await prepareAuthStore(agentDir);
  return isConfigured({
    ...options,
    agentDir,
    authStore: preparedAuthStore,
  });
}

/** Reports whether web_search can use the prepared selection or resolve an agent-scoped provider. */
export async function hasUsableWebSearchProvider(
  options?: ResolveWebSearchDefinitionParams,
): Promise<boolean> {
  // Prepared metadata owns config/secret selection. Candidate resolution remains necessary for
  // credentials scoped to the active agent, such as provider auth profiles.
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

/** Executes web_search with fallback when selection was not explicit. */
export async function runWebSearch(params: RunWebSearchParams): Promise<RunWebSearchResult> {
  const context = resolveWebSearchRequestContext(params);
  const { config, search, runtimeWebSearch } = context;
  const candidates = await resolveWebSearchCandidates(
    { ...params, preferRuntimeProviders: params.preferRuntimeProviders ?? true },
    context,
  );
  if (candidates.length === 0) {
    throw new Error(
      params.sandboxed
        ? "web_search is unavailable. Enable or select a bundled or verified official search provider for sandboxed agents."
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
      // Keep the selected provider's failure, including null or undefined rejections.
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
        try {
          const definition = candidate.createTool({
            config,
            agentDir: params.agentDir,
            searchConfig: search,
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
          // Cancellation wins races with provider completion or cleanup failures. Otherwise an
          // ignored signal could return stale work or trigger another provider fallback.
          params.signal?.throwIfAborted();
          assertRequestCurrent?.();
          if (
            allowFallback &&
            typeof executed === "object" &&
            executed !== null &&
            isMissingCredentialCode(executed.error)
          ) {
            // Some providers report missing credentials as structured tool output.
            // Treat that like unavailable only during auto-detected fallback.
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
