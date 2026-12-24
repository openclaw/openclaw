import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty as normalizeApi } from "@openclaw/normalization-core/string-coerce";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import { snapshotReaderSlot } from "../plugins/plugin-metadata-snapshot-readers.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../plugins/plugin-metadata-snapshot.types.js";
import { matchesPluginProviderEndpoint } from "../plugins/provider-endpoint-match.js";

export type ModelTransportRoute = {
  api?: unknown;
  baseUrl?: unknown;
};

export function isVllmQwenThinkingCompat(
  providerId: string,
  compat?: { thinkingFormat?: unknown } | null,
): boolean {
  return (
    providerId === "vllm" &&
    (compat?.thinkingFormat === "qwen" || compat?.thinkingFormat === "qwen-chat-template")
  );
}

export function normalizeModelTransportBaseUrl(api: string, baseUrl: string): string {
  return api === "anthropic-messages" ? baseUrl.replace(/\/v1\/?$/, "") : baseUrl;
}

export function normalizeCatalogRouteBaseUrl(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const url = URL.parse(value);
  if (!url) {
    return value.replace(/\/+$/u, "");
  }
  url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
  return url.toString();
}

function normalizeBaseUrl(value: unknown, api: string): string {
  return typeof value === "string"
    ? (normalizeCatalogRouteBaseUrl(normalizeModelTransportBaseUrl(api, value.trim())) ?? "")
    : "";
}

export function modelTransportRoutesPhysicallyMatch(
  catalogRoute: ModelTransportRoute,
  configuredRoute: ModelTransportRoute,
): boolean {
  const catalogApi = normalizeApi(catalogRoute.api);
  const configuredApi = normalizeApi(configuredRoute.api) || catalogApi;
  const catalogBaseUrl = normalizeBaseUrl(catalogRoute.baseUrl, catalogApi);
  return (
    configuredApi === catalogApi &&
    (normalizeBaseUrl(configuredRoute.baseUrl, configuredApi) || catalogBaseUrl) === catalogBaseUrl
  );
}

export function modelTransportRoutesMatch(
  catalogRoute: ModelTransportRoute,
  configuredRoute: ModelTransportRoute,
  capturedOwners?: PluginMetadataSnapshotOwnerMaps,
): boolean {
  if (modelTransportRoutesPhysicallyMatch(catalogRoute, configuredRoute)) {
    return true;
  }
  const api = normalizeApi(catalogRoute.api);
  if ((normalizeApi(configuredRoute.api) || api) !== api) {
    return false;
  }
  const catalogBaseUrl = normalizeBaseUrl(catalogRoute.baseUrl, api);
  const configuredBaseUrl = normalizeBaseUrl(configuredRoute.baseUrl, api);
  if (!catalogBaseUrl || !configuredBaseUrl) {
    return false;
  }
  const endpoints = resolveRouteOwners(capturedOwners)?.providerEndpoints ?? [];
  const catalogClass = providerEndpointClass(catalogBaseUrl, endpoints);
  return (
    catalogClass !== undefined &&
    catalogClass !== "custom" &&
    providerEndpointClass(configuredBaseUrl, endpoints) === catalogClass
  );
}

function resolveRouteOwners(
  capturedOwners?: PluginMetadataSnapshotOwnerMaps,
): PluginMetadataSnapshotOwnerMaps | undefined {
  // A captured catalog can disagree with the active generation, including having
  // no endpoint declarations at all. Never borrow another generation’s routes.
  return (
    capturedOwners ??
    (
      snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.({
        allowWorkspaceScopedSnapshot: true,
      }) ?? snapshotReaderSlot.loadPluginMetadataSnapshot?.({ config: {} })
    )?.owners
  );
}

function providerEndpointClass(
  baseUrl: string,
  endpoints: NonNullable<PluginMetadataSnapshotOwnerMaps["providerEndpoints"]>,
): string | undefined {
  const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
  const normalizedBaseUrl = baseUrl.toLowerCase();
  return endpoints.find((endpoint) =>
    matchesPluginProviderEndpoint(endpoint, { host, normalizedBaseUrl }),
  )?.endpointClass;
}

function isOperatorOwnedStreamingUsageRoute(params: {
  provider?: string;
  route: ModelTransportRoute;
  owners?: PluginMetadataSnapshotOwnerMaps;
}): boolean {
  const api = normalizeApi(params.route.api);
  const baseUrl = normalizeBaseUrl(params.route.baseUrl, api);
  const provider = params.provider ? normalizeProviderId(params.provider) : "";
  const owners =
    api === "openai-completions" && baseUrl && provider
      ? resolveRouteOwners(params.owners)
      : undefined;
  if (
    !owners ||
    owners.modelCatalogProviders.has(provider) ||
    owners.providerRequests?.get(provider)?.openAICompletions?.supportsStreamingUsage !== undefined
  ) {
    return false;
  }
  const endpointClass = providerEndpointClass(baseUrl, owners.providerEndpoints ?? []);
  return endpointClass === undefined || endpointClass === "custom";
}

export function resolveUniqueCatalogModelRoute<T extends ModelTransportRoute>(
  catalogRoutes: readonly T[] | undefined,
  configuredRoute: ModelTransportRoute,
): T | undefined {
  let match: T | undefined;
  for (const route of catalogRoutes ?? []) {
    if (!modelTransportRoutesPhysicallyMatch(route, configuredRoute)) {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = route;
  }
  return match;
}

export function withOperatorStreamingUsage(
  compat: ModelCompatConfig | undefined,
  params: {
    provider?: string;
    owners?: PluginMetadataSnapshotOwnerMaps;
    catalogCompat?: ModelCompatConfig;
    configuredCompat?: ModelCompatConfig;
    configuredRoute?: ModelTransportRoute;
  },
): ModelCompatConfig | undefined {
  const value = params.configuredCompat?.supportsUsageInStreaming;
  if (
    typeof value !== "boolean" ||
    params.catalogCompat?.supportsUsageInStreaming !== undefined ||
    compat?.supportsUsageInStreaming === value ||
    !isOperatorOwnedStreamingUsageRoute({
      provider: params.provider,
      route: params.configuredRoute ?? {},
      owners: params.owners,
    })
  ) {
    return compat;
  }
  return { ...compat, supportsUsageInStreaming: value };
}
