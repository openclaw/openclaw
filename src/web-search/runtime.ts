import { mapJsonSchema } from "@openclaw/normalization-core/json-schema";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import { validateJsonSchemaValue } from "../plugins/schema-validator.js";
import type { PluginWebSearchProviderEntry } from "../plugins/types.js";
import { isBundledOrOfficialWebProvider } from "../plugins/web-provider-resolution-shared.js";
import { resolvePluginWebSearchProviders } from "../plugins/web-search-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebSearchMetadata } from "../secrets/runtime-web-tools.types.js";
import { inlineLocalSchemaRefs } from "../shared/json-schema-defaults.js";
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

type WebSearchConfiguration = {
  configured: boolean;
  exaCategories?: readonly string[];
};

function exaCategoriesFor(provider?: PluginWebSearchProviderEntry) {
  return provider?.id === "exa" && provider.exaCategories?.length
    ? provider.exaCategories
    : undefined;
}

export function resolveWebSearchConfiguration(
  options: WebSearchConfigurationParams = {},
): WebSearchConfiguration {
  const context = resolveWebSearchRequestContext(options);
  const { config, search, runtimeWebSearch } = context;
  const pinned = normalizeOptionalLowercaseString(search?.provider);
  if (pinned && pinned !== "exa") {
    return { configured: true };
  }
  const providers = loadSortedWebSearchProviders(context);
  const [provider] = selectWebSearchCandidates(
    options,
    context,
    providers,
    options.onAuthStoreNeeded,
  );
  const configured = Boolean(
    provider ||
    pinned ||
    runtimeWebSearch?.selectedProvider ||
    runtimeWebSearch?.providerConfigured ||
    runtimeWebSearch?.diagnostics.some(
      (diagnostic) => diagnostic.code === "WEB_SEARCH_KEY_UNRESOLVED_NO_FALLBACK",
    ) ||
    providers.some(
      (entry) =>
        providerRequiresCredential(entry) &&
        (coerceSecretRef(entry.getConfiguredCredentialValue?.(config)) ||
          coerceSecretRef(entry.getConfiguredCredentialFallback?.(config)?.value)),
    ),
  );
  return {
    configured,
    exaCategories: exaCategoriesFor(provider),
  };
}

export async function prepareWebSearchConfiguration(
  options: WebSearchConfigurationParams = {},
  prepareAuthStore: (
    agentDir: string,
  ) => Promise<AuthProfileStore> = ensureAuthProfileStoreWithoutExternalProfilesAsync,
): Promise<WebSearchConfiguration> {
  await prepareBundledDiscoveryMode();
  if (options.authStore) {
    return resolveWebSearchConfiguration(options);
  }
  const agentDir = options.agentDir?.trim() || resolveDefaultAgentDir(options.config ?? {});
  const authStore = authProfileRuntimeMode.getStore()
    ? undefined
    : getRuntimeAuthProfileStoreSnapshotCore(agentDir);
  if (authStore) {
    return resolveWebSearchConfiguration({ ...options, agentDir, authStore });
  }
  let needsAuthSource = false;
  const configuration = resolveWebSearchConfiguration({
    ...options,
    onAuthStoreNeeded: () => {
      needsAuthSource = true;
    },
  });
  if (!needsAuthSource || (configuration.configured && !configuration.exaCategories?.length)) {
    return configuration;
  }
  const preparedAuthStore = await prepareAuthStore(agentDir);
  return resolveWebSearchConfiguration({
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

function acceptsCatalogCategory(parameters: unknown, args: Record<string, unknown>): boolean {
  if (!isRecord(parameters) || !validateJsonSchemaValue({ schema: parameters, value: args }).ok) {
    return false;
  }
  const root = mapJsonSchema(parameters, ({ $dynamicRef, ...node }) =>
    typeof $dynamicRef === "string" && node.$ref === undefined
      ? { ...node, $ref: $dynamicRef }
      : node,
  );
  const matches = (branch: boolean | Record<string, unknown>) =>
    validateJsonSchemaValue({
      schema: {
        ...parameters,
        allOf: [...(Array.isArray(parameters.allOf) ? parameters.allOf : []), branch],
      },
      value: args,
    }).ok;
  const declares = (schema: unknown): boolean => {
    if (!isRecord(schema)) {
      return false;
    }
    if (isRecord(schema.properties) && Object.hasOwn(schema.properties, "category")) {
      return true;
    }
    if (
      isRecord(schema.patternProperties) &&
      Object.keys(schema.patternProperties).some(
        (pattern) =>
          validateJsonSchemaValue({ schema: { type: "string", pattern }, value: "category" }).ok,
      )
    ) {
      return true;
    }
    for (const dependencies of [schema.dependentSchemas, schema.dependencies]) {
      if (
        isRecord(dependencies) &&
        Object.entries(dependencies).some(
          ([key, branch]) => Object.hasOwn(args, key) && declares(branch),
        )
      ) {
        return true;
      }
    }
    if (typeof schema.if === "boolean" || isRecord(schema.if)) {
      const matched = matches(schema.if);
      if (declares(matched ? schema.then : schema.else)) {
        return true;
      }
    }
    return [schema.allOf, schema.anyOf, schema.oneOf].some(
      (branches) =>
        Array.isArray(branches) &&
        branches.some((branch) => isRecord(branch) && matches(branch) && declares(branch)),
    );
  };
  return declares(inlineLocalSchemaRefs(root));
}

function unsupportedCategory(provider: string, updateExaPlugin = false): RunWebSearchResult {
  return {
    provider,
    result: {
      error: "unsupported_category",
      message: updateExaPlugin
        ? "Update the Exa plugin to use category, or omit category for general web search."
        : "Select Exa Search to use category, or omit category for general web search.",
    },
  };
}

export async function runWebSearch(
  params: RunWebSearchParams & { managedTool?: { advertisedExaCategory: boolean | "previous" } },
): Promise<RunWebSearchResult> {
  const context = resolveWebSearchRequestContext(params);
  const { config, search, runtimeWebSearch } = context;
  const candidates = await resolveWebSearchCandidates(params, context);
  const [firstCandidate] = candidates;
  if (!firstCandidate) {
    const selectedProviderId = normalizeOptionalLowercaseString(search?.provider);
    throw new Error(
      selectedProviderId
        ? `web_search provider "${selectedProviderId}" is selected, but its plugin is disabled or not loaded.`
        : "web_search is disabled or no provider is available.",
    );
  }
  const hasCategory = params.args.category !== undefined;
  const categorySource = hasCategory && params.managedTool?.advertisedExaCategory;
  if (categorySource === true && !exaCategoriesFor(firstCandidate)) {
    return unsupportedCategory(firstCandidate.id);
  }
  const explicitSelection = hasExplicitWebSearchSelection({
    search,
    runtimeWebSearch,
    providerId: params.providerId,
    providers: candidates,
  });
  const checkCustomCategory = categorySource === "previous" && !exaCategoriesFor(firstCandidate);
  const allowAutomaticFallback = !explicitSelection && (!categorySource || checkCustomCategory);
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
      let categoryRejection: RunWebSearchResult | undefined;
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
          const exaCategories = exaCategoriesFor(candidate);
          const definition = candidate.createTool({
            config,
            agentDir: params.agentDir,
            searchConfig: search,
            runtimeMetadata: runtimeWebSearch,
            ...(exaCategories && !allowAutomaticFallback ? { useExaCategory: true } : {}),
          });
          if (!definition) {
            if (!allowFallback) {
              throw new Error(`web_search provider "${candidate.id}" is not available.`);
            }
            continue;
          }
          const legacyExa =
            !exaCategories &&
            candidate.id === "exa" &&
            candidate.pluginId === "exa" &&
            isBundledOrOfficialWebProvider(candidate);
          if (checkCustomCategory) {
            if (
              exaCategories ||
              legacyExa ||
              !acceptsCatalogCategory(definition.parameters, params.args)
            ) {
              if (candidate === firstCandidate || !allowFallback) {
                return unsupportedCategory(candidate.id, legacyExa);
              }
              categoryRejection ??= unsupportedCategory(candidate.id, legacyExa);
              continue;
            }
          } else if (hasCategory && !allowAutomaticFallback && legacyExa) {
            return unsupportedCategory(candidate.id, true);
          }
          let args = params.args;
          if (exaCategories && allowAutomaticFallback && Object.hasOwn(args, "category")) {
            args = { ...args };
            delete args.category;
          }
          const executed = await definition.execute(args, {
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
      if (!firstFailure && categoryRejection) {
        return categoryRejection;
      }
      throw (
        firstFailure ?? new Error("web_search is enabled but no provider is currently available.")
      );
    },
  );
}
