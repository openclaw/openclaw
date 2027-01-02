import type {
  ModelProviderConfig,
  ProviderModelRouteCandidate,
  ProviderModelRouteResolution,
  ProviderResolveModelRoutesContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { GOOGLE_NATIVE_VIDEO_MIME } from "./native-video.js";
import { GOOGLE_PLAN_MODEL_IDS } from "./plan-models.js";
import { isGoogleGeminiTextModelId, resolveGoogleModelApi } from "./provider-models.js";
import { normalizeGoogleProviderConfig } from "./provider-policy.js";
import {
  DEFAULT_GOOGLE_API_BASE_URL,
  isGoogleVertexBaseUrl,
  isOfficialGoogleAiStudioBaseUrl,
} from "./src/google-api-base-url.js";

export { resolveGoogleThinkingProfile as resolveThinkingProfile } from "./provider-policy.js";
export { resolveGoogleFastModeSupport as resolveFastModeSupport } from "./provider-policy.js";
export { resolveModelAuthPolicy } from "./model-auth-policy.js";

export function normalizeConfig(params: { provider: string; providerConfig: ModelProviderConfig }) {
  return normalizeGoogleProviderConfig(params.provider, params.providerConfig);
}

export function supportsNativeAudioInput(ctx: {
  provider: string;
  modelId: string;
  api: string;
  baseUrl?: string;
}): boolean {
  if (!isGoogleGeminiTextModelId(ctx.modelId)) {
    return false;
  }
  if (ctx.provider === "google") {
    return (
      isOfficialGoogleAiStudioBaseUrl(ctx.baseUrl) &&
      (ctx.api === "google-interactions" ||
        ctx.api === "google-generative-ai" ||
        ctx.api === "openclaw-google-generative-ai-transport")
    );
  }
  if (ctx.provider === "google-vertex") {
    return ctx.api === "google-vertex" && (!ctx.baseUrl || isGoogleVertexBaseUrl(ctx.baseUrl));
  }
  return false;
}

export function supportsNativeVideoInput(ctx: {
  provider: string;
  modelId: string;
  api: string;
  baseUrl?: string;
  mimeType?: string;
  forDescriptionSkip?: boolean;
  catalogRoute?: { providerConfig?: ModelProviderConfig };
}): boolean {
  // GenerateContent may drop even the current clip when retained images fill the request.
  // Preprocessing cannot see that history, so keep its description as a fallback.
  if (
    ctx.forDescriptionSkip &&
    (ctx.catalogRoute
      ? resolveGoogleModelApi({ ...ctx, providerConfig: ctx.catalogRoute.providerConfig })
      : ctx.api) !== "google-interactions"
  ) {
    return false;
  }
  return (
    ctx.provider === "google" &&
    (ctx.mimeType === undefined || GOOGLE_NATIVE_VIDEO_MIME.has(ctx.mimeType)) &&
    supportsNativeAudioInput(ctx)
  );
}

export function resolveModelRoutes(
  context: ProviderResolveModelRoutesContext,
): ProviderModelRouteResolution | null {
  const modelId = context.modelId?.replace(/^google\//, "");
  if (
    context.provider !== "google" ||
    !modelId ||
    context.capability ||
    [context.configuredModel?.baseUrl, context.configuredProvider?.baseUrl].some(
      (baseUrl) => typeof baseUrl === "string" && !isOfficialGoogleAiStudioBaseUrl(baseUrl),
    )
  ) {
    return null;
  }
  const route = (
    authRequirement: ProviderModelRouteCandidate["authRequirement"],
    api: ProviderModelRouteCandidate["api"] = "google-interactions",
  ) =>
    ({
      api,
      baseUrl: DEFAULT_GOOGLE_API_BASE_URL,
      authRequirement,
      requestTransportOverrides: context.requestTransportOverrides ?? "none",
    }) satisfies ProviderModelRouteCandidate;
  const plan = route("subscription");
  const apiKey = route(
    "api-key",
    context.configuredModel?.api ??
      context.configuredProvider?.api ??
      (isGoogleGeminiTextModelId(modelId) ? "google-interactions" : "google-generative-ai"),
  );
  if (!GOOGLE_PLAN_MODEL_IDS.has(modelId)) {
    return { kind: "routes", routes: [apiKey] };
  }
  const requirement = context.routeIntent?.authRequirement;
  if (requirement && context.routeIntent?.source === "explicit") {
    return { kind: "routes", routes: [requirement === "api-key" ? apiKey : plan] };
  }
  return {
    kind: "routes",
    routes: [plan, apiKey],
    preferredAuthRequirement: "subscription",
    keepAuthRequirement: true,
  };
}
