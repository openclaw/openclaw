import { resolveModelServiceTierContextTokens } from "@openclaw/model-catalog-core/model-catalog-types";
import {
  normalizeFastMode,
  normalizeOptionalLowercaseString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { supportsOpenAIReasoningEffort } from "../providers/openai-reasoning-effort.js";
import { readSerializedModelRequestProperty } from "./model-request-body.js";
import { OPENAI_RESPONSES_APIS } from "./openai-responses-contracts.js";
import {
  resolveOfficialOpenAIResponsesApi,
  supportsNativeOpenAIResponsesEndpoint,
} from "./openai-responses-endpoint.js";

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
  shouldCompleteInputStatus: boolean;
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
    host.startsWith("ark.") &&
    (host.endsWith(".volces.com") || host.endsWith(".bytepluses.com"))
  ) {
    return "ark";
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

function isPlatformResponsesApi(api: string | undefined): boolean {
  return api === "openai-responses" || api === "openclaw-openai-responses-transport";
}

export function resolveOpenAIResponsesProfileCachePolicy(
  model: Parameters<typeof resolveOfficialOpenAIResponsesApi>[0],
) {
  return isPlatformResponsesApi(resolveOfficialOpenAIResponsesApi(model));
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
  const platformResponses = isPlatformResponsesApi(api);
  const endpointClass = resolveOpenAIResponsesEndpointClass(model.baseUrl);
  const isResponsesApi = isOpenAIResponsesApi(api);
  const usesConfiguredBaseUrl = endpointClass !== "default";
  const usesKnownNativeOpenAIEndpoint =
    endpointClass === "openai-public" ||
    endpointClass === "openai" ||
    endpointClass === "azure-openai";
  const usesKnownNativeOpenAIRoute =
    endpointClass === "default" ? isOpenAIProvider : usesKnownNativeOpenAIEndpoint;
  const usesExplicitProxyLikeEndpoint = usesConfiguredBaseUrl && !usesKnownNativeOpenAIEndpoint;
  const usesVerifiedNativeOpenAIRoute =
    endpointClass === "default"
      ? isOpenAIProvider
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
  const explicitContinuationOptIn =
    platformResponses &&
    supportsResponsesStoreField &&
    provider !== "azure-openai" &&
    provider !== "azure-openai-responses" &&
    readCompatPayloadBoolean(model.compat, "supportsResponsesContinuation") === true;

  return {
    allowsOpenAIServiceTier:
      (isOpenAIProvider && platformResponses) ||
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
    endpointClass,
    explicitContinuationOptIn,
    isResponsesApi,
    shouldStripResponsesPromptCache,
    supportsResponsesStoreField,
    usesKnownNativeOpenAIRoute,
    usesVerifiedNativeOpenAIRoute,
    usesVerifiedInstructionsEndpoint,
  };
}

export type OpenAIServiceTier = "auto" | "default" | "flex" | "priority" | "ultrafast";
export type OpenAIWireServiceTier = OpenAIServiceTier | "fast";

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

export function normalizeOpenAIWireServiceTier(value: unknown): OpenAIWireServiceTier | undefined {
  return value === "fast" ? value : normalizeOpenAIServiceTier(value);
}

export function readOpenAIRequestServiceTier(body: string | Uint8Array): string | undefined {
  const json = typeof body === "string" ? body : new TextDecoder().decode(body);
  const tier = readSerializedModelRequestProperty(json, "service_tier");
  return typeof tier === "string" ? tier : undefined;
}

export function resolveOpenAIRequestTierForPricing(
  value: unknown,
  model: { provider: string; api: string; baseUrl?: string },
  baseUrl = model.baseUrl,
): OpenAIWireServiceTier | undefined {
  const tier = normalizeOpenAIWireServiceTier(value);
  if (tier !== "fast") {
    return tier;
  }
  return resolveOpenAIResponsesNativePricing(model, baseUrl) ? tier : undefined;
}

export function resolveOpenAIResponsesNativePricing(
  model: { provider: string; api: string; baseUrl?: string },
  baseUrl = model.baseUrl,
): boolean {
  const capabilities = resolveOpenAIResponsesPayloadCapabilities({ ...model, baseUrl });
  if (capabilities.usesVerifiedNativeOpenAIRoute) {
    return true;
  }
  const url = URL.parse(baseUrl?.trim() ?? "");
  return url?.protocol === "https:" && url.hostname.endsWith(".api.openai.com");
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

export function resolveOpenAIResponsesRequestServiceTier(
  model: OpenAIResponsesPayloadModel,
  extraParams?: Record<string, unknown>,
): OpenAIServiceTier | undefined {
  return resolveOpenAIResponsesPayloadCapabilities(model).allowsOpenAIServiceTier
    ? resolveOpenAIRequestedServiceTier(extraParams)
    : undefined;
}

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

  const reasoningObj = reasoning as Record<string, unknown>;
  if (reasoningObj.effort === "none") {
    delete payloadObj.reasoning;
  }
}

function completeInputItemStatuses(input: unknown): void {
  if (!Array.isArray(input)) {
    return;
  }
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (
      item &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      (item.type === "function_call" || item.type === "reasoning") &&
      typeof item.status !== "string"
    ) {
      input[index] = { ...item, status: "completed" };
    }
  }
}

function stripInputItemStatuses(input: unknown): void {
  if (!Array.isArray(input)) {
    return;
  }
  for (let index = 0; index < input.length; index++) {
    const item = input[index];
    if (item && typeof item === "object" && !Array.isArray(item) && "status" in item) {
      const { status: _, ...rest } = item;
      input[index] = rest;
    }
  }
}

export function resolveOpenAIResponsesPayloadPolicy(
  model: OpenAIResponsesPayloadModel,
  options: {
    storeMode?: "provider-policy" | "transport-default" | "disable" | "preserve";
    enablePromptCacheStripping?: boolean;
  } = {},
): OpenAIResponsesPayloadPolicy {
  const capabilities = resolveOpenAIResponsesPayloadCapabilities(model);
  const storeMode = options.storeMode ?? "provider-policy";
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
  const { isResponsesApi } = capabilities;
  const shouldStripDisabledReasoningPayload =
    isResponsesApi &&
    !supportsOpenAIReasoningEffort(
      capabilities.usesKnownNativeOpenAIRoute
        ? model
        : { compat: model.compat, thinkingLevelMap: model.thinkingLevelMap },
      "none",
    );
  const isArkResponsesRoute = isResponsesApi && capabilities.endpointClass === "ark";
  const shouldStripInputStatus =
    isResponsesApi && !capabilities.usesKnownNativeOpenAIRoute && !isArkResponsesRoute;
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
    defaultManagedReasoningEffort:
      capabilities.usesKnownNativeOpenAIRoute &&
      !shouldStripDisabledReasoningPayload &&
      model.provider !== "github-copilot"
        ? "none"
        : undefined,
    explicitContinuationOptIn: capabilities.explicitContinuationOptIn,
    explicitStore,
    shouldCompleteInputStatus: isArkResponsesRoute,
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
  if (policy.shouldCompleteInputStatus) {
    completeInputItemStatuses(payloadObj.input);
  }
}
