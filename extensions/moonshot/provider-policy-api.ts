// Moonshot policy module exposes model-specific thinking controls and regional routes before runtime registration.
import type {
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const MOONSHOT_CN_BASE_URL = "https://api.moonshot.cn/v1";

const MODELS = manifest.modelCatalog.providers.moonshot.models;
// Rows that cannot turn thinking off own their profile (compat.defaultThinkingLevel).
const ALWAYS_THINKING_MODEL_IDS = new Set(
  MODELS.filter((row) => row.compat.thinkingRequired).map((row) => row.id),
);
// Released readers drop `video` from hosted rows, so native video is read from the bundled row.
const NATIVE_VIDEO_MODEL_IDS = new Set(
  MODELS.filter((row) => row.input.includes("video")).map((row) => row.id),
);

function normalizeNativeMoonshotBaseUrl(baseUrl: unknown): string | null {
  if (typeof baseUrl !== "string") {
    return null;
  }
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname !== "/v1" && url.pathname !== "/v1/")
  ) {
    return null;
  }
  if (url.hostname === "api.moonshot.ai") {
    return MOONSHOT_BASE_URL;
  }
  if (url.hostname === "api.moonshot.cn") {
    return MOONSHOT_CN_BASE_URL;
  }
  return null;
}

export function isNativeMoonshotBaseUrl(baseUrl: string | undefined): boolean {
  return normalizeNativeMoonshotBaseUrl(baseUrl) !== null;
}

export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  if (context.provider !== "moonshot" || context.capability) {
    return null;
  }
  const configuredApi = context.configuredModel?.api ?? context.configuredProvider?.api;
  if (configuredApi && configuredApi !== "openai-completions") {
    return null;
  }
  const configuredModelBaseUrl =
    typeof context.configuredModel?.baseUrl === "string"
      ? context.configuredModel.baseUrl.trim()
      : "";
  const configuredProviderBaseUrl =
    typeof context.configuredProvider?.baseUrl === "string"
      ? context.configuredProvider.baseUrl.trim()
      : "";
  const effectiveBaseUrl = configuredModelBaseUrl || configuredProviderBaseUrl;
  const route = (baseUrl: string): ProviderModelRouteCandidate => ({
    api: "openai-completions",
    baseUrl,
    authRequirement: "api-key",
    requestTransportOverrides: context.requestTransportOverrides ?? "none",
  });
  if (effectiveBaseUrl) {
    const nativeBaseUrl = normalizeNativeMoonshotBaseUrl(effectiveBaseUrl);
    return nativeBaseUrl ? { kind: "routes", routes: [route(nativeBaseUrl)] } : null;
  }
  if (context.observedRoutes && context.observedRoutes.length > 0) {
    const compatibleObserved = context.observedRoutes.filter(
      (candidate) => !candidate.api || candidate.api === "openai-completions",
    );
    if (compatibleObserved.length === 0) {
      return null;
    }
    const observedWithBaseUrl = compatibleObserved.filter(
      (candidate) => typeof candidate.baseUrl === "string" && candidate.baseUrl.trim().length > 0,
    );
    if (observedWithBaseUrl.length > 0) {
      const nativeObservedBaseUrls: string[] = [];
      for (const candidate of observedWithBaseUrl) {
        const nativeBaseUrl = normalizeNativeMoonshotBaseUrl(candidate.baseUrl);
        if (nativeBaseUrl && !nativeObservedBaseUrls.includes(nativeBaseUrl)) {
          nativeObservedBaseUrls.push(nativeBaseUrl);
        }
      }
      const [first, ...rest] = nativeObservedBaseUrls;
      return first ? { kind: "routes", routes: [route(first), ...rest.map(route)] } : null;
    }
  }
  return {
    kind: "routes",
    routes: [route(MOONSHOT_BASE_URL), route(MOONSHOT_CN_BASE_URL)],
  };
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
