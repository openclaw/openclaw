import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.js";
import { sortPluginEntriesForAutoDetect } from "../plugins/plugin-entry-order.js";
import type {
  PluginWebFetchProviderEntry,
  WebFetchProviderToolDefinition,
} from "../plugins/types.js";
import { resolvePluginWebFetchProviders } from "../plugins/web-fetch-providers.runtime.js";
import { getActiveRuntimeWebToolsMetadataFromState } from "../secrets/runtime-web-tools-state.js";
import type { RuntimeWebToolsMetadata } from "../secrets/runtime-web-tools.types.js";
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
  runtimeWebFetch?: RuntimeWebToolsMetadata["fetch"];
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

export function resolveWebFetchDefinition(
  options?: ResolveWebFetchDefinitionParams,
): WebFetchDefinitionResolution {
  return selectWebFetchProvider(options)?.createDefinition() ?? null;
}

/** Select once so callers can check the effective owner before constructing a tool. */
export function selectWebFetchProvider(options?: ResolveWebFetchDefinitionParams) {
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
    resolvePluginWebFetchProviders({
      config: options?.config,
      ...(options?.sandboxed ? { sandboxed: true } : {}),
    }),
  );
  if (providers.length === 0) {
    return null;
  }
  const configuredProviderId = normalizeLowercaseStringOrEmpty(fetch?.provider);
  const configured = configuredProviderId
    ? providers.find((entry) => entry.id === configuredProviderId)
    : undefined;
  const filteredSelection =
    options?.sandboxed &&
    configuredProviderId &&
    !configured &&
    (runtimeWebFetch?.selectedProvider ?? runtimeWebFetch?.providerConfigured) ===
      configuredProviderId;
  let runtimeMetadata = runtimeWebFetch;
  if (filteredSelection) {
    runtimeMetadata = runtimeWebFetch?.sandbox;
  } else if (runtimeWebFetch?.sandbox) {
    const { sandbox: _sandbox, ...host } = runtimeWebFetch;
    runtimeMetadata = host;
  }
  const providerId =
    options?.providerId ??
    configured?.id ??
    runtimeMetadata?.selectedProvider ??
    resolveAutoWebFetchProviderId();
  const provider = providers.find((entry) => entry.id === providerId);
  if (!provider) {
    return null;
  }
  return {
    providerId: provider.id,
    createDefinition(): WebFetchDefinitionResolution {
      const definition = provider.createTool({
        config: options?.config,
        fetchConfig: fetch as Record<string, unknown> | undefined,
        runtimeMetadata:
          filteredSelection && provider.id !== runtimeMetadata?.selectedProvider
            ? undefined
            : runtimeMetadata,
      });
      return definition ? { provider, definition } : null;
    },
  };
}
