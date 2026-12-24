import { sortPluginEntriesForAutoDetect } from "./plugin-entry-order.js";
import type { PluginWebFetchProviderEntry } from "./types.js";
import { resolveBundledWebFetchProvidersFromPublicArtifacts } from "./web-provider-public-artifacts.js";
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
  contract: "webFetchProviders",
  resolveBundledResolutionConfig: (params) =>
    resolveBundledWebProviderResolutionConfig({ ...params, contract: "webFetchProviders" }),
  resolveCandidatePluginIds: (params) =>
    resolveManifestDeclaredWebProviderCandidatePluginIds({
      ...params,
      contract: "webFetchProviders",
      configKey: "webFetch",
    }),
  mapRegistryProviders: ({ registry, onlyPluginIds }) =>
    mapRegistryProviders({ registry, entries: registry.webFetchProviders, onlyPluginIds }),
  resolveBundledPublicArtifactProviders: resolveBundledWebFetchProvidersFromPublicArtifacts,
} satisfies WebProviderRuntimeResolution<PluginWebFetchProviderEntry>;

export async function inspectHistoricalFetchRegistrations(
  entries: PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
) {
  const unranked = entries.filter((entry) => !Number.isFinite(entry.autoDetectOrder));
  const history = unranked.length
    ? await (
        await import("./installed-web-fetch-history.js")
      ).readUnrankedWebFetchHistory(unranked, env, writer)
    : undefined;
  const unverified = unranked.filter((entry) => {
    const fact = history?.get(entry.id);
    return fact !== "introduced" && (fact !== "verified" || entry.autoDetectOrder != null);
  });
  return {
    unverified,
    ordered: sortPluginEntriesForAutoDetect(
      entries.filter((entry) => history?.get(entry.id) !== "introduced"),
    ),
  };
}

export function resolvePluginWebFetchProviders(
  params: ResolvePluginWebProvidersParams,
): PluginWebFetchProviderEntry[] {
  return resolvePluginWebProviders(params, providerResolution);
}

export function resolvePluginWebFetchProvidersAsync(
  params: ResolveRuntimeWebProvidersParams,
): Promise<PluginWebFetchProviderEntry[]> {
  return resolvePluginWebProvidersAsync(params, providerResolution);
}
