// Moonshot policy module exposes model routes and thinking controls before runtime registration.
import type {
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import manifest from "./openclaw.plugin.json" with { type: "json" };

export const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";
export const MOONSHOT_CN_BASE_URL = "https://api.moonshot.cn/v1";

const MODELS = manifest.modelCatalog.providers.moonshot.models;
const CATALOG_MODEL_IDS = new Set(MODELS.map((row) => row.id));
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
    [MOONSHOT_BASE_URL, MOONSHOT_CN_BASE_URL].find(
      (official) => trimmed === official || trimmed === `${official}/`,
    ) ?? null
  );
}

/**
 * The bundled catalog ships the global (.ai) endpoint, and the `api-key-cn` onboarding route
 * writes a connection-only China (.cn) provider entry whose merge-mode model rows stay empty.
 * Declare the selected native endpoint as the provider-owned route for bundled Kimi models so
 * runtime resolution accepts it without generated catalog rows in the saved config.
 */
export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  const modelId = context.modelId?.trim();
  if (context.provider !== "moonshot" || context.capability || !modelId) {
    return null;
  }
  if (!CATALOG_MODEL_IDS.has(modelId)) {
    return null;
  }
  const baseUrl =
    context.observedRoutes
      ?.map((route) => canonicalNativeMoonshotBaseUrl(route.baseUrl))
      .find((candidate): candidate is string => candidate !== null) ??
    canonicalNativeMoonshotBaseUrl(context.configuredModel?.baseUrl) ??
    canonicalNativeMoonshotBaseUrl(context.configuredProvider?.baseUrl);
  if (!baseUrl) {
    return null;
  }
  return {
    kind: "routes",
    routes: [
      {
        api: "openai-completions",
        baseUrl,
        authRequirement: "api-key",
        requestTransportOverrides: context.requestTransportOverrides ?? "none",
      },
    ],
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
