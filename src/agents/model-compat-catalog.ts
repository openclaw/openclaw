import { normalizeLowercaseStringOrEmpty as normalizeApi } from "@openclaw/normalization-core/string-coerce";
import { snapshotReaderSlot } from "../plugins/plugin-metadata-snapshot-readers.js";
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

export function modelTransportRoutesMatch(
  catalogRoute: ModelTransportRoute,
  configuredRoute: ModelTransportRoute,
): boolean {
  const catalogApi = normalizeApi(catalogRoute.api);
  const configuredApi = normalizeApi(configuredRoute.api) || catalogApi;
  const catalogBaseUrl = normalizeBaseUrl(catalogRoute.baseUrl, catalogApi);
  const configuredBaseUrl = normalizeBaseUrl(configuredRoute.baseUrl, configuredApi);
  if (configuredApi !== catalogApi || !configuredBaseUrl || configuredBaseUrl === catalogBaseUrl) {
    return configuredApi === catalogApi;
  }
  const endpoints =
    (
      snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.({
        allowWorkspaceScopedSnapshot: true,
      }) ?? snapshotReaderSlot.loadPluginMetadataSnapshot?.({ config: {} })
    )?.owners.providerEndpoints ?? [];
  const endpointClass = (baseUrl: string) => {
    const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
    const normalizedBaseUrl = baseUrl.toLowerCase();
    return endpoints.find((endpoint) =>
      matchesPluginProviderEndpoint(endpoint, { host, normalizedBaseUrl }),
    )?.endpointClass;
  };
  const catalogClass = catalogBaseUrl ? endpointClass(catalogBaseUrl) : undefined;
  return (
    catalogClass !== undefined &&
    catalogClass !== "custom" &&
    endpointClass(configuredBaseUrl) === catalogClass
  );
}

/** Returns one unambiguous physical catalog route for destructive config cleanup. */
export function resolveUniqueCatalogModelRoute<T extends ModelTransportRoute>(
  catalogRoutes: readonly T[] | undefined,
  configuredRoute: ModelTransportRoute,
): T | undefined {
  let match: T | undefined;
  for (const route of catalogRoutes ?? []) {
    if (!modelTransportRoutesMatch(route, configuredRoute)) {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = route;
  }
  return match;
}
