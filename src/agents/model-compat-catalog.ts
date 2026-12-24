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
  const endpoints = resolveProviderEndpoints(capturedOwners) ?? [];
  const catalogClass = providerEndpointClass(catalogBaseUrl, endpoints);
  return (
    catalogClass !== undefined &&
    catalogClass !== "custom" &&
    providerEndpointClass(configuredBaseUrl, endpoints) === catalogClass
  );
}

function resolveProviderEndpoints(capturedOwners?: PluginMetadataSnapshotOwnerMaps) {
  // A captured catalog can disagree with the active generation, including having
  // no endpoint declarations at all. Never borrow another generation’s routes.
  const owners =
    capturedOwners ??
    (
      snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.({
        allowWorkspaceScopedSnapshot: true,
      }) ?? snapshotReaderSlot.loadPluginMetadataSnapshot?.({ config: {} })
    )?.owners;
  return owners?.providerEndpoints;
}

function providerEndpointClass(
  baseUrl: string,
  endpoints: NonNullable<ReturnType<typeof resolveProviderEndpoints>>,
): string | undefined {
  const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
  const normalizedBaseUrl = baseUrl.toLowerCase();
  return endpoints.find((endpoint) =>
    matchesPluginProviderEndpoint(endpoint, { host, normalizedBaseUrl }),
  )?.endpointClass;
}

function isCustomModelTransportRoute(route: ModelTransportRoute): boolean {
  const baseUrl = normalizeBaseUrl(route.baseUrl, normalizeApi(route.api));
  const endpoints = baseUrl ? resolveProviderEndpoints() : undefined;
  if (!baseUrl || !endpoints) {
    return false;
  }
  const endpointClass = providerEndpointClass(baseUrl, endpoints);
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

const OPERATOR_DECLARED_TRANSPORT_COMPAT_KEYS = ["supportsUsageInStreaming"] as const;

export function withOperatorTransportCapabilities(
  compat: ModelCompatConfig | undefined,
  params: {
    catalogCompat?: ModelCompatConfig;
    configuredCompat?: ModelCompatConfig;
    configuredRoute?: ModelTransportRoute;
  },
): ModelCompatConfig | undefined {
  const declared: Pick<
    ModelCompatConfig,
    (typeof OPERATOR_DECLARED_TRANSPORT_COMPAT_KEYS)[number]
  > = {};
  for (const key of OPERATOR_DECLARED_TRANSPORT_COMPAT_KEYS) {
    const value = params.configuredCompat?.[key];
    if (
      typeof value === "boolean" &&
      params.catalogCompat?.[key] === undefined &&
      compat?.[key] !== value
    ) {
      declared[key] = value;
    }
  }
  if (
    Object.keys(declared).length === 0 ||
    !isCustomModelTransportRoute(params.configuredRoute ?? {})
  ) {
    return compat;
  }
  return { ...compat, ...declared };
}
