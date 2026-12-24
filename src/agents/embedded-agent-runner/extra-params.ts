import {
  type TransportStream,
  resolveWrappedOutputReservation,
  isOpenAIResponsesApi,
  canonicalizeMaxTokensParam,
  resolveMaxTokensParam,
  detectOpenAICompletionsCompat,
  resolveOpenAICompletionsCompat,
} from "@openclaw/ai/transports";
import {
  type NativeWebSearchToolPolicyParams,
  isNativeWebSearchAllowedByToolPolicy,
} from "../../agents/codex-native-web-search-core.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createMinimaxThinkingDisabledWrapper } from "../../llm/providers/stream-wrappers/minimax.js";
import {
  createSiliconFlowThinkingWrapper,
  shouldApplySiliconFlowThinkingOffCompat,
} from "../../llm/providers/stream-wrappers/moonshot.js";
import {
  createOpenAICompletionsStrictMessageKeysWrapper,
  createOpenAICompletionsToolsCompatWrapper,
  createOpenAIResponsesContextManagementWrapper,
  createOpenAIStringContentWrapper,
} from "../../llm/providers/stream-wrappers/openai.js";
import {
  createOpenRouterSystemCacheWrapper,
  OPENROUTER_RESPONSE_CACHE_TTL_KEYS,
} from "../../llm/providers/stream-wrappers/proxy.js";
import { streamWithPayloadPatch } from "../../llm/providers/stream-wrappers/stream-payload-utils.js";
import type { SimpleStreamOptions } from "../../llm/types.js";
import {
  createDeepSeekV4OpenAICompatibleThinkingWrapper,
  createGoogleThinkingPayloadWrapper,
  createThinkingOnlyFinalTextWrapper,
} from "../../plugin-sdk/provider-stream-shared.js";
import {
  ensureProviderRuntimePluginHandle,
  getModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import type { ProviderPrepareExtraParamsContext } from "../../plugins/provider-runtime.types.js";
import {
  resolveAliasedParamValue,
  resolveModelExtraParamSources,
  sanitizeExtraParamsRecord,
} from "../model-extra-params.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import type { ProviderModelProfilePolicy, PreparedModelProfile } from "../model-profile.types.js";
import {
  CHAT_TEMPLATE_KWARGS_KEYS,
  EXTRA_BODY_KEYS,
  createOpenAICompletionsPayloadPolicyWrapper,
  resolveExtraBodyRecord,
} from "../openai-completions-payload-policy.js";
import type { ModelCallUrgency } from "../run-trigger.js";
import type { AgentRuntimeCachePreference, AgentRuntimeTransport } from "../runtime-plan/types.js";
import type { AgentOptions, StreamFn } from "../runtime/index.js";
import type { SettingsManager } from "../sessions/index.js";
import { log } from "./logger.js";
import {
  resolveCacheRetention,
  resolveExplicitCachedContent,
  resolvePromptCacheInputs,
} from "./prompt-cache-retention.js";
import type { ProviderThinkLevel } from "./utils.js";

function requireBaseStreamFn(streamFn: StreamFn | undefined): StreamFn {
  if (!streamFn) {
    throw new Error("Cannot apply stream policy without a lifecycle-owned base stream.");
  }
  return streamFn;
}

const REQUEST_SCOPED_EXTRA_PARAM_KEYS = new Set(["response_format", "responseFormat", "stop"]);

export function resolveExtraParams(params: {
  cfg: OpenClawConfig | undefined;
  provider: string;
  modelId: string;
  agentId?: string;
  modelProfile?: PreparedModelProfile;
  profilePolicy?: ProviderModelProfilePolicy;
}): Record<string, unknown> | undefined {
  const { defaultParams, modelParams, agentModelParams, agentParams } =
    resolveModelExtraParamSources({
      config: params.cfg,
      provider: params.provider,
      modelId: params.modelId,
      agentId: params.agentId,
    });
  const sources = [defaultParams, modelParams, agentModelParams, agentParams];
  const merged = Object.assign({}, ...sources);
  canonicalizeExtraParamAlias(merged, sources, ["serviceTier", "service_tier"]);
  canonicalizeExtraParamAlias(merged, sources, ["fastMode", "fast_mode"]);
  canonicalizeExtraParamAlias(merged, sources, ["parallel_tool_calls", "parallelToolCalls"]);
  resolveRequestBodyConflicts(merged, sources);
  canonicalizeExtraParamAlias(
    merged,
    [modelParams, agentModelParams, agentParams],
    ["text_verbosity", "textVerbosity"],
  );
  canonicalizeExtraParamAlias(merged, sources, ["response_format", "responseFormat"]);
  canonicalizeMaxTokensParam({ merged, sources });
  canonicalizeExtraParamAlias(
    merged,
    sources,
    ["cached_content", "cachedContent"],
    "cachedContent",
  );
  if (params.provider === "openrouter") {
    canonicalizeOpenRouterResponseCacheParams(merged, sources);
  }

  const prepared =
    params.profilePolicy?.prepareModelProfileExtraParams?.({
      defaults: params.modelProfile?.resolved.common?.behavior?.chat?.defaults,
      extraParams: merged,
    }) ?? merged;
  return Object.keys(prepared).length > 0 ? prepared : undefined;
}

export function hasOpenAICompletionsOutputLimitOverride(
  params: Parameters<typeof resolveExtraParams>[0],
  extraParamsOverride?: Record<string, unknown>,
): boolean {
  const extraBody = resolveExtraBodyRecord(
    resolveAliasedParamValue(
      [resolveExtraParams(params), sanitizeExtraParamsOverride(extraParamsOverride)],
      EXTRA_BODY_KEYS,
    ),
    "extra_body",
  );
  return extraBody?.max_tokens !== undefined || extraBody?.max_completion_tokens !== undefined;
}

type CacheRetentionStreamOptions = SimpleStreamOptions & {
  streaming?: boolean;
  cachedContent?: string;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
};
function resolveSupportedTransport(value: unknown): AgentRuntimeTransport | undefined {
  return value === "sse" ||
    value === "websocket" ||
    value === "websocket-cached" ||
    value === "auto"
    ? value
    : undefined;
}

export function resolvePreparedExtraParams(params: {
  cfg: OpenClawConfig | undefined;
  transportConfig?: OpenClawConfig;
  provider: string;
  modelId: string;
  agentDir?: string;
  workspaceDir?: string;
  extraParamsOverride?: Record<string, unknown>;
  thinkingLevel?: ProviderThinkLevel;
  agentId?: string;
  model?: ProviderRuntimeModel;
  resolvedTransport?: AgentRuntimeTransport;
  providerRuntimeHandle?: ProviderRuntimePluginHandle;
  modelProfile?: PreparedModelProfile;
  profilePolicy?: ProviderModelProfilePolicy;
  auth?: ProviderPrepareExtraParamsContext["auth"];
}): Record<string, unknown> {
  const runtimeHandle = ensureProviderRuntimePluginHandle({
    provider: params.provider,
    modelId: params.modelId,
    config: params.transportConfig ?? params.cfg,
    workspaceDir: params.workspaceDir,
    runtimeHandle:
      params.providerRuntimeHandle ?? getModelProviderRuntimePluginHandle(params.model),
  });
  const { plugin } = runtimeHandle;
  const profilePolicy = Object.hasOwn(params, "profilePolicy")
    ? params.profilePolicy
    : resolveProviderModelProfilePolicy({
        provider: params.provider,
        runtimeHandle,
      });
  const modelProfile = Object.hasOwn(params, "modelProfile")
    ? params.modelProfile
    : prepareCandidateModelProfile({
        config: params.cfg,
        agentId: params.agentId,
        provider: params.provider,
        modelId: params.modelId,
        wireModelId: params.model?.id,
        selectedModel: params.model,
        modelParams: params.model?.params,
        runtime: "embedded",
        policy: profilePolicy,
      }).modelProfile;
  const resolvedExtraParams = resolveExtraParams({ ...params, modelProfile, profilePolicy });
  const override = stripRequestScopedExtraParams(
    sanitizeExtraParamsOverride(params.extraParamsOverride),
  );
  const merged = {
    ...sanitizeExtraParamsRecord(resolvedExtraParams),
    ...override,
  };
  const sources = [resolvedExtraParams, override];
  canonicalizeExtraParamAlias(merged, sources, ["serviceTier", "service_tier"]);
  canonicalizeExtraParamAlias(merged, sources, ["fastMode", "fast_mode"]);
  resolveRequestBodyConflicts(merged, sources);
  canonicalizeMaxTokensParam({
    merged,
    sources,
  });
  canonicalizeExtraParamAlias(
    merged,
    sources,
    ["cached_content", "cachedContent"],
    "cachedContent",
  );
  if (params.provider === "openrouter") {
    canonicalizeOpenRouterResponseCacheParams(merged, sources);
  }
  const context = {
    config: params.transportConfig ?? params.cfg,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    provider: params.provider,
    modelId: params.modelId,
    model: params.model,
    thinkingLevel: params.thinkingLevel,
    auth: params.auth,
  };
  const prepared = plugin?.prepareExtraParams?.({ ...context, extraParams: merged }) ?? merged;
  const transportPatch = plugin?.extraParamsForTransport?.({
    ...context,
    extraParams: prepared,
    transport: params.resolvedTransport ?? resolveSupportedTransport(prepared.transport),
  })?.patch;
  const result = transportPatch ? { ...prepared, ...transportPatch } : prepared;
  canonicalizeMaxTokensParam({
    merged: result,
    sources: [prepared, transportPatch ?? undefined],
  });
  return result;
}

function sanitizeExtraParamsOverride(value: Record<string, unknown> | undefined) {
  return value && Object.keys(value).length > 0
    ? sanitizeExtraParamsRecord(
        Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)),
      )
    : undefined;
}

function stripRequestScopedExtraParams(
  value: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!value) {
    return undefined;
  }
  const filtered = Object.fromEntries(
    Object.entries(value).filter(([key]) => !REQUEST_SCOPED_EXTRA_PARAM_KEYS.has(key)),
  );
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

export function resolveAgentTransportOverride(params: {
  settingsManager: Pick<SettingsManager, "getGlobalSettings">;
  effectiveExtraParams: Record<string, unknown> | undefined;
}): AgentRuntimeTransport | undefined {
  const globalSettings = params.settingsManager.getGlobalSettings();
  if (Object.hasOwn(globalSettings, "transport")) {
    return undefined;
  }
  return resolveSupportedTransport(params.effectiveExtraParams?.transport);
}

export function resolveExplicitSettingsTransport(params: {
  settingsManager: Pick<SettingsManager, "getGlobalSettings">;
  sessionTransport: unknown;
}): AgentRuntimeTransport | undefined {
  const globalSettings = params.settingsManager.getGlobalSettings();
  if (!Object.hasOwn(globalSettings, "transport")) {
    return undefined;
  }
  return resolveSupportedTransport(params.sessionTransport);
}

function normalizeStopSequences(value: unknown): string[] | undefined {
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : undefined;
  if (!list) {
    return undefined;
  }
  const sequences = list.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  return sequences.length > 0 ? sequences : undefined;
}

function createStreamFnWithExtraParams(
  baseStreamFn: StreamFn | undefined,
  inputExtraParams: Record<string, unknown> | undefined,
  provider: string,
  cachePreference?: AgentRuntimeCachePreference,
  model?: ProviderRuntimeModel,
): StreamFn | undefined {
  const hasExtraParams = Boolean(inputExtraParams && Object.keys(inputExtraParams).length);
  if (!hasExtraParams && !cachePreference) {
    return undefined;
  }
  const extraParams = inputExtraParams ?? {};
  const cacheInputs = resolvePromptCacheInputs(extraParams);
  const selectedRoute = model
    ? { provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl }
    : undefined;

  if (Object.hasOwn(extraParams, "cacheRetention") && cacheInputs.retention === undefined) {
    log.warn('ignoring invalid cacheRetention param; expected "none", "short", or "long"');
  }

  const streamParams: CacheRetentionStreamOptions = {};
  if (cacheInputs.streamPromptCacheTtl !== undefined) {
    streamParams.promptCacheTtl = cacheInputs.streamPromptCacheTtl;
  } else if (cacheInputs.promptCacheTtl !== undefined) {
    log.warn('ignoring invalid promptCacheTtl param; expected "30m" or "12h"');
  }
  if (typeof extraParams.temperature === "number") {
    streamParams.temperature = extraParams.temperature;
  }
  if (typeof extraParams.streaming === "boolean") {
    streamParams.streaming = extraParams.streaming;
  }
  const maxTokens = resolveMaxTokensParam(extraParams);
  if (maxTokens !== undefined) {
    streamParams.maxTokens = maxTokens;
  }
  const resolvedResponseFormat = resolveAliasedParamValue(
    [extraParams],
    ["response_format", "responseFormat"],
  );
  if (
    resolvedResponseFormat &&
    typeof resolvedResponseFormat === "object" &&
    !Array.isArray(resolvedResponseFormat)
  ) {
    streamParams.responseFormat = resolvedResponseFormat as Record<string, unknown>;
  }
  const transport = resolveSupportedTransport(extraParams.transport);
  if (transport) {
    streamParams.transport = transport;
  } else if (extraParams.transport != null) {
    const transportSummary =
      typeof extraParams.transport === "string"
        ? extraParams.transport
        : typeof extraParams.transport;
    log.warn(`ignoring invalid transport param: ${transportSummary}`);
  }
  const cachedContent = resolveExplicitCachedContent(extraParams);
  if (cachedContent) {
    streamParams.cachedContent = cachedContent;
  }

  for (const keys of [
    ["topP", "top_p"],
    ["frequencyPenalty", "frequency_penalty"],
    ["presencePenalty", "presence_penalty"],
  ] as const) {
    const value = resolveAliasedParamValue([extraParams], keys);
    if (typeof value === "number") {
      streamParams[keys[0]] = value;
    }
  }
  if (typeof extraParams.seed === "number") {
    streamParams.seed = extraParams.seed;
  }
  const resolvedStop = normalizeStopSequences(extraParams.stop);
  if (resolvedStop) {
    streamParams.stop = resolvedStop;
  }

  const resolveModelCacheRetention = (candidate?: ProviderRuntimeModel) =>
    resolveCacheRetention(
      extraParams,
      provider,
      typeof candidate?.api === "string" ? candidate.api : undefined,
      typeof candidate?.id === "string" ? candidate.id : undefined,
      candidate?.api === "openai-completions"
        ? resolveOpenAICompletionsCompat(candidate)
        : candidate?.compat,
      candidate?.baseUrl,
    );

  const underlying = requireBaseStreamFn(baseStreamFn);
  return (callModel, context, options) => {
    const cacheRetention = hasExtraParams ? resolveModelCacheRetention(callModel) : undefined;
    const cacheRetentionDefault =
      cachePreference &&
      resolvePromptCacheInputs(extraParams).allowsProfileDefault &&
      selectedRoute &&
      callModel.provider === selectedRoute.provider &&
      callModel.id === selectedRoute.id &&
      callModel.api === selectedRoute.api &&
      callModel.baseUrl === selectedRoute.baseUrl
        ? cachePreference.retention
        : undefined;
    if (Object.keys(streamParams).length === 0 && !cacheRetention && !cacheRetentionDefault) {
      return underlying(callModel, context, options);
    }
    const effectiveCacheRetentionDefault =
      options?.cacheRetentionDefault === undefined
        ? cacheRetentionDefault
        : options.cacheRetentionDefault;
    const effectiveCacheRetention = options?.cacheRetention ?? cacheRetention;
    const promptCacheTtl = options?.promptCacheTtl ?? streamParams.promptCacheTtl;
    return underlying(callModel, context, {
      ...streamParams,
      ...options,
      ...(effectiveCacheRetentionDefault !== undefined
        ? { cacheRetentionDefault: effectiveCacheRetentionDefault }
        : {}),
      ...(effectiveCacheRetention ? { cacheRetention: effectiveCacheRetention } : {}),
      ...(promptCacheTtl ? { promptCacheTtl } : {}),
    });
  };
}

function resolveRequestBodyConflicts(
  merged: Record<string, unknown>,
  sources: Array<Record<string, unknown> | undefined>,
): void {
  // Keep a single spelling intact for provider hooks. If both survived the spread, resolve
  // by source before the payload wrapper loses the distinction between layers.
  for (const keys of [CHAT_TEMPLATE_KWARGS_KEYS, EXTRA_BODY_KEYS]) {
    if (Object.hasOwn(merged, keys[0]) && Object.hasOwn(merged, keys[1])) {
      canonicalizeExtraParamAlias(merged, sources, keys);
    }
  }
}

function canonicalizeExtraParamAlias(
  merged: Record<string, unknown>,
  sources: Array<Record<string, unknown> | undefined>,
  keys: readonly [string, string],
  canonical = keys[0],
): void {
  const resolved = resolveAliasedParamValue(sources, keys);
  if (resolved !== undefined) {
    merged[canonical] = resolved;
    delete merged[keys[0] === canonical ? keys[1] : keys[0]];
  }
}

const OPENROUTER_RESPONSE_CACHE_PARAM_ALIASES = [
  ["responseCache", "response_cache"],
  OPENROUTER_RESPONSE_CACHE_TTL_KEYS,
  ["responseCacheClear", "response_cache_clear"],
] as const;

function canonicalizeOpenRouterResponseCacheParams(
  merged: Record<string, unknown>,
  sources: Array<Record<string, unknown> | undefined>,
): void {
  for (const keys of OPENROUTER_RESPONSE_CACHE_PARAM_ALIASES) {
    const resolved = resolveAliasedParamValue(sources, keys);
    if (resolved === undefined) {
      continue;
    }
    for (const key of keys) {
      delete merged[key];
    }
    merged[keys[0]] = resolved;
  }
}

function createParallelToolCallsWrapper(
  baseStreamFn: StreamFn | undefined,
  enabled: boolean,
): StreamFn {
  const underlying = requireBaseStreamFn(baseStreamFn);
  return (model, context, options) => {
    if (!isOpenAIResponsesApi(model.api) && model.api !== "openai-completions") {
      return underlying(model, context, options);
    }
    return streamWithPayloadPatch(underlying, model, context, options, (payloadObj) => {
      payloadObj.parallel_tool_calls = enabled;
    });
  };
}

const DEEPSEEK_V4_MODEL_IDS = new Set(["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"]);

function normalizeCompatibleModelId(modelId: string): string {
  const normalized = modelId.trim().toLowerCase();
  const suffixIndex = normalized.indexOf(":");
  const withoutSuffix = suffixIndex === -1 ? normalized : normalized.slice(0, suffixIndex);
  return withoutSuffix.slice(withoutSuffix.lastIndexOf("/") + 1);
}

function isOpenAICompletionsModel(
  model: Parameters<StreamFn>[0],
  modelIds: ReadonlySet<string>,
): boolean {
  const normalizedModelId = normalizeCompatibleModelId(model.id);
  return model.api === "openai-completions" && modelIds.has(normalizedModelId);
}

function isMicrosoftFoundryProviderId(provider: string): boolean {
  const normalizedProvider = provider.trim().toLowerCase();
  return (
    normalizedProvider === "microsoft-foundry" ||
    normalizedProvider.startsWith("microsoft-foundry-")
  );
}

function deepSeekV4NativeThinkingAllowedByCompat(model: Parameters<StreamFn>[0]): boolean {
  const compat = (model as ProviderRuntimeModel).compat;
  const configured = compat && typeof compat === "object" ? compat.thinkingFormat : undefined;
  if (typeof configured === "string") {
    return configured === "deepseek";
  }
  const detected = detectOpenAICompletionsCompat(model as ProviderRuntimeModel).defaults
    .thinkingFormat;
  return detected !== "openrouter" && detected !== "together" && detected !== "zai";
}

function createDeepSeekV4NonNativeCompatSanitizerWrapper(
  baseStreamFn: StreamFn | undefined,
): StreamFn | undefined {
  if (!baseStreamFn) {
    return undefined;
  }
  return (model, context, options) => {
    if (
      !isOpenAICompletionsModel(model, DEEPSEEK_V4_MODEL_IDS) ||
      (!isMicrosoftFoundryProviderId(model.provider) &&
        deepSeekV4NativeThinkingAllowedByCompat(model))
    ) {
      return baseStreamFn(model, context, options);
    }
    return streamWithPayloadPatch(baseStreamFn, model, context, options, (payload) => {
      delete payload.thinking;
      if (Array.isArray(payload.messages)) {
        for (const message of payload.messages) {
          if (message && typeof message === "object") {
            delete (message as Record<string, unknown>).reasoning_content;
          }
        }
      }
    });
  };
}

const MIMO_REASONING_OPENAI_COMPATIBLE_MODEL_IDS = new Set([
  "mimo-v2-pro",
  "mimo-v2-omni",
  "mimo-v2.5",
  "mimo-v2.5-pro",
  ...["flash", "pro", "pro-ultraspeed"].map((variant) => `mimo-v2.6-${variant}`),
]);
const MIMO_REASONING_AS_VISIBLE_TEXT_MODEL_IDS = new Set(["mimo-v2-pro", "mimo-v2-omni"]);

export function applyExtraParamsToAgent(
  agent: { streamFn?: StreamFn; repetitionGuard?: AgentOptions["repetitionGuard"] },
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelId: string,
  extraParamsOverride?: Record<string, unknown>,
  thinkingLevel?: ProviderThinkLevel,
  agentId?: string,
  workspaceDir?: string,
  model?: ProviderRuntimeModel,
  agentDir?: string,
  resolvedTransport?: AgentRuntimeTransport,
  options?: {
    preparedExtraParams?: Record<string, unknown>;
    cachePreference?: AgentRuntimeCachePreference;
    transportConfig?: OpenClawConfig;
    modelCallUrgency?: ModelCallUrgency;
    fallbackActive?: boolean;
    auth?: ProviderPrepareExtraParamsContext["auth"];
    nativeWebSearchPolicyContext?: NativeWebSearchToolPolicyParams;
    resolveOutputTokens?: TransportStream["resolveOutputTokens"];
  },
): {
  effectiveExtraParams: Record<string, unknown>;
  nativeWebSearchAllowedByToolPolicy: boolean | undefined;
  resolveOutputTokens?: TransportStream["resolveOutputTokens"];
} {
  const selectedModel = { provider, modelId };
  const providerRuntimeHandle = ensureProviderRuntimePluginHandle({
    ...selectedModel,
    config: options?.transportConfig ?? cfg,
    workspaceDir,
    runtimeHandle: getModelProviderRuntimePluginHandle(model),
  });
  const override = sanitizeExtraParamsOverride(extraParamsOverride);
  const effectiveExtraParams =
    options?.preparedExtraParams ??
    resolvePreparedExtraParams({
      cfg,
      transportConfig: options?.transportConfig,
      ...selectedModel,
      extraParamsOverride,
      thinkingLevel,
      agentId,
      agentDir,
      workspaceDir,
      model,
      resolvedTransport,
      providerRuntimeHandle,
      auth: options?.auth,
    });
  const providerStreamBase = agent.streamFn;
  const nativeWebSearchAllowedByToolPolicy = options?.nativeWebSearchPolicyContext
    ? isNativeWebSearchAllowedByToolPolicy({
        config: cfg,
        modelProvider: model?.provider,
        modelId: model?.id,
        agentId,
        ...options.nativeWebSearchPolicyContext,
      })
    : undefined;
  const { modelParams, agentModelParams } = resolveModelExtraParamSources({
    config: cfg,
    provider,
    modelId,
    agentId,
  });
  const pluginWrappedStreamFn =
    providerRuntimeHandle.plugin?.wrapStreamFn?.({
      config: options?.transportConfig ?? cfg,
      agentDir,
      workspaceDir,
      agentId,
      auth: options?.auth,
      nativeWebSearchAllowedByToolPolicy,
      ...selectedModel,
      extraParams: effectiveExtraParams,
      modelParams: { ...modelParams, ...agentModelParams },
      modelCallUrgency: options?.modelCallUrgency,
      fallbackActive: options?.fallbackActive,
      thinkingLevel,
      model,
      streamFn: providerStreamBase,
    }) ?? undefined;
  agent.streamFn = pluginWrappedStreamFn ?? providerStreamBase;
  const baseExtraParams =
    override && [...REQUEST_SCOPED_EXTRA_PARAM_KEYS].some((key) => Object.hasOwn(override, key))
      ? stripRequestScopedExtraParams(effectiveExtraParams)
      : effectiveExtraParams;
  const streamParams = override ? { ...baseExtraParams, ...override } : baseExtraParams;
  const repetitionGuard = streamParams?.repetitionGuard;
  agent.repetitionGuard = repetitionGuard === "aggressive" ? "aggressive" : "standard";
  if (
    repetitionGuard !== undefined &&
    repetitionGuard !== "standard" &&
    repetitionGuard !== "aggressive"
  ) {
    log.warn('ignoring invalid repetitionGuard param; expected "standard" or "aggressive"');
  }
  const wrappedStreamFn = createStreamFnWithExtraParams(
    agent.streamFn,
    streamParams,
    provider,
    options?.cachePreference,
    model,
  );

  if (wrappedStreamFn) {
    agent.streamFn = wrappedStreamFn;
  }

  if (
    shouldApplySiliconFlowThinkingOffCompat({
      ...selectedModel,
      thinkingLevel,
    })
  ) {
    agent.streamFn = createSiliconFlowThinkingWrapper(agent.streamFn);
  }
  const providerWrapperHandled =
    pluginWrappedStreamFn !== undefined &&
    pluginWrappedStreamFn !== providerStreamBase &&
    !pluginWrappedStreamFn.preservesGenericCompatibility;
  const cacheStreamParams = override
    ? { ...effectiveExtraParams, ...override }
    : effectiveExtraParams;
  agent.streamFn = createOpenRouterSystemCacheWrapper(agent.streamFn, cacheStreamParams);
  agent.streamFn = createOpenAIStringContentWrapper(agent.streamFn);
  agent.streamFn = createOpenAICompletionsStrictMessageKeysWrapper(agent.streamFn);

  if (!providerWrapperHandled) {
    agent.streamFn = createDeepSeekV4OpenAICompatibleThinkingWrapper({
      baseStreamFn: agent.streamFn,
      thinkingLevel,
      shouldPatchModel: (candidateModel) =>
        isOpenAICompletionsModel(candidateModel, DEEPSEEK_V4_MODEL_IDS) &&
        !isMicrosoftFoundryProviderId(candidateModel.provider) &&
        deepSeekV4NativeThinkingAllowedByCompat(candidateModel),
    });
    agent.streamFn = createDeepSeekV4NonNativeCompatSanitizerWrapper(agent.streamFn);

    agent.streamFn = createDeepSeekV4OpenAICompatibleThinkingWrapper({
      baseStreamFn: agent.streamFn,
      thinkingLevel,
      shouldPatchModel: (candidateModel) =>
        isOpenAICompletionsModel(candidateModel, MIMO_REASONING_OPENAI_COMPATIBLE_MODEL_IDS),
    });
    agent.streamFn = createThinkingOnlyFinalTextWrapper({
      baseStreamFn: agent.streamFn,
      shouldPatchModel: (candidateModel) =>
        isOpenAICompletionsModel(candidateModel, MIMO_REASONING_AS_VISIBLE_TEXT_MODEL_IDS),
    });

    agent.streamFn = createGoogleThinkingPayloadWrapper(agent.streamFn, thinkingLevel);

    agent.streamFn = createOpenAIResponsesContextManagementWrapper(agent.streamFn);
  }

  agent.streamFn = createMinimaxThinkingDisabledWrapper(agent.streamFn, thinkingLevel);

  const providerOutputTokens =
    pluginWrappedStreamFn && pluginWrappedStreamFn !== providerStreamBase
      ? resolveWrappedOutputReservation(
          options?.resolveOutputTokens,
          pluginWrappedStreamFn.resolveRequestOutputTokens ??
            providerRuntimeHandle.plugin?.resolveRequestOutputTokens,
        )
      : options?.resolveOutputTokens;
  const payloadPolicy = createOpenAICompletionsPayloadPolicyWrapper(
    requireBaseStreamFn(agent.streamFn),
    [effectiveExtraParams, override],
    providerOutputTokens,
  );
  agent.streamFn = payloadPolicy;

  const rawParallelToolCalls = resolveAliasedParamValue(
    [effectiveExtraParams, override],
    ["parallel_tool_calls", "parallelToolCalls"],
  );
  if (typeof rawParallelToolCalls === "boolean") {
    agent.streamFn = createParallelToolCallsWrapper(agent.streamFn, rawParallelToolCalls);
  } else if (rawParallelToolCalls != null) {
    const summary =
      typeof rawParallelToolCalls === "string" ? rawParallelToolCalls : typeof rawParallelToolCalls;
    log.warn(`ignoring invalid parallel_tool_calls param: ${summary}`);
  }

  // Payload patches run inside out. Apply the model's opt-out after extra_body
  // and parallel calls so the next observer sees only admitted controls.
  agent.streamFn = createOpenAICompletionsToolsCompatWrapper(agent.streamFn);
  return {
    effectiveExtraParams,
    nativeWebSearchAllowedByToolPolicy,
    resolveOutputTokens: resolveExplicitCachedContent(streamParams)
      ? undefined
      : payloadPolicy.resolveOutputTokens,
  };
}
