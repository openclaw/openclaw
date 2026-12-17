import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createLazyRuntimeModule,
  createLazyRuntimeSurface,
} from "openclaw/plugin-sdk/lazy-runtime";
import { findNormalizedProviderValue } from "openclaw/plugin-sdk/model-ref-parse";
import type {
  OpenClawConfig,
  ProviderRuntimeModel,
  ProviderPlugin,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  createMoonshotThinkingWrapper,
  normalizeProviderId,
  resolveMoonshotThinkingType,
} from "openclaw/plugin-sdk/provider-model-shared";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  isOllamaCloudOrigin,
  OLLAMA_CLOUD_BASE_URL,
  OLLAMA_CLOUD_PROVIDER_ID,
} from "./defaults.js";
import {
  readOllamaThinkingMapValue,
  supportsOllamaCloudFullThinkingEffort,
  type OllamaThinkValue,
} from "./model-reasoning.js";
import {
  readProviderBaseUrl,
  resolveOllamaBaseUrlForRun,
  resolveOllamaChatUrl,
} from "./provider-base-url.js";
import { isOllamaCloudKimiModelRef } from "./sanitizers/kimi-inline-reasoning.js";

export type { OllamaThinkValue } from "./model-reasoning.js";

const loadProviderStreamRuntime = createLazyRuntimeModule(
  () => import("openclaw/plugin-sdk/provider-stream-shared"),
);
const loadToolNameAliases = createLazyRuntimeModule(() => import("./tool-name-aliases.js"));

function createLazyPayloadPatchStreamWrapper(
  baseFn: StreamFn | undefined,
  patchPayload: Parameters<
    (typeof import("openclaw/plugin-sdk/provider-stream-shared"))["createPayloadPatchStreamWrapper"]
  >[1],
): StreamFn {
  const loadStream = createLazyRuntimeSurface(loadProviderStreamRuntime, (runtime) =>
    runtime.createPayloadPatchStreamWrapper(baseFn, patchPayload),
  );
  return async (model, context, options) => {
    options?.signal?.throwIfAborted();
    const stream = await loadStream();
    options?.signal?.throwIfAborted();
    return stream(model, context, options);
  };
}

export function resolveConfiguredOllamaProviderConfig(params: {
  config?: OpenClawConfig;
  providerId?: string;
}) {
  const providerId = params.providerId?.trim();
  if (!providerId) {
    return undefined;
  }
  const providers = params.config?.models?.providers;
  return providers?.[providerId] ?? findNormalizedProviderValue(providers, providerId);
}

export function resolveOllamaProviderBaseUrlForRun(params: {
  config?: OpenClawConfig;
  providerId: string;
  modelId: string;
}): string | undefined {
  const provider = resolveConfiguredOllamaProviderConfig(params);
  const model = provider?.models?.find((entry) => entry.id === params.modelId);
  const providerBaseUrl =
    readProviderBaseUrl(provider) ??
    (normalizeProviderId(params.providerId) === OLLAMA_CLOUD_PROVIDER_ID
      ? OLLAMA_CLOUD_BASE_URL
      : undefined);
  if (
    model?.baseUrl?.trim() &&
    (!providerBaseUrl ||
      resolveOllamaChatUrl(model.baseUrl) !== resolveOllamaChatUrl(providerBaseUrl))
  ) {
    return undefined;
  }
  return providerBaseUrl;
}

export function isOllamaCompatProvider(model: {
  provider?: string;
  baseUrl?: string;
  api?: string;
}): boolean {
  const providerId = normalizeProviderId(model.provider ?? "");
  if (providerId === "ollama") {
    return true;
  }
  if (!model.baseUrl) {
    return false;
  }
  const parsed = URL.parse(model.baseUrl);
  if (!parsed) {
    return false;
  }
  if (isLoopbackHost(parsed.hostname) && parsed.port === "11434") {
    return true;
  }

  const providerHintsOllama = providerId.includes("ollama");
  const isOllamaPort = parsed.port === "11434";
  const isOllamaCompatPath = parsed.pathname === "/" || /^\/v1\/?$/i.test(parsed.pathname);
  return providerHintsOllama && isOllamaPort && isOllamaCompatPath;
}

export function resolveOllamaCompatNumCtxEnabled(params: {
  config?: OpenClawConfig;
  providerId?: string;
}): boolean {
  return resolveConfiguredOllamaProviderConfig(params)?.injectNumCtxForOpenAICompat ?? true;
}

export function shouldInjectOllamaCompatNumCtx(params: {
  model: { api?: string; provider?: string; baseUrl?: string };
  config?: OpenClawConfig;
  providerId?: string;
}): boolean {
  if (params.model.api !== "openai-completions") {
    return false;
  }
  if (!isOllamaCompatProvider(params.model)) {
    return false;
  }
  return resolveOllamaCompatNumCtxEnabled({
    config: params.config,
    providerId: params.providerId,
  });
}

export function wrapOllamaCompatNumCtx(baseFn: StreamFn | undefined, numCtx: number): StreamFn {
  return createLazyPayloadPatchStreamWrapper(baseFn, ({ payload }) => {
    if (!payload.options || typeof payload.options !== "object") {
      payload.options = {};
    }
    (payload.options as Record<string, unknown>).num_ctx = numCtx;
  });
}

function normalizeOllamaThinkValue(
  value: unknown,
  nativeMax: boolean,
  model: ProviderRuntimeModel,
): OllamaThinkValue | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "off") {
    return false;
  }
  const level = value === "adaptive" ? "high" : value;
  const mapped = readOllamaThinkingMapValue(
    Object.entries(model.thinkingLevelMap ?? {}).find(([key]) => key === level)?.[1],
  );
  if (mapped !== undefined) {
    return mapped;
  }
  if (value === "low" || value === "medium" || value === "high") {
    return value;
  }
  if (value === "max") {
    return nativeMax ? "max" : "high";
  }
  if (value === "minimal") {
    return "low";
  }
  if (value === "xhigh" || value === "adaptive") {
    return "high";
  }
  return undefined;
}

function supportsNativeOllamaMax(
  model: Pick<ProviderRuntimeModel, "id">,
  baseUrl: string | undefined,
  providerId?: string,
): boolean {
  const sendsToOllamaCloud =
    normalizeProviderId(providerId ?? "") === OLLAMA_CLOUD_PROVIDER_ID ||
    isOllamaCloudOrigin(baseUrl);
  return sendsToOllamaCloud && supportsOllamaCloudFullThinkingEffort(model.id);
}

function shouldForwardNativeOllamaThink(
  model: ProviderRuntimeModel | undefined,
  think: OllamaThinkValue,
): boolean {
  return think === false || model?.reasoning !== false;
}

export function resolveOllamaThink(
  model: ProviderRuntimeModel,
  baseUrl: string | undefined,
  level: ProviderWrapStreamFnContext["thinkingLevel"],
  providerId?: string,
): OllamaThinkValue | undefined {
  const nativeMax = supportsNativeOllamaMax(model, baseUrl, providerId);
  const configured = normalizeOllamaThinkValue(
    model.params?.think ?? model.params?.thinking,
    nativeMax,
    model,
  );
  const requested = normalizeOllamaThinkValue(level, nativeMax, model);
  const candidates = level === "off" ? [configured, requested] : [requested, configured];
  return candidates.find(
    (think) => think !== undefined && shouldForwardNativeOllamaThink(model, think),
  );
}

export function resolveOllamaConfiguredNumCtx(
  model: Pick<ProviderRuntimeModel, "params">,
): number | undefined {
  const raw = model.params?.num_ctx;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return undefined;
  }
  return Math.floor(raw);
}

function resolveOllamaNumCtx(model: ProviderRuntimeModel): number {
  return (
    resolveOllamaConfiguredNumCtx(model) ??
    Math.max(1, Math.floor(model.contextTokens ?? model.contextWindow ?? model.maxTokens))
  );
}

export function createConfiguredOllamaCompatStreamWrapper(
  ctx: ProviderWrapStreamFnContext,
): StreamFn | undefined {
  let streamFn = ctx.streamFn;
  let numCtx: number | undefined;
  const model = ctx.model;

  if (model) {
    const providerId = model.provider.trim() ? model.provider : ctx.provider;
    if (
      shouldInjectOllamaCompatNumCtx({
        model,
        config: ctx.config,
        providerId,
      })
    ) {
      numCtx = resolveOllamaNumCtx(model);
      streamFn = wrapOllamaCompatNumCtx(streamFn, numCtx);
    }
  }

  if (model?.api === "ollama" && ctx.thinkingLevel !== undefined) {
    const providerBaseUrl = resolveOllamaProviderBaseUrlForRun({
      config: ctx.config,
      providerId: ctx.provider,
      modelId: model.id,
    });
    const baseUrl = resolveOllamaBaseUrlForRun({
      modelBaseUrl: model.baseUrl,
      providerBaseUrl,
    });
    const think = resolveOllamaThink(
      model,
      baseUrl,
      ctx.thinkingLevel,
      providerBaseUrl ? ctx.provider : undefined,
    );
    if (think !== undefined) {
      streamFn = createLazyPayloadPatchStreamWrapper(streamFn, ({ payload, options }) => {
        // The native serializer already maps a per-call level, including
        // intentional omission for a model that cannot enable thinking.
        if (options?.reasoning === undefined) {
          payload.think = think;
        }
      });
    }
  }

  if (normalizeProviderId(ctx.provider) === "ollama" && isOllamaCloudKimiModelRef(ctx.modelId)) {
    const thinkingType = resolveMoonshotThinkingType({
      configuredThinking: ctx.extraParams?.thinking,
      thinkingLevel: ctx.thinkingLevel,
    });
    streamFn = createMoonshotThinkingWrapper(streamFn, thinkingType);
  }

  if (model?.api === "openai-completions" && isOllamaCompatProvider(model)) {
    const underlying = streamFn;
    const loadStream = createLazyRuntimeSurface(loadToolNameAliases, (runtime) =>
      runtime.wrapOllamaToolNames(underlying),
    );
    const wrapped: StreamFn & Pick<ProviderPlugin, "resolveRequestOutputTokens"> = async (
      selectedModel,
      context,
      options,
    ) => {
      options?.signal?.throwIfAborted();
      const stream = await loadStream();
      options?.signal?.throwIfAborted();
      return stream(selectedModel, context, options);
    };
    wrapped.resolveRequestOutputTokens = (_model, { extraBody }, transportLimit) => {
      const payloadOptions = extraBody?.options;
      if (payloadOptions === undefined && numCtx === undefined) {
        return transportLimit;
      }
      const params = isRecord(payloadOptions) ? payloadOptions : undefined;
      const contextWindow =
        payloadOptions === undefined ? numCtx : resolveOllamaConfiguredNumCtx({ params });
      if (!contextWindow) {
        return null;
      }
      const budget =
        transportLimit && typeof transportLimit === "object"
          ? transportLimit
          : { maxTokens: transportLimit };
      return {
        ...budget,
        maxTokens: params?.num_predict === undefined ? budget.maxTokens : null,
        contextWindow,
      };
    };
    return wrapped;
  }
  return streamFn;
}
