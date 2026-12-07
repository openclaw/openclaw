// Moonshot policy module exposes model routes and thinking controls before runtime registration.
import type {
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const MOONSHOT_CN_BASE_URL = "https://api.moonshot.cn/v1";
/** Official endpoints that serve the same model catalog. */
const NATIVE_BASE_URLS = [MOONSHOT_BASE_URL, MOONSHOT_CN_BASE_URL];
/** The only transport this provider's native endpoints serve. */
const NATIVE_API = "openai-completions";

const MODELS = manifest.modelCatalog.providers.moonshot.models;
// Rows that cannot turn thinking off own their profile (compat.defaultThinkingLevel).
const ALWAYS_THINKING_MODEL_IDS = new Set(
  MODELS.filter((row) => row.compat.thinkingRequired).map((row) => row.id),
);
// Released readers drop `video` from hosted rows, so native video is read from the bundled row.
const NATIVE_VIDEO_MODEL_IDS = new Set(
  MODELS.filter((row) => row.input.includes("video")).map((row) => row.id),
);

export function isNativeMoonshotBaseUrl(baseUrl: string | undefined): boolean {
  return canonicalNativeMoonshotBaseUrl(baseUrl) !== null;
}

/** Canonical official endpoint for a native Moonshot base URL; null for anything else. */
function canonicalNativeMoonshotBaseUrl(baseUrl: unknown): string | null {
  if (typeof baseUrl !== "string") {
    return null;
  }
  const trimmed = baseUrl.trim();
  return (
    NATIVE_BASE_URLS.find((official) => trimmed === official || trimmed === `${official}/`) ?? null
  );
}

/**
 * The bundled catalog ships the global (.ai) endpoint, and the `api-key-cn` onboarding route
 * writes a connection-only China (.cn) provider entry whose merge-mode model rows stay empty.
 * Declare the selected native endpoint as the provider-owned route for Moonshot models so runtime
 * resolution accepts it without generated catalog rows in the saved config. Live discovery is
 * enabled for this provider, so model identity is not gated on the bundled catalog rows.
 *
 * Authored configuration owns endpoint precedence: the model row first, then the provider entry,
 * then observed route facts. The first source that names an endpoint decides it, so a custom
 * endpoint (proxy, gateway) keeps its own route instead of being replaced by a native endpoint
 * from a lower-precedence source.
 */
export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  if (context.provider !== "moonshot" || context.capability) {
    return null;
  }
  // This provider owns one transport; an explicitly configured different API keeps its own route.
  const configuredApi = context.configuredModel?.api ?? context.configuredProvider?.api;
  if (configuredApi && configuredApi !== NATIVE_API) {
    return null;
  }
  const baseUrl = effectiveEndpointCandidates(context)
    .map((candidate) => canonicalNativeMoonshotBaseUrl(candidate))
    .find((candidate): candidate is string => candidate !== null);
  if (!baseUrl) {
    return null;
  }
  const route = (nativeBaseUrl: string): ProviderModelRouteCandidate => ({
    api: NATIVE_API,
    baseUrl: nativeBaseUrl,
    authRequirement: "api-key",
    requestTransportOverrides: context.requestTransportOverrides ?? "none",
  });
  // A model-less probe with no observed facts canonicalizes endpoint spelling: both official
  // regions serve the same catalog, so a row on one native endpoint backs a selected route on
  // the sibling instead of losing its metadata donor.
  if (!context.modelId?.trim()) {
    if (context.observedRoutes?.length || context.routeIntent) {
      return null;
    }
    return {
      kind: "routes",
      routes: [route(MOONSHOT_BASE_URL), route(MOONSHOT_CN_BASE_URL)],
    };
  }
  return { kind: "routes", routes: [route(baseUrl)] };
}

/**
 * Endpoint sources in precedence order: the authored model row, then the provider entry, then
 * observed route facts. Only the first source that names an endpoint is consulted, so a custom
 * endpoint is never replaced by a native one from a lower-precedence source.
 */
function effectiveEndpointCandidates(context: ProviderResolveModelRoutesContext): string[] {
  const namesEndpoint = (candidate: unknown): candidate is string =>
    typeof candidate === "string" && candidate.trim() !== "";
  const modelBaseUrl = context.configuredModel?.baseUrl;
  if (namesEndpoint(modelBaseUrl)) {
    return [modelBaseUrl];
  }
  const providerBaseUrl = context.configuredProvider?.baseUrl;
  if (namesEndpoint(providerBaseUrl)) {
    return [providerBaseUrl];
  }
  return (context.observedRoutes ?? []).map((route) => route.baseUrl).filter(namesEndpoint);
}

export function isMoonshotK3NativeVideoRoute(route: {
  provider?: string;
  modelId?: string;
  api?: string;
  baseUrl?: string;
}): boolean {
  return (
    route.provider === "moonshot" &&
    NATIVE_VIDEO_MODEL_IDS.has(route.modelId ?? "") &&
    route.api === "openai-completions" &&
    isNativeMoonshotBaseUrl(route.baseUrl)
  );
}

export function isMoonshotAlwaysThinkingModelId(modelId: string): boolean {
  return ALWAYS_THINKING_MODEL_IDS.has(modelId.trim().toLowerCase());
}

export function resolveThinkingProfile() {
  return {
    levels: [
      { id: "off" as const, label: "off" },
      { id: "low" as const, label: "on" },
    ],
    defaultLevel: "off" as const,
  };
}
