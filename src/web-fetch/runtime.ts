import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import type {
  PluginWebFetchProviderEntry,
  WebFetchProviderToolDefinition,
} from "../plugins/types.js";
import {
  resolvePluginWebFetchProviders,
  resolvePluginWebFetchProvidersAsync,
} from "../plugins/web-fetch-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebFetchMetadata } from "../secrets/runtime-web-tools.types.js";
import {
  hasWebProviderEntryCredential,
  providerRequiresCredential,
  readWebProviderEnvValue,
  resolveWebProviderConfig,
  type WebProviderWithCredential,
} from "../web/provider-runtime-shared.js";

type WebFetchConfig = NonNullable<NonNullable<OpenClawConfig["tools"]>["web"]>["fetch"];

type ResolveWebFetchDefinitionParams = {
  config?: OpenClawConfig;
  sandboxed?: boolean;
  runtimeWebFetch?: RuntimeWebFetchMetadata;
  providerId?: string;
};
type WebFetchDefinitionResolution = {
  provider: PluginWebFetchProviderEntry;
  definition: WebFetchProviderToolDefinition;
} | null;

function hasEntryCredential(
  provider: WebProviderWithCredential,
  config: OpenClawConfig | undefined,
): boolean {
  return hasWebProviderEntryCredential({
    provider,
    config,
    resolveEnvValue: () => readWebProviderEnvValue(provider.envVars),
  });
}

export function isWebFetchProviderConfigured(params: {
  provider: Pick<
    PluginWebFetchProviderEntry,
    | "envVars"
    | "getConfiguredCredentialFallback"
    | "getConfiguredCredentialValue"
    | "getCredentialValue"
    | "requiresCredential"
  >;
  config?: OpenClawConfig;
}): boolean {
  return hasEntryCredential(params.provider, params.config);
}

export function listWebFetchProviders(params?: {
  config?: OpenClawConfig;
}): PluginWebFetchProviderEntry[] {
  return resolvePluginWebFetchProviders({
    config: params?.config,
  });
}

export async function resolveWebFetchDefinition(
  options?: ResolveWebFetchDefinitionParams,
): Promise<WebFetchDefinitionResolution> {
  /** Auto-detects a web_fetch provider after explicit selections have been resolved. */
  function resolveAutoWebFetchProviderId(): string {
    const config = options?.config;
    for (const provider of providers) {
      const requiresCredential = providerRequiresCredential(provider);
      if (
        !hasEntryCredential(
          requiresCredential ? provider : { ...provider, requiresCredential: true },
          config,
        )
      ) {
        continue;
      }
      return provider.id;
    }

    return "";
  }

  const fetch = resolveWebProviderConfig(options?.config, "fetch") as WebFetchConfig;
  if (fetch?.enabled === false) {
    return null;
  }
  const runtimeWebFetch =
    options?.runtimeWebFetch ?? getActiveRuntimeWebToolsMetadataFromState()?.fetch;
  const providers = sortPluginEntriesForAutoDetect(
    await resolvePluginWebFetchProvidersAsync({
      config: options?.config,
      ...(options?.sandboxed ? { sandboxed: true } : {}),
    }),
  );
  if (providers.length === 0) {
    return null;
  }
  const configuredProviderId = normalizeLowercaseStringOrEmpty(fetch?.provider);
  const providerId =
    options?.providerId ??
    (configuredProviderId
      ? providers.find((entry) => entry.id === configuredProviderId)?.id
      : undefined) ??
    runtimeWebFetch?.selectedProvider ??
    resolveAutoWebFetchProviderId();
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) {
    return null;
  }
  const definition = provider.createTool({
    config: options?.config,
    fetchConfig: fetch as Record<string, unknown> | undefined,
    runtimeMetadata: runtimeWebFetch,
  });
  return definition ? { provider, definition } : null;
}
