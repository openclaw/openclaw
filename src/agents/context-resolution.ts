import {
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  supportsClaude1MContext,
} from "@openclaw/llm-core";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeConfiguredProviderCatalogModelId,
  stripSelfProviderModelPrefix,
} from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  createConfiguredProviderModelResolver,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveBundledContextWindowEstimate } from "./bundled-context-window-estimate.js";
import {
  lookupCachedContextTokens as lookupContextTokens,
  lookupCachedContextWindow as lookupContextWindow,
  minPositiveContextTokens,
  providerContextTokenCacheKey,
} from "./context-cache.js";
import { resolveModelExtraParamSources } from "./model-extra-params.js";

type ConfigModelEntry = { id?: string; contextWindow?: number; contextTokens?: number };
type ProviderConfigEntry = {
  models?: ConfigModelEntry[];
};
export type ModelsConfig = {
  providers?: Record<string, ProviderConfigEntry | undefined>;
};

export type ContextTokenResolutionParams = {
  cfg?: OpenClawConfig;
  provider?: string;
  modelProvider?: string;
  model?: string;
  fallbackContextTokens?: number;
  modelContextWindow?: number;
  modelContextTokens?: number;
  allowAsyncLoad?: boolean;
  allowUnscopedModelLookup?: boolean;
  claudeCli1M?: boolean;
  /** Reports with admitted model facts must not reuse a different cache generation. */
  allowCacheLookup?: boolean;
};

export type ModelContextTokenProjection = {
  contextTokens: number | undefined;
  authoredContextTokens: number | undefined;
};

const normalizePositiveContextTokens = (value: number | undefined) =>
  value !== undefined && value > 0 ? value : undefined;

const ANTHROPIC_CONTEXT_1M_TOKENS = 1_000_000;

function resolveProviderModelRef(params: {
  provider?: string;
  model?: string;
}): { provider: string; model: string } | undefined {
  const modelRaw = params.model?.trim();
  if (!modelRaw) {
    return undefined;
  }
  const providerRaw = params.provider?.trim();
  if (providerRaw) {
    const provider = normalizeProviderId(providerRaw);
    return provider ? { provider, model: modelRaw } : undefined;
  }
  const slash = modelRaw.indexOf("/");
  if (slash <= 0) {
    return undefined;
  }
  const provider = normalizeProviderId(modelRaw.slice(0, slash));
  const model = modelRaw.slice(slash + 1).trim();
  return provider && model ? { provider, model } : undefined;
}

/** Preserve shipped self-prefixed context refs after exact configured-row selection. */
function resolveConfiguredProviderModel(
  cfg: OpenClawConfig | undefined,
  provider: string,
  model: string,
): ConfigModelEntry | undefined {
  const providerConfig = resolveMergedModelProviderConfig(cfg, provider);
  const bareModel = stripSelfProviderModelPrefix(provider, model);
  const findModel = createConfiguredProviderModelResolver(
    providerConfig,
    provider,
    (id) =>
      resolveBundledContextWindowEstimate(provider, id)?.id ??
      normalizeConfiguredProviderCatalogModelId(provider, id),
  );
  return findModel(model) ?? (bareModel === model ? undefined : findModel(bareModel));
}

function resolveConfiguredRuntimeModel(
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelProvider: string | undefined,
  model: string,
): ConfigModelEntry | undefined {
  const explicitResult = resolveConfiguredProviderModel(cfg, provider, model);
  if (explicitResult) {
    return explicitResult;
  }
  const canonicalProvider = modelProvider?.trim();
  if (
    !canonicalProvider ||
    normalizeProviderId(canonicalProvider) === normalizeProviderId(provider)
  ) {
    return undefined;
  }
  return resolveConfiguredProviderModel(cfg, canonicalProvider, model);
}

/** Returns only the per-model contextTokens value authored in OpenClaw config. */
export function resolveAuthoredModelContextTokens(
  params: Pick<ContextTokenResolutionParams, "cfg" | "provider" | "modelProvider" | "model">,
): number | undefined {
  const ref = resolveProviderModelRef(params);
  const explicitProvider = params.provider?.trim();
  if (!ref || !explicitProvider) {
    return undefined;
  }
  return normalizePositiveContextTokens(
    resolveConfiguredRuntimeModel(params.cfg, explicitProvider, params.modelProvider, ref.model)
      ?.contextTokens,
  );
}

function resolveModelFamilyId(modelId: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  return normalized.includes("/") ? (normalized.split("/").at(-1) ?? normalized) : normalized;
}

export function resolveAnthropicFixedContextWindow(
  provider: string,
  model: string,
  options?: { claudeCli1M?: boolean },
): number | undefined {
  const modelId = resolveModelFamilyId(model);
  const isAnthropicProvider =
    provider === "anthropic" || provider === "anthropic-vertex" || provider === "claude-cli";
  if (!isAnthropicProvider) {
    return undefined;
  }
  // Native 1M models precede the older CLI opt-in gate; Mythos remains direct-API only.
  if (
    /^claude-fable-5(?=$|[^a-z0-9])/.test(modelId) ||
    (provider !== "claude-cli" && /^claude-mythos-5(?=$|[^a-z0-9])/.test(modelId)) ||
    resolveClaudeOpus5ModelIdentity({ id: modelId }) ||
    resolveClaudeSonnet5ModelIdentity({ id: modelId })
  ) {
    return ANTHROPIC_CONTEXT_1M_TOKENS;
  }
  if (!supportsClaude1MContext({ id: modelId })) {
    return undefined;
  }
  if (provider === "claude-cli" && !modelId.endsWith("[1m]") && options?.claudeCli1M !== true) {
    return undefined;
  }
  return ANTHROPIC_CONTEXT_1M_TOKENS;
}

/** Resolves an authored cap without lowering it to discovered model metadata. */
export function resolveConfiguredContextTokenLimits(
  params: Pick<ContextTokenResolutionParams, "cfg" | "modelProvider"> & {
    provider: string;
    model: string;
  },
  // Guards require whole finite tokens; cache lookup retains its existing numeric projection.
  normalize: (
    value: number | undefined,
  ) => number | null | undefined = normalizePositiveContextTokens,
): {
  effectiveConfiguredTokens?: number;
  configuredContextWindow?: number;
  fixedContextWindow?: number;
} {
  const provider = params.provider.trim();
  const model = params.model.trim();
  const configuredModel = resolveConfiguredRuntimeModel(
    params.cfg,
    provider,
    params.modelProvider,
    model,
  );
  return resolveConfiguredContextTokenLimitsForModel(
    { cfg: params.cfg, provider, model },
    configuredModel,
    normalize,
  );
}

function resolveConfiguredContextTokenLimitsForModel(
  params: Pick<ContextTokenResolutionParams, "cfg" | "claudeCli1M"> & {
    provider: string;
    model: string;
  },
  configuredModel: ConfigModelEntry | undefined,
  normalize: (value: number | undefined) => number | null | undefined,
) {
  const { model } = params;
  const provider = normalizeProviderId(params.provider);
  const extraParamSources = resolveModelExtraParamSources({
    config: params.cfg,
    provider,
    modelId: model,
  });
  const effectiveContext1M =
    extraParamSources.modelParams && Object.hasOwn(extraParamSources.modelParams, "context1m")
      ? extraParamSources.modelParams.context1m
      : extraParamSources.defaultParams?.context1m;
  const fixedContextWindow = resolveAnthropicFixedContextWindow(provider, model, {
    claudeCli1M: params.claudeCli1M || effectiveContext1M === true,
  });
  const configuredContextTokens = normalize(configuredModel?.contextTokens) ?? undefined;
  const configuredContextWindow = normalize(configuredModel?.contextWindow) ?? undefined;
  // Fixed provider contracts deliberately ignore materialized catalog windows.
  // Other runtimes must still keep an authored effective cap below its native window.
  const configuredTokenLimit = fixedContextWindow ?? configuredContextWindow;
  return {
    configuredContextWindow,
    fixedContextWindow,
    effectiveConfiguredTokens:
      configuredContextTokens === undefined
        ? undefined
        : configuredTokenLimit === undefined
          ? configuredContextTokens
          : Math.min(configuredContextTokens, configuredTokenLimit),
  };
}

export function resolveContextTokensForModelFromCache(
  params: ContextTokenResolutionParams,
): number | undefined {
  return resolveModelContextTokenProjectionFromCache(params).contextTokens;
}

export function resolveModelContextTokenProjectionFromCache(
  params: ContextTokenResolutionParams,
): ModelContextTokenProjection {
  const ref = resolveProviderModelRef(params);
  const explicitProvider = params.provider?.trim();
  let authoredContextTokens: number | undefined;

  if (ref && explicitProvider) {
    const configuredModel = resolveConfiguredRuntimeModel(
      params.cfg,
      explicitProvider,
      params.modelProvider,
      ref.model,
    );
    authoredContextTokens = normalizePositiveContextTokens(configuredModel?.contextTokens);
    const { effectiveConfiguredTokens, configuredContextWindow, fixedContextWindow } =
      resolveConfiguredContextTokenLimitsForModel(
        {
          cfg: params.cfg,
          provider: explicitProvider,
          model: ref.model,
          claudeCli1M: params.claudeCli1M,
        },
        configuredModel,
        normalizePositiveContextTokens,
      );
    const configuredTokens = effectiveConfiguredTokens ?? fixedContextWindow;
    if (configuredTokens !== undefined) {
      return { contextTokens: configuredTokens, authoredContextTokens };
    }
    const providerKey = providerContextTokenCacheKey(ref.provider, ref.model);
    const providerResult =
      params.allowCacheLookup === false ? undefined : lookupContextTokens(providerKey);
    const providerWindow =
      params.allowCacheLookup === false ? undefined : lookupContextWindow(providerKey);
    const discoveredCap = minPositiveContextTokens(
      providerResult,
      normalizePositiveContextTokens(params.modelContextTokens),
      providerWindow,
      normalizePositiveContextTokens(params.modelContextWindow),
    );
    if (discoveredCap !== undefined) {
      return {
        contextTokens:
          configuredContextWindow === undefined
            ? discoveredCap
            : Math.min(discoveredCap, configuredContextWindow),
        authoredContextTokens,
      };
    }
    const routeWindow =
      configuredContextWindow ??
      minPositiveContextTokens(
        params.allowCacheLookup === false
          ? undefined
          : lookupContextTokens(providerContextTokenCacheKey(ref.provider, ref.model, "estimate")),
        resolveBundledContextWindowEstimate(ref.provider, ref.model)?.contextWindow,
      );
    if (routeWindow !== undefined) {
      return { contextTokens: routeWindow, authoredContextTokens };
    }
  }

  if (params.allowCacheLookup === false || params.allowUnscopedModelLookup === false) {
    return { contextTokens: params.fallbackContextTokens, authoredContextTokens };
  }

  // Model-only calls use the raw discovery key.
  const bareResult = lookupContextTokens(params.model);
  const bareWindow = lookupContextWindow(params.model);
  const bareCap = minPositiveContextTokens(bareResult, bareWindow);
  return { contextTokens: bareCap ?? params.fallbackContextTokens, authoredContextTokens };
}
