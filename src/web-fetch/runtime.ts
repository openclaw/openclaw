import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.js";
import type {
  PluginWebFetchProviderEntry,
  WebFetchProviderToolDefinition,
} from "../plugins/types.js";
import { resolvePluginWebFetchProviders } from "../plugins/web-fetch-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebFetchMetadata } from "../secrets/runtime-web-tools.types.js";
import {
  hasWebProviderEntryCredential,
  readWebProviderEnvValue,
  resolveWebProviderConfig,
} from "../web/provider-runtime-shared.js";

type FetchCredentialProvider = Pick<
  PluginWebFetchProviderEntry,
  | "envVars"
  | "getConfiguredCredentialFallback"
  | "getConfiguredCredentialValue"
  | "getCredentialValue"
  | "requiresCredential"
>;

export function isWebFetchProviderConfigured(params: {
  provider: FetchCredentialProvider;
  config?: OpenClawConfig;
}): boolean {
  const { provider, config } = params;
  return hasWebProviderEntryCredential({
    provider: {
      envVars: provider.envVars,
      requiresCredential: provider.requiresCredential,
      getConfiguredCredentialFallback: provider.getConfiguredCredentialFallback,
      getConfiguredCredentialValue: () =>
        provider.getConfiguredCredentialValue?.(config) ??
        provider.getCredentialValue(config?.tools?.web?.fetch),
    },
    config,
    resolveEnvValue: () => readWebProviderEnvValue(provider.envVars),
  });
}

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];

type ResolveWebFetchDefinitionParams = {
  config?: OpenClawConfig;
  runtimeWebFetch?: RuntimeWebFetchMetadata;
};
type WebFetchDefinitionResolution = {
  provider: PluginWebFetchProviderEntry;
  definition: WebFetchProviderToolDefinition;
} | null;

export function listWebFetchProviders(params?: {
  config?: OpenClawConfig;
}): PluginWebFetchProviderEntry[] {
  return resolvePluginWebFetchProviders({
    config: params?.config,
  });
}

export function resolveWebFetchDefinition(
  options?: ResolveWebFetchDefinitionParams,
): WebFetchDefinitionResolution {
  const config = options?.config;
  const fetch = resolveWebProviderConfig(config, "fetch") as WebFetchConfig;
  if (fetch?.enabled === false) {
    return null;
  }
  const explicit = normalizeLowercaseStringOrEmpty(fetch?.provider);
  if (!explicit) {
    return null;
  }
  const provider = listWebFetchProviders(options).find((entry) => entry.id === explicit);
  if (!provider || !isWebFetchProviderConfigured({ provider, config })) {
    return null;
  }
  const runtimeWebFetch =
    options?.runtimeWebFetch ?? getActiveRuntimeWebToolsMetadataFromState()?.fetch;
  const definition = provider.createTool({
    config,
    fetchConfig: fetch as Record<string, unknown> | undefined,
    runtimeMetadata:
      runtimeWebFetch?.selectedProvider === provider.id ? runtimeWebFetch : undefined,
  });
  return definition ? { provider, definition } : null;
}
