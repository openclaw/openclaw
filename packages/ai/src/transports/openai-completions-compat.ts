/**
 * OpenAI-completions compatibility defaults.
 *
 * Provider transports use these helpers to derive OpenAI-compatible request
 * behavior from endpoint attribution without scattering provider-specific flags.
 */
import type { Model, OpenAICompletionsCompat } from "@openclaw/llm-core";
import { normalizeOpenRouterModelFamilyId } from "@openclaw/model-catalog-core/provider-model-id-normalize";
import type { AiProviderRequestCapabilities, AiProviderRequestPolicyInput } from "../host.js";
import {
  resolveOpenAIReasoningEffortMapping,
  supportsOpenAIReasoningEffort,
} from "../providers/openai-reasoning-effort.js";
import { isKnownOpenAIJsonSchemaModelId } from "../providers/openai-response-format.js";
import {
  resolveProviderEndpoint,
  resolveProviderRequestCapabilities as resolveModelProviderRequestCapabilities,
} from "./host-policy.js";
import { isAzureOpenAICompatibleHost } from "./openai-completions-host.js";

type OpenAICompletionsSessionAffinity = "none" | "openai" | "openrouter";

/** Mistral's Chat Completions API names the sampling seed `random_seed`. */
type OpenAICompletionsSeedField = "seed" | "random_seed";

type OpenAICompletionsCompatDefaults = {
  supportsStore: boolean;
  supportsDeveloperRole: boolean;
  supportsReasoningEffort: boolean;
  supportsUsageInStreaming: boolean;
  maxTokensField: "max_completion_tokens" | "max_tokens";
  seedField: OpenAICompletionsSeedField;
  thinkingFormat: "openai" | "openrouter" | "deepseek" | "together" | "zai";
  emitsDsmlToolCalls: boolean;
  visibleReasoningDetailTypes: string[];
  supportsStrictMode: boolean;
  requiresTypedUnionBranches: boolean;
  supportsJsonSchemaResponseFormat: boolean;
  requiresReasoningContentOnAssistantMessages: boolean;
  requiresNonEmptyUserOrAssistantMessage: boolean;
  cacheControlFormat?: OpenAICompletionsCompat["cacheControlFormat"];
  cacheControlSystemOnly: boolean;
  cacheControlSharedSystem: boolean;
  sessionAffinityFormat: Exclude<OpenAICompletionsSessionAffinity, "none">;
  supportsLongCacheRetention: boolean;
};

export type ResolvedOpenAICompletionsCompat = Omit<
  Required<OpenAICompletionsCompat>,
  | "cacheControlFormat"
  | "openRouterRouting"
  | "sendSessionAffinityHeaders"
  | "reasoningEffortMap"
  | "numericReasoningEfforts"
  | "supportedReasoningEfforts"
  | "seedField"
> &
  Pick<
    OpenAICompletionsCompat,
    "reasoningEffortMap" | "numericReasoningEfforts" | "supportedReasoningEfforts"
  > & {
    cacheControlFormat?: OpenAICompletionsCompat["cacheControlFormat"];
    openRouterRouting?: OpenAICompletionsCompat["openRouterRouting"];
    sessionAffinity: OpenAICompletionsSessionAffinity;
    visibleReasoningDetailTypes: string[];
    configuredSupportsLongCacheRetention?: boolean;
    thinkingOffControlUndeclared: boolean;
    /** Absent means `seed`. */
    seedField?: OpenAICompletionsSeedField;
  };

function isDefaultRouteProvider(provider: string | undefined, ...ids: string[]) {
  return provider !== undefined && ids.includes(provider);
}

/** Native OpenAI defaults never apply to a configured proxy endpoint. */
export function isNativeOpenAIEndpoint(model: { provider?: string; baseUrl?: string }): boolean {
  const baseUrl = model.baseUrl?.trim();
  if (!baseUrl) {
    return model.provider === "openai";
  }
  const endpoint = URL.parse(baseUrl);
  return (
    endpoint?.protocol === "https:" &&
    (endpoint.hostname === "api.openai.com" || endpoint.hostname.endsWith(".api.openai.com"))
  );
}

/** Model-name defaults apply only on a known OpenAI endpoint. */
export function isKnownOpenAIEndpoint(model: { provider?: string; baseUrl?: string }): boolean {
  if (!model.baseUrl?.trim() || isNativeOpenAIEndpoint(model)) {
    return true;
  }
  const endpointClass = resolveProviderEndpoint(model).endpointClass;
  if (endpointClass === "openai-public" || endpointClass === "azure-openai") {
    return true;
  }
  const endpoint = URL.parse(model.baseUrl);
  return endpoint !== null && isAzureOpenAICompatibleHost(endpoint.hostname.toLowerCase());
}

export function isOpenAICodexResponsesModel(model: {
  provider?: string;
  api?: string;
  baseUrl?: string;
}): boolean {
  return (
    model.provider === "openai" &&
    (model.api === "openai-chatgpt-responses" ||
      model.api === "openclaw-openai-chatgpt-responses-transport")
  );
}

function isNativeOpenAICodexResponsesBaseUrl(baseUrl?: string): boolean {
  const trimmed = typeof baseUrl === "string" ? baseUrl.trim() : "";
  const url = URL.parse(trimmed);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return false;
  }
  if (url.hostname.toLowerCase() !== "chatgpt.com") {
    return false;
  }
  const pathname = url.pathname.replace(/\/+$/u, "").toLowerCase();
  return [
    "/backend-api",
    "/backend-api/v1",
    "/backend-api/codex",
    "/backend-api/codex/v1",
    "/backend-api/codex/responses",
  ].includes(pathname);
}

export function usesNativeOpenAICodexResponsesBackend(model: {
  provider?: string;
  api?: string;
  baseUrl?: string;
}): boolean {
  return isOpenAICodexResponsesModel(model) && isNativeOpenAICodexResponsesBaseUrl(model.baseUrl);
}

export function resolveOpenAIPromptCacheKeySupport(model: {
  api?: string;
  provider?: string;
  baseUrl?: string;
  compat?: Pick<
    OpenAICompletionsCompat,
    "supportsPromptCacheKey" | "supportsLongCacheRetention"
  > | null;
}): boolean {
  return (
    model.compat?.supportsPromptCacheKey ??
    (isNativeOpenAIEndpoint(model) || usesNativeOpenAICodexResponsesBackend(model))
  );
}

/** Detects endpoint capabilities and defaults for an OpenAI-completions model. */
export function detectOpenAICompletionsCompat(
  model: Pick<Model<"openai-completions">, "provider" | "baseUrl" | "id" | "reasoning"> & {
    compat?: { supportsStore?: boolean } | null;
  },
  resolveCapabilities?: (input: AiProviderRequestPolicyInput) => AiProviderRequestCapabilities,
) {
  const capabilities = (
    resolveCapabilities ?? ((input) => resolveModelProviderRequestCapabilities(input, model))
  )({
    provider: model.provider,
    api: "openai-completions",
    baseUrl: model.baseUrl,
    capability: "llm",
    transport: "stream",
    modelId: model.id,
    compat: model.compat ?? undefined,
  });
  const {
    provider,
    modelId,
    reasoning,
    baseUrl,
    endpointClass,
    knownProviderFamily,
    supportsNativeStreamingUsageCompat,
    supportsOpenAICompletionsStreamingUsageCompat,
    usesExplicitProxyLikeEndpoint,
  } = {
    provider: model.provider,
    modelId: model.id,
    reasoning: model.reasoning,
    baseUrl: model.baseUrl,
    ...capabilities,
  };
  const isDefaultRoute = endpointClass === "default";
  const usesConfiguredNonOpenAIEndpoint =
    endpointClass !== "default" && endpointClass !== "openai-public";
  const isMoonshot = knownProviderFamily === "moonshot" || endpointClass === "moonshot-native";
  const isMoonshotLike =
    isMoonshot || knownProviderFamily === "modelstudio" || endpointClass === "modelstudio-native";
  const isModelStudioLike =
    knownProviderFamily === "modelstudio" ||
    endpointClass === "modelstudio-native" ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "dashscope", "modelstudio", "qwen"));
  const isZai =
    endpointClass === "zai-native" || (isDefaultRoute && isDefaultRouteProvider(provider, "zai"));
  const isDeepSeek =
    endpointClass === "deepseek-native" ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "deepseek"));
  const isTogether =
    knownProviderFamily === "together" ||
    baseUrl?.includes("api.together.ai") ||
    baseUrl?.includes("api.together.xyz") ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "together"));
  const isCloudflareAiGateway =
    provider === "cloudflare-ai-gateway" || baseUrl?.includes("gateway.ai.cloudflare.com");
  const isXiaomi =
    endpointClass === "xiaomi-native" ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "xiaomi"));
  const isNonStandard =
    endpointClass === "cerebras-native" ||
    endpointClass === "chutes-native" ||
    endpointClass === "deepseek-native" ||
    endpointClass === "mistral-public" ||
    endpointClass === "opencode-native" ||
    endpointClass === "opencode-go-native" ||
    endpointClass === "xai-native" ||
    isXiaomi ||
    isZai ||
    (isDefaultRoute &&
      isDefaultRouteProvider(provider, "cerebras", "chutes", "deepseek", "opencode", "xai"));
  const isOpenRouterLike = provider === "openrouter" || endpointClass === "openrouter";
  const openRouterModelId = normalizeOpenRouterModelFamilyId(modelId);
  const isVerifiedOpenRouterRoute =
    endpointClass === "openrouter" || (isDefaultRoute && provider === "openrouter");
  const isOpenRouterGemini =
    isVerifiedOpenRouterRoute && openRouterModelId?.startsWith("google/gemini") === true;
  const isOpenRouterAnthropic =
    isVerifiedOpenRouterRoute && openRouterModelId?.startsWith("anthropic/") === true;
  const isLocalEndpoint = endpointClass === "local";
  const isMistral = knownProviderFamily === "mistral" || endpointClass === "mistral-public";
  const modelStudioEndpoint = isModelStudioLike ? URL.parse(baseUrl ?? "") : null;
  const usesMaxTokens =
    endpointClass === "chutes-native" ||
    endpointClass === "novita-native" ||
    isMistral ||
    isMoonshot ||
    isCloudflareAiGateway ||
    isZai ||
    isTogether ||
    (modelStudioEndpoint &&
      /(?:^|\.)(?:dashscope(?:-[^.]+)?|maas)\.aliyuncs\.com$/i.test(modelStudioEndpoint.hostname) &&
      /^\/compatible-mode(?:\/|$)/i.test(modelStudioEndpoint.pathname)) ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "chutes"));
  const defaults: OpenAICompletionsCompatDefaults = {
    supportsStore: !isNonStandard && !isMistral && !usesExplicitProxyLikeEndpoint,
    supportsDeveloperRole: !isNonStandard && !isMoonshotLike && !usesConfiguredNonOpenAIEndpoint,
    supportsReasoningEffort:
      !isZai &&
      !isTogether &&
      !isMistral &&
      endpointClass !== "xai-native" &&
      (!usesExplicitProxyLikeEndpoint || reasoning),
    supportsUsageInStreaming:
      supportsOpenAICompletionsStreamingUsageCompat ||
      (!isNonStandard &&
        (isLocalEndpoint ||
          !usesConfiguredNonOpenAIEndpoint ||
          supportsNativeStreamingUsageCompat)),
    maxTokensField: usesMaxTokens ? "max_tokens" : "max_completion_tokens",
    seedField: isMistral ? "random_seed" : "seed",
    emitsDsmlToolCalls: isDeepSeek || isXiaomi || /(?:^|\/)deepseek(?:[-/]|$)/i.test(modelId ?? ""),
    thinkingFormat:
      isDeepSeek || isXiaomi
        ? "deepseek"
        : isZai
          ? "zai"
          : isTogether
            ? "together"
            : isOpenRouterLike
              ? "openrouter"
              : "openai",
    visibleReasoningDetailTypes: isOpenRouterLike ? ["response.output_text", "response.text"] : [],
    // Routes that accept the `strict` tool field (sent as false): the OpenAI and Azure OpenAI
    // endpoints, OpenRouter, and the default route of the openai provider; any other route
    // declares it in catalog or config.
    supportsStrictMode:
      endpointClass === "openai-public" ||
      endpointClass === "azure-openai" ||
      endpointClass === "openrouter" ||
      (isDefaultRoute && isDefaultRouteProvider(provider, "openai")),
    requiresTypedUnionBranches: isMoonshot,
    supportsJsonSchemaResponseFormat:
      (endpointClass === "openai-public" ||
        (isDefaultRoute && isDefaultRouteProvider(provider, "openai"))) &&
      isKnownOpenAIJsonSchemaModelId(modelId),
    requiresReasoningContentOnAssistantMessages: isDeepSeek || isXiaomi,
    requiresNonEmptyUserOrAssistantMessage: isModelStudioLike,
    cacheControlFormat:
      isOpenRouterGemini ||
      (isModelStudioLike && endpointClass !== "custom") ||
      isOpenRouterAnthropic ||
      (openRouterModelId?.startsWith("anthropic/") === true && provider === "deepinfra")
        ? "anthropic"
        : undefined,
    cacheControlSystemOnly: isOpenRouterGemini,
    cacheControlSharedSystem: isOpenRouterAnthropic,
    sessionAffinityFormat: isOpenRouterLike ? "openrouter" : "openai",
    supportsLongCacheRetention:
      !isOpenRouterGemini &&
      !isModelStudioLike &&
      provider !== "cloudflare-workers-ai" &&
      provider !== "cloudflare-ai-gateway" &&
      knownProviderFamily !== "together" &&
      !baseUrl?.includes("api.cloudflare.com") &&
      !baseUrl?.includes("gateway.ai.cloudflare.com") &&
      !baseUrl?.includes("api.together.ai") &&
      !baseUrl?.includes("api.together.xyz"),
  };
  return { capabilities, defaults };
}

function resolveSessionAffinity(
  model: Pick<Model<"openai-completions">, "compat">,
  detectedFormat: OpenAICompletionsCompatDefaults["sessionAffinityFormat"],
): OpenAICompletionsSessionAffinity {
  if (model.compat?.sendSessionAffinityHeaders !== true) {
    return "none";
  }
  if (
    detectedFormat === "openrouter" ||
    model.compat.thinkingFormat === "openrouter" ||
    model.compat.openRouterRouting !== undefined
  ) {
    return "openrouter";
  }
  return "openai";
}

/** Applies explicit model overrides once on top of the canonical transport defaults. */
export function resolveOpenAICompletionsCompat(
  model: Pick<
    Model<"openai-completions">,
    "id" | "provider" | "baseUrl" | "compat" | "reasoning" | "thinkingLevelMap"
  >,
  resolveCapabilities?: (input: AiProviderRequestPolicyInput) => AiProviderRequestCapabilities,
): ResolvedOpenAICompletionsCompat {
  const { defaults, capabilities } = detectOpenAICompletionsCompat(model, resolveCapabilities);
  const configured = model.compat;
  const thinkingFormat = configured?.thinkingFormat ?? defaults.thinkingFormat;
  const thinkingOffControlUndeclared =
    capabilities.usesExplicitProxyLikeEndpoint &&
    thinkingFormat === "zai" &&
    configured?.thinkingFormat === undefined &&
    !supportsOpenAIReasoningEffort({ compat: configured }, "none") &&
    !supportsOpenAIReasoningEffort({ compat: configured }, "off") &&
    resolveOpenAIReasoningEffortMapping("off", configured?.reasoningEffortMap) === undefined &&
    typeof model.thinkingLevelMap?.off !== "string";
  return {
    supportsStore: configured?.supportsStore ?? defaults.supportsStore,
    supportsDeveloperRole: configured?.supportsDeveloperRole ?? defaults.supportsDeveloperRole,
    supportsReasoningEffort:
      configured?.supportsReasoningEffort ?? defaults.supportsReasoningEffort,
    supportedReasoningEfforts: configured?.supportedReasoningEfforts,
    reasoningEffortMap: configured?.reasoningEffortMap,
    numericReasoningEfforts: configured?.numericReasoningEfforts,
    thinkingOffControlUndeclared,
    supportsUsageInStreaming:
      configured?.supportsUsageInStreaming ?? defaults.supportsUsageInStreaming,
    maxTokensField: configured?.maxTokensField ?? defaults.maxTokensField,
    seedField: configured?.seedField ?? defaults.seedField,
    requiresToolResultName: configured?.requiresToolResultName ?? false,
    requiresAssistantAfterToolResult: configured?.requiresAssistantAfterToolResult ?? false,
    requiresThinkingAsText: configured?.requiresThinkingAsText ?? false,
    requiresReasoningContentOnAssistantMessages:
      configured?.requiresReasoningContentOnAssistantMessages ??
      defaults.requiresReasoningContentOnAssistantMessages,
    thinkingFormat,
    // Explicit DeepSeek-format aliases retain their existing response contract.
    emitsDsmlToolCalls:
      configured?.emitsDsmlToolCalls ??
      (configured?.thinkingFormat === "deepseek" || defaults.emitsDsmlToolCalls),
    openRouterRouting: configured?.openRouterRouting,
    vercelGatewayRouting: configured?.vercelGatewayRouting ?? {},
    zaiToolStream: configured?.zaiToolStream ?? false,
    supportsStrictMode: configured?.supportsStrictMode ?? defaults.supportsStrictMode,
    requiresTypedUnionBranches:
      configured?.requiresTypedUnionBranches ?? defaults.requiresTypedUnionBranches,
    supportsJsonSchemaResponseFormat:
      configured?.supportsJsonSchemaResponseFormat ?? defaults.supportsJsonSchemaResponseFormat,
    cacheControlFormat: configured?.cacheControlFormat ?? defaults.cacheControlFormat,
    cacheControlSystemOnly: configured?.cacheControlSystemOnly ?? defaults.cacheControlSystemOnly,
    cacheControlSharedSystem:
      configured?.cacheControlSharedSystem ?? defaults.cacheControlSharedSystem,
    sessionAffinity: resolveSessionAffinity(model, defaults.sessionAffinityFormat),
    supportsPromptCacheKey: resolveOpenAIPromptCacheKeySupport(model),
    supportsLongCacheRetention:
      configured?.supportsLongCacheRetention ??
      (usesNativeOpenAICodexResponsesBackend(model) ? false : defaults.supportsLongCacheRetention),
    configuredSupportsLongCacheRetention: configured?.supportsLongCacheRetention,
    visibleReasoningDetailTypes:
      configured && "visibleReasoningDetailTypes" in configured
        ? ((configured as { visibleReasoningDetailTypes?: string[] }).visibleReasoningDetailTypes ??
          defaults.visibleReasoningDetailTypes)
        : defaults.visibleReasoningDetailTypes,
    requiresNonEmptyUserOrAssistantMessage:
      configured?.requiresNonEmptyUserOrAssistantMessage ??
      defaults.requiresNonEmptyUserOrAssistantMessage,
  };
}
