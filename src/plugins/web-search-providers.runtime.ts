import type { PluginWebSearchProviderEntry } from "./types.js";
import { resolveBundledWebSearchProvidersFromPublicArtifacts } from "./web-provider-public-artifacts.js";
import {
  mapRegistryProviders,
  resolveBundledWebProviderResolutionConfig,
  resolveManifestDeclaredWebProviderCandidatePluginIds,
} from "./web-provider-resolution-shared.js";
import {
  resolvePluginWebProviders,
  resolvePluginWebProvidersAsync,
  type ResolvePluginWebProvidersParams,
  type ResolveRuntimeWebProvidersParams,
  type WebProviderRuntimeResolution,
} from "./web-provider-runtime-shared.js";

const providerResolution = {
  contract: "webSearchProviders",
  resolveBundledResolutionConfig: (params) =>
    resolveBundledWebProviderResolutionConfig({ ...params, contract: "webSearchProviders" }),
  resolveCandidatePluginIds: (params) =>
    resolveManifestDeclaredWebProviderCandidatePluginIds({
      ...params,
      contract: "webSearchProviders",
      configKey: "webSearch",
    }),
  mapRegistryProviders: ({ registry, onlyPluginIds }) =>
    mapRegistryProviders({ registry, entries: registry.webSearchProviders, onlyPluginIds }),
  resolveBundledPublicArtifactProviders: resolveBundledWebSearchProvidersFromPublicArtifacts,
} satisfies WebProviderRuntimeResolution<PluginWebSearchProviderEntry>;

export function resolvePluginWebSearchProviders(
  params: ResolvePluginWebProvidersParams,
): PluginWebSearchProviderEntry[] {
  return resolvePluginWebProviders(params, providerResolution);
}

export function resolvePluginWebSearchProvidersAsync(
  params: ResolveRuntimeWebProvidersParams,
): Promise<PluginWebSearchProviderEntry[]> {
  return resolvePluginWebProvidersAsync(params, providerResolution);
}
