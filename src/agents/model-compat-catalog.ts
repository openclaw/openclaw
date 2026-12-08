import { normalizeLowercaseStringOrEmpty as normalizeApi } from "@openclaw/normalization-core/string-coerce";

export type ModelTransportRoute = {
  api?: unknown;
  baseUrl?: unknown;
  primaryBaseUrl?: string;
  alternateBaseUrls?: readonly string[];
};

type ModelTransportRouteMatch = "none" | "exact" | "alternate";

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

export function classifyModelTransportRouteMatch(
  catalogRoute: ModelTransportRoute,
  configuredRoute: ModelTransportRoute,
): ModelTransportRouteMatch {
  const catalogApi = normalizeApi(catalogRoute.api);
  const configuredApi = normalizeApi(configuredRoute.api) || catalogApi;
  if (configuredApi !== catalogApi) {
    return "none";
  }
  const catalogBaseUrl = normalizeBaseUrl(catalogRoute.baseUrl, catalogApi);
  const primaryBaseUrl =
    normalizeBaseUrl(catalogRoute.primaryBaseUrl, catalogApi) || catalogBaseUrl;
  const configuredBaseUrl = normalizeBaseUrl(configuredRoute.baseUrl, configuredApi);
  if (!configuredBaseUrl) {
    return catalogBaseUrl && primaryBaseUrl && catalogBaseUrl !== primaryBaseUrl
      ? "alternate"
      : "exact";
  }
  if (configuredBaseUrl === primaryBaseUrl) {
    return "exact";
  }
  if (
    primaryBaseUrl &&
    (configuredBaseUrl === catalogBaseUrl ||
      catalogRoute.alternateBaseUrls?.some(
        (alternate) => normalizeBaseUrl(alternate, catalogApi) === configuredBaseUrl,
      ))
  ) {
    return "alternate";
  }
  return "none";
}

export function modelTransportRoutesMatch(
  catalogRoute: ModelTransportRoute,
  configuredRoute: ModelTransportRoute,
): boolean {
  return classifyModelTransportRouteMatch(catalogRoute, configuredRoute) !== "none";
}

export type CatalogAlternateBaseUrls =
  | readonly string[]
  | { readonly api?: string; readonly baseUrls: readonly string[] };

/**
 * Attaches provider-declared equivalent native base URLs only when `route.baseUrl`
 * belongs to that native endpoint set and (when declared) `route.api` matches the
 * provider catalog's API, so custom/proxy rows and model-level API overrides never
 * inherit them.
 */
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T,
  declared: CatalogAlternateBaseUrls | undefined,
): T & { primaryBaseUrl?: string; alternateBaseUrls?: readonly string[] };
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T | undefined,
  declared: CatalogAlternateBaseUrls | undefined,
): (T & { primaryBaseUrl?: string; alternateBaseUrls?: readonly string[] }) | undefined;
export function withCatalogAlternateBaseUrls<T extends ModelTransportRoute>(
  route: T | undefined,
  declared: CatalogAlternateBaseUrls | undefined,
): (T & { primaryBaseUrl?: string; alternateBaseUrls?: readonly string[] }) | undefined {
  const routeSet = declared && "baseUrls" in declared ? declared : undefined;
  const declaredBaseUrls = declared
    ? "baseUrls" in declared
      ? declared.baseUrls
      : declared
    : undefined;
  if (!route || !declaredBaseUrls || declaredBaseUrls.length < 2) {
    return route;
  }
  const api = normalizeApi(route.api);
  if (routeSet && normalizeApi(routeSet.api) !== api) {
    return route;
  }
  const routeBaseUrl = normalizeBaseUrl(route.baseUrl, api);
  if (
    !routeBaseUrl ||
    !declaredBaseUrls.some((candidate) => normalizeBaseUrl(candidate, api) === routeBaseUrl)
  ) {
    return route;
  }
  const [primaryBaseUrl, ...declaredAlternates] = declaredBaseUrls;
  const alternateBaseUrls = route.alternateBaseUrls?.length
    ? [...new Set([...route.alternateBaseUrls, ...declaredAlternates])]
    : declaredAlternates;
  return { ...route, primaryBaseUrl, alternateBaseUrls };
}

/** Returns one unambiguous physical primary catalog route for destructive config cleanup. */
export function resolveUniqueCatalogModelRoute<T extends ModelTransportRoute>(
  catalogRoutes: readonly T[] | undefined,
  configuredRoute: ModelTransportRoute,
): T | undefined {
  let match: T | undefined;
  for (const route of catalogRoutes ?? []) {
    if (classifyModelTransportRouteMatch(route, configuredRoute) !== "exact") {
      continue;
    }
    if (match) {
      return undefined;
    }
    match = route;
  }
  return match;
}
