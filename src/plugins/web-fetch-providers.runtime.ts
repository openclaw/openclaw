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

export async function inspectHistoricalFetchRegistrations<T>(
  entries: PluginWebFetchProviderEntry[],
  env: NodeJS.ProcessEnv,
  writer: string | null,
  release: string | null,
  credential: (entry: PluginWebFetchProviderEntry) => T | undefined,
) {
  const contenders: {
    entry: PluginWebFetchProviderEntry;
    input: T;
    id: string;
    pluginId: string;
    autoDetectOrder?: number;
    orderVerified: boolean;
  }[] = [];
  const unverified: string[] = [];
  if (!entries.length && !writer) {
    return { ordered: contenders, unverified };
  }
  const { readHistoricalWebFetchRegistrations } = await import("./installed-web-fetch-history.js");
  const history = await readHistoricalWebFetchRegistrations(entries, env, writer, release);
  if (!history) {
    return null;
  }
  const liveIds = new Set(entries.map((entry) => entry.id));
  for (const id of history.keys()) {
    if (!liveIds.has(id)) {
      unverified.push(id);
    }
  }
  for (const entry of entries) {
    const fact = history.get(entry.id) ?? "unknown";
    if (fact === "introduced") {
      continue;
    }
    if (fact === "unknown") {
      unverified.push(entry.id);
      continue;
    }
    const input = credential(entry);
    if (input === undefined) {
      continue;
    }
    const orderVerified = fact !== "eligible";
    const order = typeof fact === "number" ? fact : undefined;
    if (order != null && !Number.isFinite(order)) {
      unverified.push(entry.id);
      continue;
    }
    contenders.push({
      entry,
      input,
      id: entry.id,
      pluginId: entry.pluginId,
      autoDetectOrder: order,
      orderVerified,
    });
  }
  if (contenders.length > 1) {
    unverified.push(...contenders.filter((c) => !c.orderVerified).map((c) => c.id));
  }
  return {
    ordered: unverified.length ? [] : sortPluginEntriesForAutoDetect(contenders),
    unverified,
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
