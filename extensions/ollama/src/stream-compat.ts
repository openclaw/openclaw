import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  createLazyRuntimeModule,
  createLazyRuntimeSurface,
} from "openclaw/plugin-sdk/lazy-runtime";
import { findNormalizedProviderValue } from "openclaw/plugin-sdk/model-ref-parse";
import type {
  OpenClawConfig,
  ProviderRuntimeModel,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  createMoonshotThinkingWrapper,
  normalizeProviderId,
  resolveMoonshotThinkingType,
} from "openclaw/plugin-sdk/provider-model-shared";
import { isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { isOllamaCloudOrigin, OLLAMA_CLOUD_PROVIDER_ID } from "./defaults.js";
import {
  readOllamaThinkingMapValue,
  supportsOllamaCloudFullThinkingEffort,
  type OllamaThinkValue,
} from "./model-reasoning.js";
import { readProviderBaseUrl, resolveOllamaBaseUrlForRun } from "./provider-base-url.js";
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

  // Allow remote/LAN Ollama OpenAI-compatible endpoints when the provider id
  // itself indicates Ollama usage (for example "my-ollama").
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
  model?: ProviderRuntimeModel,
): OllamaThinkValue | undefined {
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "off") {
    return false;
  }
  const level = value === "adaptive" ? "high" : value;
  const mapped = readOllamaThinkingMapValue(
    Object.entries(model?.thinkingLevelMap ?? {}).find(([key]) => key === level)?.[1],
  );
  if (mapped !== undefined) {
    return mapped;
  }
  if (value === "low" || value === "medium" || value === "high") {
    return value;
  }
  if (value === "max") {
    // Verified full-effort Cloud families accept native max. Keep the shipped
    // high fallback for local and model-specific contracts without that tier.
    return nativeMax ? "max" : "high";
  }
  if (value === "minimal") {
    return "low";
  }
  if (value === "xhigh" || value === "adaptive") {
    // Without discovered tiers, preserve the legacy high mapping.
    return "high";
  }
  return undefined;
}

export function supportsNativeOllamaMax(
  model: Pick<ProviderRuntimeModel, "id" | "provider"> | undefined,
  baseUrl: string | undefined,
  providerId?: string,
): boolean {
  // Gate on the server receiving the request, not where the model runs: ollama.com
  // accepts max, but Ollama 0.21.2 and earlier reject it, also when relaying `:cloud`.
  const sendsToOllamaCloud =
    normalizeProviderId(model?.provider ?? "") === OLLAMA_CLOUD_PROVIDER_ID ||
    normalizeProviderId(providerId ?? "") === OLLAMA_CLOUD_PROVIDER_ID ||
    isOllamaCloudOrigin(baseUrl);
  return sendsToOllamaCloud && supportsOllamaCloudFullThinkingEffort(model?.id ?? "");
}

function shouldForwardNativeOllamaThink(
  model: ProviderRuntimeModel | undefined,
  think: OllamaThinkValue,
): boolean {
  // Ollama accepts top-level `think` as the native chat contract, but rejects
  // truthy values for models known not to expose thinking support.
  return think === false || model?.reasoning !== false;
}

/** Configured `think` that the native transport sends, when the model accepts it. */
export function resolveOllamaConfiguredThink(
  model: ProviderRuntimeModel,
  nativeMax: boolean,
): OllamaThinkValue | undefined {
  const think = normalizeOllamaThinkValue(
    model.params?.think ?? model.params?.thinking,
    nativeMax,
    model,
  );
  return think !== undefined && shouldForwardNativeOllamaThink(model, think) ? think : undefined;
}

/**
 * Maps an explicit per-run thinking level to the native Ollama `think` value.
 * Direct completions skip the agent compat wrapper, so they need the same
 * level mapping and forwarding gate here; otherwise non-off levels silently
 * disappear from the wire request.
 */
export function resolveOllamaRuntimeThink(
  level: unknown,
  nativeMax: boolean,
  model: ProviderRuntimeModel,
): OllamaThinkValue | undefined {
  const think = normalizeOllamaThinkValue(level, nativeMax, model);
  return think !== undefined && shouldForwardNativeOllamaThink(model, think) ? think : undefined;
}

export function resolveOllamaConfiguredNumCtx(model: ProviderRuntimeModel): number | undefined {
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
  const model = ctx.model;
  const isNativeOllamaTransport = model?.api === "ollama";

  if (model) {
    const providerId = model.provider.trim() ? model.provider : ctx.provider;
    if (
      shouldInjectOllamaCompatNumCtx({
        model,
        config: ctx.config,
        providerId,
      })
    ) {
      streamFn = wrapOllamaCompatNumCtx(streamFn, resolveOllamaNumCtx(model));
    }
  }

  // Same precedence as the transport from createStreamFn: provider URL, then model URL.
  const baseUrl = resolveOllamaBaseUrlForRun({
    modelBaseUrl: model?.baseUrl,
    providerBaseUrl: readProviderBaseUrl(
      resolveConfiguredOllamaProviderConfig({ config: ctx.config, providerId: ctx.provider }),
    ),
  });
  const nativeMax = supportsNativeOllamaMax(model, baseUrl, ctx.provider);
  const configuredThinkValue = model
    ? normalizeOllamaThinkValue(model.params?.think ?? model.params?.thinking, nativeMax, model)
    : undefined;
  const runtimeThinkValue = isNativeOllamaTransport
    ? normalizeOllamaThinkValue(ctx.thinkingLevel, nativeMax, model)
    : undefined;
  // "off" is also the implicit agent default. Preserve explicit native Ollama
  // model config unless the active run requests a non-off thinking level.
  const ollamaThinkValue =
    ctx.thinkingLevel === "off" && configuredThinkValue !== undefined
      ? undefined
      : runtimeThinkValue;
  if (ollamaThinkValue !== undefined && shouldForwardNativeOllamaThink(model, ollamaThinkValue)) {
    streamFn = createLazyPayloadPatchStreamWrapper(streamFn, ({ payload }) => {
      payload.think = ollamaThinkValue;
    });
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
    return async (selectedModel, context, options) => {
      options?.signal?.throwIfAborted();
      const stream = await loadStream();
      options?.signal?.throwIfAborted();
      return stream(selectedModel, context, options);
    };
  }
  return streamFn;
}
