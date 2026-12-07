import { normalizeLowercaseStringOrEmpty as normalizeApi } from "@openclaw/normalization-core/string-coerce";

export type ModelTransportRoute = {
  api?: unknown;
  baseUrl?: unknown;
  alternateBaseUrls?: readonly string[];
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
  if (configuredApi !== catalogApi) {
    return false;
  }
  const catalogBaseUrl = normalizeBaseUrl(catalogRoute.baseUrl, catalogApi);
  const configuredBaseUrl = normalizeBaseUrl(configuredRoute.baseUrl, configuredApi);
  if (!configuredBaseUrl || configuredBaseUrl === catalogBaseUrl) {
    return true;
  }
  return Boolean(
    catalogBaseUrl &&
    catalogRoute.alternateBaseUrls?.some(
      (alternate) => normalizeBaseUrl(alternate, catalogApi) === configuredBaseUrl,
    ),
  );
}

/**
 * Attaches provider-declared equivalent native base URLs only when `route.baseUrl`
 * belongs to that native endpoint set, so custom/proxy rows never inherit them.
 */
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T,
  declaredBaseUrls: readonly string[] | undefined,
): T & { alternateBaseUrls?: readonly string[] };
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T | undefined,
  declaredBaseUrls: readonly string[] | undefined,
): (T & { alternateBaseUrls?: readonly string[] }) | undefined;
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T | undefined,
  declaredBaseUrls: readonly string[] | undefined,
): (T & { alternateBaseUrls?: readonly string[] }) | undefined {
  if (!route || !declaredBaseUrls?.length) {
    return route;
  }
  const api = normalizeApi(route.api);
  const routeBaseUrl = normalizeBaseUrl(route.baseUrl, api);
  if (
    !routeBaseUrl ||
    !declaredBaseUrls.some((candidate) => normalizeBaseUrl(candidate, api) === routeBaseUrl)
  ) {
    return route;
  }
  const alternateBaseUrls = route.alternateBaseUrls?.length
    ? [...route.alternateBaseUrls, ...declaredBaseUrls]
    : declaredBaseUrls;
  return { ...route, alternateBaseUrls };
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
