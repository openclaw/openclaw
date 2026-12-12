import { resolveModelServiceTierContextTokens } from "@openclaw/model-catalog-core/model-catalog-types";
/**
 * OpenAI Responses payload policy.
 * Classifies endpoint capabilities and applies store, prompt-cache,
 * service-tier, and reasoning payload rules.
 */
import {
  normalizeFastMode,
  normalizeOptionalLowercaseString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { supportsOpenAIReasoningEffort } from "../providers/openai-reasoning-effort.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
import { supportsNativeOpenAIResponsesEndpoint } from "./openai-responses-endpoint.js";

type OpenAIResponsesPayloadModel = {
  api?: unknown;
  baseUrl?: unknown;
  id?: unknown;
  provider?: unknown;
  contextTokens?: unknown;
  contextWindow?: unknown;
  compat?: unknown;
  thinkingLevelMap?: unknown;
};

type OpenAIResponsesPayloadPolicy = {
  allowsServiceTier: boolean;
  defaultManagedReasoningEffort: "none" | undefined;
  explicitContinuationOptIn: boolean;
  explicitStore: boolean | undefined;
  shouldStripDisabledReasoningPayload: boolean;
  shouldStripInputStatus: boolean;
  shouldStripPromptCache: boolean;
  shouldStripStore: boolean;
  usesInstructionsField: boolean;
};

const OPENAI_RESPONSES_PROVIDERS = new Set(["openai", "azure-openai", "azure-openai-responses"]);
function resolveUrlHostname(value: unknown): string | undefined {
  const trimmed = readStringValue(value)?.trim();
  if (!trimmed) {
    return undefined;
  }
  return (URL.parse(trimmed) ?? URL.parse(`https://${trimmed}`))?.hostname.toLowerCase();
}

function resolveOpenAIResponsesEndpointClass(baseUrl: unknown) {
  const trimmed = readStringValue(baseUrl)?.trim();
  if (!trimmed) {
    return "default";
  }
  const host = resolveUrlHostname(trimmed);
  if (!host) {
    return "custom";
  }
  switch (host) {
    case "api.openai.com":
      return "openai-public";
    case "chatgpt.com":
      return "openai";
    case "api.x.ai":
      return "xai-native";
  }
  if (
    [
      ".openai.azure.com",
      ".cognitiveservices.azure.com",
      ".services.ai.azure.com",
      ".api.cognitive.microsoft.com",
    ].some((suffix) => host.endsWith(suffix))
  ) {
    return "azure-openai";
  }
  return "custom";
}

export function isOpenAIResponsesApi(api: string | null | undefined): boolean {
  return api != null && OPENAI_RESPONSES_APIS.has(api);
}

export function readCompatPayloadBoolean(
  compat: unknown,
  key:
    | "cachesInstructions"
    | "supportsInstructions"
    | "supportsPromptCacheKey"
    | "supportsResponsesContinuation"
    | "supportsStore"
    | "supportsTopP",
): boolean | undefined {
  if (!compat || typeof compat !== "object") {
    return undefined;
  }
  const value = (compat as Record<string, unknown>)[key];
  return typeof value === "boolean" ? value : undefined;
}

function resolveOpenAIResponsesPayloadCapabilities(model: OpenAIResponsesPayloadModel) {
  const provider = normalizeOptionalLowercaseString(model.provider);
  const api = normalizeOptionalLowercaseString(model.api);
  const isOpenAIProvider = provider === "openai";
  const endpointClass = resolveOpenAIResponsesEndpointClass(model.baseUrl);
  const isResponsesApi = isOpenAIResponsesApi(api);
  const usesConfiguredBaseUrl = endpointClass !== "default";
  const usesKnownNativeOpenAIEndpoint =
    endpointClass === "openai-public" ||
    endpointClass === "openai" ||
    endpointClass === "azure-openai";
  const usesKnownNativeOpenAIRoute =
    endpointClass === "default" ? provider === "openai" : usesKnownNativeOpenAIEndpoint;
  const usesExplicitProxyLikeEndpoint = usesConfiguredBaseUrl && !usesKnownNativeOpenAIEndpoint;
  // Only native OpenAI and xAI's main route have verified instructions support.
  // Azure remains distinct from native OpenAI for this capability; other routes
  // require compat.supportsInstructions to opt in after contract verification.
  const usesVerifiedNativeOpenAIRoute =
    endpointClass === "default"
      ? provider === "openai"
      : endpointClass === "openai-public" || endpointClass === "openai";
  const usesVerifiedInstructionsEndpoint =
    usesVerifiedNativeOpenAIRoute || endpointClass === "xai-native";
  const promptCacheKeySupport = readCompatPayloadBoolean(model.compat, "supportsPromptCacheKey");
  const shouldStripResponsesPromptCache =
    promptCacheKeySupport === true
      ? false
      : promptCacheKeySupport === false
        ? isResponsesApi
        : isResponsesApi && usesExplicitProxyLikeEndpoint;
  const supportsResponsesStoreField =
    readCompatPayloadBoolean(model.compat, "supportsStore") !== false && isResponsesApi;
  // Explicit model capability enables stored HTTP continuation on compatible routes.
  // Azure and ChatGPT transport contracts stay excluded by API/provider identity.
  const explicitContinuationOptIn =
    (api === "openai-responses" || api === "openclaw-openai-responses-transport") &&
    supportsResponsesStoreField &&
    provider !== "azure-openai" &&
    provider !== "azure-openai-responses" &&
    readCompatPayloadBoolean(model.compat, "supportsResponsesContinuation") === true;

  return {
    allowsOpenAIServiceTier:
      (provider === "openai" &&
        (api === "openai-responses" || api === "openclaw-openai-responses-transport")) ||
      (isOpenAIProvider &&
        (api === "openai-chatgpt-responses" ||
          api === "openclaw-openai-chatgpt-responses-transport") &&
        endpointClass === "openai"),
    allowsResponsesStore:
      supportsResponsesStoreField &&
      api !== "openai-chatgpt-responses" &&
      api !== "openclaw-openai-chatgpt-responses-transport" &&
      provider !== undefined &&
      OPENAI_RESPONSES_PROVIDERS.has(provider) &&
      usesKnownNativeOpenAIEndpoint,
    explicitContinuationOptIn,
    shouldStripResponsesPromptCache,
    supportsResponsesStoreField,
    usesKnownNativeOpenAIRoute,
    usesVerifiedInstructionsEndpoint,
  };
}

export type OpenAIServiceTier = "auto" | "default" | "flex" | "priority" | "ultrafast";

export function normalizeOpenAIServiceTier(value: unknown): OpenAIServiceTier | undefined {
  const normalized = normalizeOptionalLowercaseString(value);
  return normalized === "auto" ||
    normalized === "default" ||
    normalized === "flex" ||
    normalized === "priority" ||
    normalized === "ultrafast"
    ? normalized
    : undefined;
}

function resolveOpenAIRequestedServiceTier(
  extraParams?: Record<string, unknown>,
  serviceTiers?: readonly string[],
): OpenAIServiceTier | undefined {
  const explicitTier = normalizeOpenAIServiceTier(
    extraParams?.serviceTier ?? extraParams?.service_tier,
  );
  const rawFastMode = extraParams?.fastMode ?? extraParams?.fast_mode;
  const fastMode = normalizeFastMode(
    typeof rawFastMode === "function" ? rawFastMode() : rawFastMode,
  );
  // Authored tiers remain operator-owned; model restrictions apply to speed overrides.
  return fastMode === undefined || fastMode === "auto"
    ? explicitTier
    : fastMode === "ultrafast" && (!serviceTiers || serviceTiers.includes("ultrafast"))
      ? "ultrafast"
      : fastMode
        ? "priority"
        : explicitTier
          ? "default"
          : undefined;
}

/** The service tier a request on this route carries, by the precedence used at request egress. */
export function resolveOpenAIResponsesRequestServiceTier(
  model: OpenAIResponsesPayloadModel,
  extraParams?: Record<string, unknown>,
  serviceTiers?: readonly string[],
): OpenAIServiceTier | undefined {
  return resolveOpenAIResponsesPayloadCapabilities(model).allowsOpenAIServiceTier
    ? resolveOpenAIRequestedServiceTier(extraParams, serviceTiers)
    : undefined;
}

/** Resolve the same speed-override-before-default-tier precedence used at request egress. */
export function resolveOpenAIResponsesRequestContextTokens(
  model: OpenAIResponsesPayloadModel,
  extraParams?: Record<string, unknown>,
  serviceTiers?: readonly string[],
): number | undefined {
  return resolveOpenAIResponsesPayloadCapabilities(model).allowsOpenAIServiceTier
    ? resolveModelServiceTierContextTokens(
        normalizeOptionalLowercaseString(model.provider),
        resolveOpenAIRequestedServiceTier(extraParams, serviceTiers),
      )
    : undefined;
}

function stripDisabledOpenAIReasoningPayload(payloadObj: Record<string, unknown>): void {
  const reasoning = payloadObj.reasoning;
  if (reasoning === "none") {
    delete payloadObj.reasoning;
    return;
  }
  if (!reasoning || typeof reasoning !== "object" || Array.isArray(reasoning)) {
    return;
  }

  // Some Responses models and OpenAI-compatible proxies reject
  // `reasoning.effort: "none"`. Treat unsupported disabled effort as omitted.
  const reasoningObj = reasoning as Record<string, unknown>;
  if (reasoningObj.effort === "none") {
    delete payloadObj.reasoning;
  }
}

/** Strip returned-item metadata rejected by strict Responses-compatible endpoints. */
function stripInputItemStatuses(input: unknown): void {
  if (!Array.isArray(input)) {
    return;
  }
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (item && typeof item === "object" && !Array.isArray(item) && "status" in item) {
      // Converted history can be shared; strip metadata on the request's own item.
      const { status: _, ...rest } = item;
      input[index] = rest;
    }
  }
}

/** Resolve payload mutation policy for one OpenAI Responses-style model endpoint. */
export function resolveOpenAIResponsesPayloadPolicy(
  model: OpenAIResponsesPayloadModel,
  options: {
    storeMode?: "provider-policy" | "transport-default" | "disable" | "preserve";
    enablePromptCacheStripping?: boolean;
  } = {},
): OpenAIResponsesPayloadPolicy {
  const capabilities = resolveOpenAIResponsesPayloadCapabilities(model);
  const storeMode = options.storeMode ?? "provider-policy";
  // Public policy callers retain a strict no-store choice through disable.
  // Transport defaults stay stateless unless the model explicitly opts in.
  // Native provider wrappers enable storage separately through provider-policy.
  const explicitStore =
    storeMode === "preserve"
      ? undefined
      : storeMode === "disable" ||
          (storeMode === "transport-default" && !capabilities.explicitContinuationOptIn)
        ? capabilities.supportsResponsesStoreField
          ? false
          : undefined
        : capabilities.allowsResponsesStore || capabilities.explicitContinuationOptIn
          ? true
          : undefined;
  const isResponsesApi = isOpenAIResponsesApi(normalizeOptionalLowercaseString(model.api));
  const shouldStripDisabledReasoningPayload =
    isResponsesApi &&
    // Custom endpoints need an explicit capability; model-name hints describe native routes.
    !supportsOpenAIReasoningEffort(
      capabilities.usesKnownNativeOpenAIRoute
        ? model
        : { compat: model.compat, thinkingLevelMap: model.thinkingLevelMap },
      "none",
    );
  // Strict OpenAI-compatible Responses endpoints reject output-only fields
  // such as `status` on replayed input items. Strip them for non-native routes.
  const shouldStripInputStatus = isResponsesApi && !capabilities.usesKnownNativeOpenAIRoute;
  // Verified native OpenAI/xAI routes default instructions on; compat overrides.
  // Other endpoints could silently drop this field and the system prompt.
  // Stored-continuation support does not prove instructions support.
  // The catalog row is shared with subscription runtimes; the cache workaround
  // applies only to native API-key turns, not to ChatGPT.
  const instructionsCompat = readCompatPayloadBoolean(model.compat, "supportsInstructions");
  const embedForNativeCache =
    readCompatPayloadBoolean(model.compat, "cachesInstructions") === false &&
    supportsNativeOpenAIResponsesEndpoint({
      provider: readStringValue(model.provider) ?? "",
      api: readStringValue(model.api) ?? "",
      baseUrl: readStringValue(model.baseUrl),
    });
  const usesInstructionsField =
    (instructionsCompat ?? capabilities.usesVerifiedInstructionsEndpoint) && !embedForNativeCache;

  return {
    allowsServiceTier: capabilities.allowsOpenAIServiceTier,
    // Managed proxies inherit their provider default; explicit none is a separate capability.
    defaultManagedReasoningEffort:
      capabilities.usesKnownNativeOpenAIRoute &&
      !shouldStripDisabledReasoningPayload &&
      model.provider !== "github-copilot"
        ? "none"
        : undefined,
    explicitContinuationOptIn: capabilities.explicitContinuationOptIn,
    explicitStore,
    shouldStripDisabledReasoningPayload,
    shouldStripInputStatus,
    shouldStripPromptCache:
      options.enablePromptCacheStripping === true && capabilities.shouldStripResponsesPromptCache,
    shouldStripStore:
      explicitStore !== true &&
      readCompatPayloadBoolean(model.compat, "supportsStore") === false &&
      isResponsesApi,
    usesInstructionsField,
  };
}

/** Mutate a Responses request payload according to the resolved endpoint policy. */
export function applyOpenAIResponsesPayloadPolicy(
  payloadObj: Record<string, unknown>,
  policy: OpenAIResponsesPayloadPolicy,
): void {
  if (policy.explicitStore !== undefined) {
    payloadObj.store = policy.explicitStore;
  }
  if (policy.shouldStripStore) {
    delete payloadObj.store;
  }
  if (policy.shouldStripPromptCache) {
    delete payloadObj.prompt_cache_key;
    delete payloadObj.prompt_cache_retention;
  }
  if (policy.shouldStripDisabledReasoningPayload) {
    stripDisabledOpenAIReasoningPayload(payloadObj);
  }
  if (policy.shouldStripInputStatus) {
    stripInputItemStatuses(payloadObj.input);
  }
}
