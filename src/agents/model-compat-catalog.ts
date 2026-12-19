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
  // A captured catalog can disagree with the active generation, including having
  // no endpoint declarations at all. Never borrow another generation’s routes.
  const owners =
    capturedOwners ??
    (
      snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.({
        allowWorkspaceScopedSnapshot: true,
      }) ?? snapshotReaderSlot.loadPluginMetadataSnapshot?.({ config: {} })
    )?.owners;
  const endpoints = owners?.providerEndpoints ?? [];
  const endpointClass = (baseUrl: string) => {
    const host = URL.parse(baseUrl)?.hostname.toLowerCase() ?? "";
    const normalizedBaseUrl = baseUrl.toLowerCase();
    return endpoints.find((endpoint) =>
      matchesPluginProviderEndpoint(endpoint, { host, normalizedBaseUrl }),
    )?.endpointClass;
  };
  const catalogClass = endpointClass(catalogBaseUrl);
  return (
    catalogClass !== undefined &&
    catalogClass !== "custom" &&
    endpointClass(configuredBaseUrl) === catalogClass
  );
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

/**
 * Transport capabilities only the operator can know for a proxy route. Live inventory
 * discovery (for example a proxy's `/v1/models`) reports which models exist, not what the
 * proxy supports, so a discovered row must not override these declarations.
 */
const OPERATOR_DECLARED_TRANSPORT_COMPAT_KEYS = ["supportsUsageInStreaming"] as const;

/** Reapply the operator's declared transport capabilities over a discovery-owned compat. */
export function withOperatorTransportCapabilities(
  compat: ModelCompatConfig | undefined,
  configured: ModelCompatConfig | null | undefined,
): ModelCompatConfig | undefined {
  let result = compat;
  for (const key of OPERATOR_DECLARED_TRANSPORT_COMPAT_KEYS) {
    const value = configured?.[key];
    if (typeof value === "boolean" && result?.[key] !== value) {
      result = { ...result, [key]: value };
    }
  }
  return result;
}
