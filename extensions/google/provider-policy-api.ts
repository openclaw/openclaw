import type {
  ModelProviderConfig,
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { GOOGLE_PLAN_MODEL_IDS, GOOGLE_PLAN_ONLY_MODEL_IDS } from "./plan-models.js";
import { normalizeGoogleProviderConfig } from "./provider-policy.js";
import { isOfficialGoogleAiStudioBaseUrl } from "./src/google-api-base-url.js";

export { resolveGoogleThinkingProfile as resolveThinkingProfile } from "./provider-policy.js";
export { resolveGoogleFastModeSupport as resolveFastModeSupport } from "./provider-policy.js";

export function normalizeConfig(params: { provider: string; providerConfig: ModelProviderConfig }) {
  return normalizeGoogleProviderConfig(params.provider, params.providerConfig);
}

const AI_STUDIO_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/**
 * One `google` model ref, two billing routes: the Google AI Ultra plan (OAuth) and a Gemini API
 * key. A plan turn never moves to the paid key, or back, unless the user ordered both
 * (Google: on a daily limit, never silently switch providers).
 */
export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  const modelId = context.modelId?.replace(/^google\//, "");
  // Authored endpoints (proxies, Vertex) and non-chat operations keep today's single route.
  if (
    context.provider !== "google" ||
    !modelId ||
    !GOOGLE_PLAN_MODEL_IDS.has(modelId) ||
    context.capability ||
    [context.configuredModel?.baseUrl, context.configuredProvider?.baseUrl].some(
      (baseUrl) => typeof baseUrl === "string" && !isOfficialGoogleAiStudioBaseUrl(baseUrl),
    )
  ) {
    return null;
  }
  const route = (authRequirement: ProviderModelRouteCandidate["authRequirement"]) =>
    ({
      api: "google-interactions",
      baseUrl: AI_STUDIO_BASE_URL,
      authRequirement,
      requestTransportOverrides: context.requestTransportOverrides ?? "none",
    }) satisfies ProviderModelRouteCandidate;
  const plan = route("subscription");
  if (GOOGLE_PLAN_ONLY_MODEL_IDS.has(modelId)) {
    return { kind: "routes", routes: [plan] };
  }
  const requirement = context.routeIntent?.authRequirement;
  if (requirement && context.routeIntent?.source === "explicit") {
    return { kind: "routes", routes: [route(requirement)] };
  }
  return {
    kind: "routes",
    routes: [plan, route("api-key")],
    preferredAuthRequirement: "subscription",
    keepAuthRequirement: true,
  };
}
