import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeUniqueSingleOrTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginManifestRecord } from "./manifest-registry.types.js";
import type { PluginManifestProviderEndpoint } from "./manifest-types.js";
import {
  normalizePluginProviderBaseUrl,
  prepareProviderEndpoints,
} from "./plugin-metadata-provider-facts.js";
import { matchesPluginProviderEndpoint } from "./provider-endpoint-match.js";

export function hasConfiguredModelProvider(params: {
  provider: string;
  config?: OpenClawConfig;
}): boolean {
  return (
    findNormalizedProviderValue(params.config?.models?.providers, params.provider) !== undefined
  );
}

export function resolveConfiguredProviderCatalogBaseUrl(
  config: OpenClawConfig | undefined,
  provider: string,
): string | undefined {
  const baseUrl = findNormalizedProviderValue(config?.models?.providers, provider)?.baseUrl;
  return typeof baseUrl === "string" && baseUrl.trim() === "" ? undefined : baseUrl;
}

export function isProviderCatalogSourceAllowed(params: {
  provider: string;
  config?: OpenClawConfig;
  sourceBaseUrl?: unknown;
  plugin?: Pick<PluginManifestRecord, "modelCatalog"> & {
    providerEndpoints?: readonly PluginManifestProviderEndpoint[];
  };
}): boolean {
  const configuredBaseUrl = resolveConfiguredProviderCatalogBaseUrl(params.config, params.provider);
  if (!params.plugin) {
    return true;
  }
  const catalog = params.plugin.modelCatalog;
  const alias = findNormalizedProviderValue(catalog?.aliases, params.provider);
  const provider = findNormalizedProviderValue(
    catalog?.providers,
    alias?.provider ?? params.provider,
  );
  const expectedBaseUrl = configuredBaseUrl ?? alias?.baseUrl ?? provider?.baseUrl;
  if (
    params.sourceBaseUrl !== undefined &&
    expectedBaseUrl &&
    catalog?.configuredEndpointDiscovery?.includes(
      normalizeProviderId(alias?.provider ?? params.provider),
    ) &&
    findNormalizedProviderValue(catalog?.discovery, alias?.provider ?? params.provider) ===
      "runtime"
  ) {
    const configuredUrl = normalizePluginProviderBaseUrl(expectedBaseUrl);
    const sourceUrl =
      typeof params.sourceBaseUrl === "string"
        ? normalizePluginProviderBaseUrl(params.sourceBaseUrl)
        : undefined;
    return Boolean(
      configuredUrl && sourceUrl && new URL(configuredUrl).origin === new URL(sourceUrl).origin,
    );
  }
  if (!configuredBaseUrl) {
    return true;
  }
  const baseUrls = [
    alias?.baseUrl,
    provider?.baseUrl,
    ...(provider?.models ?? []).map((model) => model.baseUrl),
  ].filter((baseUrl): baseUrl is string => Boolean(baseUrl));
  const endpoints = prepareProviderEndpoints(params.plugin.providerEndpoints);
  if (baseUrls.length === 0 && endpoints.length === 0) {
    return true;
  }
  const normalizedBaseUrl = normalizePluginProviderBaseUrl(configuredBaseUrl);
  if (!normalizedBaseUrl) {
    return false;
  }
  const host = new URL(normalizedBaseUrl).hostname;
  return (
    baseUrls.some((baseUrl) => normalizePluginProviderBaseUrl(baseUrl) === normalizedBaseUrl) ||
    endpoints.some((endpoint) =>
      matchesPluginProviderEndpoint(endpoint, { host, normalizedBaseUrl }),
    )
  );
}

export const CORE_BUILT_IN_MODEL_APIS = new Set([
  "anthropic-messages",
  "azure-openai-responses",
  "google-generative-ai",
  "google-interactions",
  "google-vertex",
  "mistral-conversations",
  "openai-chatgpt-responses",
  "openai-completions",
  "openai-responses",
]);

export function resolveProviderConfigApiOwnerHint(params: {
  provider: string;
  config?: OpenClawConfig;
}): string | undefined {
  const providers = params.config?.models?.providers;
  if (!providers) {
    return undefined;
  }
  const normalizedProvider = normalizeProviderId(params.provider);
  if (!normalizedProvider) {
    return undefined;
  }
  const providerConfig =
    providers[params.provider] ?? findNormalizedProviderValue(providers, normalizedProvider);
  const api =
    typeof providerConfig?.api === "string" ? normalizeProviderId(providerConfig.api) : "";
  if (!api || api === normalizedProvider || CORE_BUILT_IN_MODEL_APIS.has(api)) {
    return undefined;
  }
  return api;
}

export function resolveModelCatalogScope(params: {
  cfg?: OpenClawConfig;
  provider: string;
  model: string;
}): string[] {
  const provider = params.provider.trim();
  const model = params.model.trim();
  const providerConfig = findNormalizedProviderValue(params.cfg?.models?.providers, provider);
  const qualifiedModel = provider && model ? `${provider}/${model}` : model;
  const modelRefs =
    model && providerConfig?.models?.some((candidate) => candidate.id?.trim() === model)
      ? [qualifiedModel]
      : [qualifiedModel, model];
  return normalizeUniqueSingleOrTrimmedStringList(modelRefs);
}
