import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeLowercaseStringOrEmpty as normalizeApi } from "@openclaw/normalization-core/string-coerce";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import {
  copyProfileDefaultOrigin,
  mergeProfileDefaultOrigin,
} from "../plugins/provider-manifest-defaults.js";

type ModelTransportRoute = {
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
  return (
    configuredApi === catalogApi &&
    (normalizeBaseUrl(configuredRoute.baseUrl, configuredApi) || catalogBaseUrl) === catalogBaseUrl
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

/**
 * Configured effort facts (list, map or support flag) replace a profile the catalog row owns,
 * unless config states its own ladder or default, so the provider derives the ladder from them.
 */
export function withoutOverriddenThinkingProfile(
  catalogCompat: ModelCompatConfig | undefined,
  configuredCompat: ModelCompatConfig | undefined,
): ModelCompatConfig | undefined {
  const declaresEfforts =
    configuredCompat?.supportedReasoningEfforts !== undefined ||
    configuredCompat?.supportsReasoningEffort !== undefined ||
    configuredCompat?.reasoningEffortMap !== undefined;
  if (!catalogCompat || !declaresEfforts || ownsThinkingProfile(configuredCompat)) {
    return catalogCompat;
  }
  const { defaultThinkingLevel: _default, thinkingLevels: _levels, ...rest } = catalogCompat;
  return copyProfileDefaultOrigin(rest, undefined);
}

/** Catalogs own route defaults; operator reasoning declarations take precedence. */
export function resolveCatalogOwnedModelCompat(params: {
  catalogRoute?: ModelTransportRoute;
  catalogCompat?: ModelCompatConfig;
  configuredRoute?: ModelTransportRoute;
  configuredCompat?: ModelCompatConfig;
  routeMatches?: boolean;
}): ModelCompatConfig | undefined {
  const routeMatches =
    params.routeMatches ??
    (params.catalogRoute !== undefined &&
      modelTransportRoutesMatch(params.catalogRoute, params.configuredRoute ?? {}));
  if (!params.catalogRoute || !routeMatches) {
    return params.configuredCompat;
  }
  const configured = params.configuredCompat;
  // Thinking-profile settings a config states explicitly win over the catalog's.
  const thinkingOverrides = Object.fromEntries(
    (
      [
        "defaultThinkingLevel",
        "thinkingLevels",
        "adaptiveThinking",
        "thinkingRequired",
        "thinkingLevelLabels",
      ] as const
    ).flatMap((key) => (configured?.[key] === undefined ? [] : [[key, configured[key]]])),
  );
  const efforts = configured?.supportedReasoningEfforts;
  if (
    efforts === undefined &&
    configured?.supportsReasoningEffort === undefined &&
    configured?.reasoningEffortMap === undefined
  ) {
    return Object.keys(thinkingOverrides).length > 0
      ? mergeProfileDefaultOrigin(
          { ...params.catalogCompat, ...thinkingOverrides },
          params.catalogCompat,
          configured,
        )
      : params.catalogCompat;
  }
  return mergeProfileDefaultOrigin(
    {
      ...withoutOverriddenThinkingProfile(params.catalogCompat, configured),
      ...(efforts !== undefined
        ? { supportedReasoningEfforts: efforts, supportsReasoningEffort: efforts.length > 0 }
        : configured?.supportsReasoningEffort !== false &&
            (Object.keys(configured?.reasoningEffortMap ?? {}).length > 0 ||
              (configured?.supportsReasoningEffort === true &&
                params.catalogCompat?.supportedReasoningEfforts?.length === 0))
          ? { supportedReasoningEfforts: undefined, supportsReasoningEffort: true }
          : {}),
      ...(configured?.supportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: configured.supportsReasoningEffort }
        : {}),
      ...(configured?.reasoningEffortMap !== undefined
        ? { reasoningEffortMap: configured.reasoningEffortMap }
        : {}),
      ...thinkingOverrides,
    },
    params.catalogCompat,
    configured,
  );
}
