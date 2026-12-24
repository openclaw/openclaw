import type { Model, OpenAICompletionsCompat } from "@openclaw/llm-core";
import { resolveOpenAIThinkingApi } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeOpenRouterModelFamilyId } from "@openclaw/model-catalog-core/provider-model-id-normalize";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AiProviderRequestCapabilities, AiProviderRequestPolicyInput } from "../host.js";
import {
  resolveOpenAIModelReasoningEfforts,
  resolveOpenAIReasoningEffortMapping,
  supportsOpenAIReasoningEffort,
} from "../providers/openai-reasoning-effort.js";
import { lacksOpenAIJsonSchemaSupport } from "../providers/openai-response-format.js";
import {
  resolveProviderEndpoint,
  resolveProviderRequestCapabilities as resolveModelProviderRequestCapabilities,
} from "./host-policy.js";
import { isAzureOpenAICompatibleHost } from "./openai-completions-host.js";

type OpenAICompletionsSessionAffinity = "none" | "openai" | "openrouter";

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
  /** Returns a reply cut short by its output cap; OpenAI fails a cut-short reasoning reply (400). */
  returnsTruncatedOutput: boolean;
};

export type ResolvedOpenAICompletionsCompat = Omit<
  Required<OpenAICompletionsCompat>,
  // Tool support comes from the model before endpoint defaults and also gates simple requests.
  | "supportsTools"
  | "cacheControlFormat"
  | "openRouterRouting"
  | "sendSessionAffinityHeaders"
  | "reasoningEffortMap"
  | "supportedReasoningEfforts"
  | "seedField"
> &
  Pick<OpenAICompletionsCompat, "reasoningEffortMap" | "supportedReasoningEfforts"> & {
    cacheControlFormat?: OpenAICompletionsCompat["cacheControlFormat"];
    openRouterRouting?: OpenAICompletionsCompat["openRouterRouting"];
    sessionAffinity: OpenAICompletionsSessionAffinity;
    visibleReasoningDetailTypes: string[];
    configuredSupportsLongCacheRetention?: boolean;
    returnsTruncatedOutput: boolean;
    thinkingOffControlUndeclared: boolean;
    seedField?: OpenAICompletionsSeedField;
  };

export function allowsNativeToolReplay(
  supportsTools: unknown,
  strictMessageKeys?: boolean,
): boolean {
  return supportsTools !== false && !strictMessageKeys;
}

export function canReplayCompletionsTools(model: Pick<Model, "api" | "compat">): boolean {
  if (model.api !== "openai-completions") {
    return false;
  }
  const compat = isRecord(model.compat) ? model.compat : undefined;
  return allowsNativeToolReplay(compat?.supportsTools, compat?.strictMessageKeys === true);
}

function isDefaultRouteProvider(provider: string | undefined, ...ids: string[]) {
  return provider !== undefined && ids.includes(provider);
}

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

export function resolveOpenAIRequestReasoningEfforts(
  model: {
    id?: string;
    provider?: string;
    baseUrl?: string;
    api?: string | null;
    compat?: unknown;
  },
  requested: string,
) {
  return resolveOpenAIModelReasoningEfforts(
    (requested === "off" || requested === "none") &&
      resolveOpenAIThinkingApi(model.api) !== "openai-chatgpt-responses" &&
      !isKnownOpenAIEndpoint(model)
      ? { compat: model.compat }
      : model,
  );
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

export function resolveCodexEndpointPolicy(baseUrl?: string) {
  const native = isNativeOpenAICodexResponsesBaseUrl(baseUrl);
  return {
    native,
    audioInput: native || !baseUrl?.trim() ? "audio_url" : "input_audio",
  };
}

export function usesNativeOpenAICodexResponsesBackend(model: {
  provider?: string;
  api?: string;
  baseUrl?: string;
}): boolean {
  return isOpenAICodexResponsesModel(model) && resolveCodexEndpointPolicy(model.baseUrl).native;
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

export function resolveCompletionsReasoningField(provider: string, field: string | undefined) {
  return provider === "opencode-go" && field === "reasoning" ? "reasoning_content" : field;
}

export function resolveCompletionsRequestWindow(
  model: Pick<Model, "contextTokens" | "contextWindow">,
): number | undefined {
  return asPositiveFiniteNumber(model.contextTokens) ?? asPositiveFiniteNumber(model.contextWindow);
}

export function detectOpenAICompletionsCompat(
  model: Pick<Model<"openai-completions">, "provider" | "baseUrl" | "id" | "reasoning"> & {
    compat?: Model["compat"] | null;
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
  const publicOpenAIRoute =
    endpointClass === "openai-public" ||
    (isDefaultRoute && isDefaultRouteProvider(provider, "openai"));
  const usesConfiguredNonOpenAIEndpoint = !isDefaultRoute && !publicOpenAIRoute;
  const isMoonshot = knownProviderFamily === "moonshot" || endpointClass === "moonshot-native";
  const isModelStudioEndpoint = endpointClass === "modelstudio-native";
  const isModelStudioFamily = knownProviderFamily === "modelstudio" || isModelStudioEndpoint;
  const isMoonshotLike = isMoonshot || isModelStudioFamily;
  const isDefaultModelStudio =
    isDefaultRoute && isDefaultRouteProvider(provider, "dashscope", "modelstudio", "qwen");
  const isModelStudioLike = isModelStudioFamily || isDefaultModelStudio;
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
  const isMistralEndpoint = endpointClass === "mistral-public";
  const isNonStandard =
    endpointClass === "cerebras-native" ||
    endpointClass === "chutes-native" ||
    endpointClass === "deepseek-native" ||
    isMistralEndpoint ||
    endpointClass === "opencode-native" ||
    endpointClass === "opencode-go-native" ||
    endpointClass === "xai-native" ||
    isXiaomi ||
    isZai ||
    (isDefaultRoute &&
      isDefaultRouteProvider(provider, "cerebras", "chutes", "deepseek", "opencode", "xai"));
  const isOpenRouterEndpoint = endpointClass === "openrouter";
  const isOpenRouterProvider = provider === "openrouter";
  const isOpenRouterLike = isOpenRouterProvider || isOpenRouterEndpoint;
  const openRouterModelId = normalizeOpenRouterModelFamilyId(modelId);
  const isVerifiedOpenRouterRoute =
    isOpenRouterEndpoint || (isDefaultRoute && isOpenRouterProvider);
  const isOpenRouterGemini =
    isVerifiedOpenRouterRoute && openRouterModelId?.startsWith("google/gemini") === true;
  const isOpenRouterAnthropic =
    isVerifiedOpenRouterRoute && openRouterModelId?.startsWith("anthropic/") === true;
  const isCustomEndpoint = endpointClass === "custom";
  const isLocalEndpoint = endpointClass === "local";
  const isMistral = knownProviderFamily === "mistral" || isMistralEndpoint;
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
    supportsStrictMode:
      publicOpenAIRoute || endpointClass === "azure-openai" || isOpenRouterEndpoint,
    requiresTypedUnionBranches: isMoonshot,
    supportsJsonSchemaResponseFormat: publicOpenAIRoute && !lacksOpenAIJsonSchemaSupport(modelId),
    requiresReasoningContentOnAssistantMessages: isDeepSeek || isXiaomi,
    requiresNonEmptyUserOrAssistantMessage: isModelStudioLike,
    cacheControlFormat:
      isOpenRouterGemini ||
      (isModelStudioLike && !isCustomEndpoint) ||
      isOpenRouterAnthropic ||
      (openRouterModelId?.startsWith("anthropic/") === true && provider === "deepinfra")
        ? "anthropic"
        : undefined,
    cacheControlSystemOnly: isOpenRouterGemini,
    cacheControlSharedSystem: isOpenRouterAnthropic,
    sessionAffinityFormat: isOpenRouterLike ? "openrouter" : "openai",
    returnsTruncatedOutput: !publicOpenAIRoute,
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
  return {
    capabilities,
    defaults,
    route: {
      openRouterCache: isVerifiedOpenRouterRoute,
      markTools: !isModelStudioEndpoint && !isDefaultModelStudio,
      replayMistralThinking: isMistralEndpoint,
      customOrLocal: isCustomEndpoint || isLocalEndpoint,
    },
  };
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
    returnsTruncatedOutput: defaults.returnsTruncatedOutput,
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

export function clearOpenAICompletionsToolFields(payload: Record<string, unknown>): void {
  delete payload.tools;
  delete payload.tool_choice;
  delete payload.parallel_tool_calls;
  delete payload.tool_stream;
  delete payload.functions;
  delete payload.function_call;
}
