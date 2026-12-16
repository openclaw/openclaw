import {
  findNormalizedProviderKey,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { resolvePrimaryStringValue } from "../../packages/normalization-core/src/string-coerce.js";
import { normalizeConfiguredProviderCatalogModelId } from "../agents/model-selection-normalize.js";
import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelRefForConfig,
} from "../config/model-input.js";
import type { AgentModelEntryConfig } from "../config/types.agent-defaults.js";
import type {
  ModelApi,
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type { OpenClawConfig, ModelApi, ModelDefinitionConfig, ModelProviderConfig };

export function applyAgentDefaultMediaModel(
  cfg: OpenClawConfig,
  kind: "image" | "video",
  primary: string,
): OpenClawConfig {
  if (cfg.agents?.defaults?.mediaModels?.[kind]) {
    return cfg;
  }
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        mediaModels: { ...cfg.agents?.defaults?.mediaModels, [kind]: { primary } },
      },
    },
  };
}
export {
  resolveAgentModelFallbackValues,
  resolveAgentModelPrimaryValue,
} from "../config/model-input.js";

export type AgentModelAliasEntry =
  | string
  | {
      modelRef: string;
      alias?: string;
    };

const LEGACY_OPENCODE_ZEN_DEFAULT_MODELS = new Set([
  "opencode/claude-opus-4-5",
  "opencode-zen/claude-opus-4-5",
]);

export const OPENCODE_ZEN_DEFAULT_MODEL = "opencode/claude-opus-5";

export type ProviderOnboardPresetAppliers<TArgs extends unknown[]> = {
  applyProviderConfig: (cfg: OpenClawConfig, ...args: TArgs) => OpenClawConfig;
  applyConfig: (cfg: OpenClawConfig, ...args: TArgs) => OpenClawConfig;
};

type ProviderPresetModels = ModelDefinitionConfig[] | (() => ModelDefinitionConfig[]);

function resolvePresetModels(models: ProviderPresetModels): ModelDefinitionConfig[] {
  return typeof models === "function" ? models() : models;
}

function resolveConnectionModels(
  cfg: OpenClawConfig,
  models: ProviderPresetModels,
): ModelDefinitionConfig[] {
  return cfg.models?.mode === "replace" ? resolvePresetModels(models) : [];
}

function completeProviderPreset(
  cfg: OpenClawConfig,
  next: OpenClawConfig,
  primaryModelRef: string | undefined,
): OpenClawConfig {
  return primaryModelRef && resolvePrimaryStringValue(cfg.agents?.defaults?.model) === undefined
    ? applyAgentDefaultModelPrimary(next, primaryModelRef)
    : next;
}

type ProviderModelMergeState = {
  providers: Record<string, ModelProviderConfig>;
  existingProvider?: ModelProviderConfig;
  existingModels: ModelDefinitionConfig[];
};

function normalizeProviderModelsForConfig(
  providerId: string,
  models: ModelDefinitionConfig[],
): ModelDefinitionConfig[] {
  let mutated = false;
  const next: ModelDefinitionConfig[] = [];
  const seenById = new Map<string, number>();

  for (const model of models) {
    const id = normalizeConfiguredProviderCatalogModelId(providerId, model.id);
    const normalized = id === model.id ? model : { ...model, id };
    if (normalized !== model) {
      mutated = true;
    }
    const existingIndex = seenById.get(normalized.id);
    if (existingIndex !== undefined) {
      mutated = true;
      next[existingIndex] = { ...normalized, ...next[existingIndex] };
      continue;
    }
    seenById.set(normalized.id, next.length);
    next.push(normalized);
  }

  return mutated ? next : models;
}

function normalizeModelProvidersForConfig(
  providers: Record<string, ModelProviderConfig> | undefined,
): Record<string, ModelProviderConfig> | undefined {
  if (!providers) {
    return providers;
  }

  let mutated = false;
  const nextProviders: Record<string, ModelProviderConfig> = {};
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    const models = providerConfig.models
      ? normalizeProviderModelsForConfig(providerId, providerConfig.models)
      : providerConfig.models;
    if (models !== providerConfig.models) {
      mutated = true;
      nextProviders[providerId] = { ...providerConfig, models };
      continue;
    }
    nextProviders[providerId] = providerConfig;
  }

  return mutated ? nextProviders : providers;
}

function resolveProviderModelMergeState(
  cfg: OpenClawConfig,
  providerId: string,
): ProviderModelMergeState {
  const providers: Record<string, ModelProviderConfig> = { ...cfg.models?.providers };
  const existingProviderKey = Object.hasOwn(providers, providerId)
    ? providerId
    : findNormalizedProviderKey(providers, providerId);
  const existingProvider =
    existingProviderKey !== undefined ? providers[existingProviderKey] : undefined;
  const existingModels: ModelDefinitionConfig[] = existingProvider?.models
    ? normalizeProviderModelsForConfig(providerId, existingProvider.models)
    : [];
  const normalizedProviderId = normalizeProviderId(providerId);
  for (const key of Object.keys(providers)) {
    if (key !== providerId && normalizeProviderId(key) === normalizedProviderId) {
      delete providers[key];
    }
  }
  return {
    providers,
    existingProvider: existingProvider
      ? { ...existingProvider, models: existingModels }
      : existingProvider,
    existingModels,
  };
}

function applyProviderConfigWithMergedModels(
  cfg: OpenClawConfig,
  params: {
    agentModels: Record<string, AgentModelEntryConfig>;
    providerId: string;
    providerState: ProviderModelMergeState;
    api: ModelApi;
    baseUrl: string;
    mergedModels: ModelDefinitionConfig[];
  },
): OpenClawConfig {
  const mergedModels = normalizeProviderModelsForConfig(params.providerId, params.mergedModels);
  const { apiKey: existingApiKey, ...existingProviderRest } =
    params.providerState.existingProvider ?? {};
  const normalizedApiKey = typeof existingApiKey === "string" ? existingApiKey.trim() : undefined;
  params.providerState.providers[params.providerId] = {
    ...existingProviderRest,
    baseUrl: params.baseUrl,
    api: params.api,
    ...(normalizedApiKey ? { apiKey: normalizedApiKey } : {}),
    models: mergedModels,
  };
  return applyOnboardAuthAgentModelsAndProviders(cfg, {
    agentModels: params.agentModels,
    providers: params.providerState.providers,
  });
}

function createProviderPresetAppliers<TArgs extends unknown[], TParams extends object>(params: {
  resolveParams: (cfg: OpenClawConfig, ...args: TArgs) => TParams | null | undefined;
  applyPreset: (cfg: OpenClawConfig, preset: TParams) => OpenClawConfig;
  primaryModelRef: string;
}): ProviderOnboardPresetAppliers<TArgs> {
  return {
    applyProviderConfig(cfg, ...args) {
      const resolved = params.resolveParams(cfg, ...args);
      return resolved ? params.applyPreset(cfg, resolved) : cfg;
    },
    applyConfig(cfg, ...args) {
      const resolved = params.resolveParams(cfg, ...args);
      if (!resolved) {
        return cfg;
      }
      return params.applyPreset(cfg, {
        ...resolved,
        primaryModelRef: params.primaryModelRef,
      });
    },
  };
}

export function withAgentModelAliases(
  existing: Record<string, AgentModelEntryConfig> | undefined,
  aliases: readonly AgentModelAliasEntry[],
): Record<string, AgentModelEntryConfig> {
  const next = normalizeAgentModelMapForConfig({ ...existing });
  for (const entry of aliases) {
    const normalized = typeof entry === "string" ? { modelRef: entry } : entry;
    const modelRef = normalizeAgentModelRefForConfig(normalized.modelRef);
    next[modelRef] = {
      ...next[modelRef],
      ...(normalized.alias ? { alias: next[modelRef]?.alias ?? normalized.alias } : {}),
    };
  }
  return next;
}

export function createAliasOnlyPresetAppliers(params: {
  modelRef: string;
  alias: string;
}): ProviderOnboardPresetAppliers<[]> {
  const applyProviderConfig = (cfg: OpenClawConfig): OpenClawConfig => {
    const models = { ...cfg.agents?.defaults?.models };
    models[params.modelRef] = {
      ...models[params.modelRef],
      alias: models[params.modelRef]?.alias ?? params.alias,
    };
    return {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: { ...cfg.agents?.defaults, models },
      },
    };
  };
  return {
    applyProviderConfig,
    applyConfig: (cfg) => applyAgentDefaultModelPrimary(applyProviderConfig(cfg), params.modelRef),
  };
}

function mergeOnboardProviderRequest(
  existing: ModelProviderConfig["request"],
  patch: ModelProviderConfig["request"],
): ModelProviderConfig["request"] {
  if (!existing) {
    return patch;
  }
  const merged = { ...existing, ...patch };
  if (!patch || !("auth" in patch)) {
    delete merged.auth;
  }
  if (!patch || !("headers" in patch)) {
    delete merged.headers;
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function withoutCatalogMetadata(provider: ModelProviderConfig): ModelProviderConfig {
  return provider.models?.some(
    (model) => model.family !== undefined || model.parameterCount !== undefined,
  )
    ? {
        ...provider,
        models: provider.models.map(
          ({ family: _family, parameterCount: _parameterCount, ...model }) => model,
        ),
      }
    : provider;
}

function mergeOnboardProviderConfigs(
  existingProviders: Record<string, ModelProviderConfig> | undefined,
  patchProviders: Record<string, ModelProviderConfig>,
): Record<string, ModelProviderConfig> {
  const merged: Record<string, ModelProviderConfig> = { ...existingProviders };
  for (const [providerId, patchProvider] of Object.entries(patchProviders)) {
    const providerConfig = withoutCatalogMetadata(patchProvider);
    const normalizedProviderId = normalizeProviderId(providerId);
    const patchProviderKey = Object.hasOwn(patchProviders, normalizedProviderId)
      ? normalizedProviderId
      : findNormalizedProviderKey(patchProviders, providerId);
    if (providerId !== patchProviderKey) {
      continue;
    }
    const existingProviderKey = findNormalizedProviderKey(existingProviders ?? {}, providerId);
    const existingProvider =
      existingProviders?.[providerId] ??
      (existingProviderKey ? existingProviders?.[existingProviderKey] : undefined);
    for (const key of Object.keys(existingProviders ?? {})) {
      if (key !== providerId && normalizeProviderId(key) === normalizedProviderId) {
        delete merged[key];
      }
    }
    if (!existingProvider) {
      merged[providerId] = providerConfig;
      continue;
    }
    const nextProvider = { ...existingProvider, ...providerConfig };
    for (const key of ["apiKey", "auth", "authHeader", "headers"] as const) {
      if (!(key in providerConfig)) {
        delete nextProvider[key];
      }
    }
    if (!("request" in providerConfig) || providerConfig.request) {
      const mergedRequest = mergeOnboardProviderRequest(
        existingProvider.request,
        providerConfig.request,
      );
      if (mergedRequest) {
        nextProvider.request = mergedRequest;
      } else {
        delete nextProvider.request;
      }
    }
    merged[providerId] = nextProvider;
  }
  return merged;
}

export function applyOnboardAuthAgentModelsAndProviders(
  cfg: OpenClawConfig,
  params: {
    agentModels: Record<string, AgentModelEntryConfig>;
    providers: Record<string, ModelProviderConfig>;
  },
): OpenClawConfig {
  const mergedAgentModels = normalizeAgentModelMapForConfig({
    ...cfg.agents?.defaults?.models,
    ...params.agentModels,
  });
  const mergedProviders = mergeOnboardProviderConfigs(cfg.models?.providers, params.providers);
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...cfg.agents?.defaults,
        models: mergedAgentModels,
      },
    },
    models: {
      ...cfg.models,
      mode: cfg.models?.mode ?? "merge",
      providers: mergedProviders,
    },
  };
}

export function applyAgentDefaultModelPrimary(
  cfg: OpenClawConfig,
  primary: string,
): OpenClawConfig {
  const defaults = cfg.agents?.defaults;
  const model = defaults?.model;
  const normalizedFallbacks = (typeof model === "string" ? undefined : model?.fallbacks)?.map(
    normalizeAgentModelRefForConfig,
  );
  const normalizedModels =
    defaults?.models === undefined ? undefined : normalizeAgentModelMapForConfig(defaults.models);
  const normalizedProviders = normalizeModelProvidersForConfig(cfg.models?.providers);
  return {
    ...cfg,
    agents: {
      ...cfg.agents,
      defaults: {
        ...defaults,
        model: {
          ...(normalizedFallbacks ? { fallbacks: normalizedFallbacks } : undefined),
          primary: normalizeAgentModelRefForConfig(primary),
        },
        ...(normalizedModels !== undefined ? { models: normalizedModels } : undefined),
      },
    },
    ...(normalizedProviders !== undefined
      ? {
          models: {
            ...cfg.models,
            providers: normalizedProviders,
          },
        }
      : undefined),
  };
}

export function applyOpencodeZenModelDefault(cfg: OpenClawConfig): {
  next: OpenClawConfig;
  changed: boolean;
} {
  const current = resolvePrimaryStringValue(cfg.agents?.defaults?.model);
  const normalizedCurrent =
    current && LEGACY_OPENCODE_ZEN_DEFAULT_MODELS.has(current)
      ? OPENCODE_ZEN_DEFAULT_MODEL
      : current;
  if (normalizedCurrent === OPENCODE_ZEN_DEFAULT_MODEL) {
    return { next: cfg, changed: false };
  }
  return {
    next: applyAgentDefaultModelPrimary(cfg, OPENCODE_ZEN_DEFAULT_MODEL),
    changed: true,
  };
}

export function applyProviderConfigWithDefaultModels(
  cfg: OpenClawConfig,
  params: {
    agentModels: Record<string, AgentModelEntryConfig>;
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    defaultModels: ModelDefinitionConfig[];
    defaultModelId?: string;
  },
): OpenClawConfig {
  const providerState = resolveProviderModelMergeState(cfg, params.providerId);
  const defaultModels = params.defaultModels;
  const defaultModelId = params.defaultModelId ?? defaultModels[0]?.id;
  const hasDefaultModel = defaultModelId
    ? providerState.existingModels.some((model) => model.id === defaultModelId)
    : true;
  const mergedModels =
    providerState.existingModels.length > 0
      ? hasDefaultModel || defaultModels.length === 0
        ? providerState.existingModels
        : [...providerState.existingModels, ...defaultModels]
      : defaultModels;
  return applyProviderConfigWithMergedModels(cfg, {
    ...params,
    providerState,
    mergedModels,
  });
}

export function applyProviderConfigWithDefaultModel(
  cfg: OpenClawConfig,
  params: {
    agentModels: Record<string, AgentModelEntryConfig>;
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    defaultModel: ModelDefinitionConfig;
    defaultModelId?: string;
  },
): OpenClawConfig {
  return applyProviderConfigWithDefaultModels(cfg, {
    ...params,
    defaultModels: [params.defaultModel],
    defaultModelId: params.defaultModelId ?? params.defaultModel.id,
  });
}

export function applyProviderConfigWithDefaultModelPreset(
  cfg: OpenClawConfig,
  params: {
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    defaultModel: ModelDefinitionConfig;
    defaultModelId?: string;
    aliases?: readonly AgentModelAliasEntry[];
    primaryModelRef?: string;
  },
): OpenClawConfig {
  return applyProviderConfigWithDefaultModelsPreset(cfg, {
    ...params,
    defaultModels: [params.defaultModel],
  });
}

export function createDefaultModelPresetAppliers<TArgs extends unknown[]>(params: {
  resolveParams: (
    cfg: OpenClawConfig,
    ...args: TArgs
  ) =>
    | Omit<Parameters<typeof applyProviderConfigWithDefaultModelPreset>[1], "primaryModelRef">
    | null
    | undefined;
  primaryModelRef: string;
}): ProviderOnboardPresetAppliers<TArgs> {
  return createProviderPresetAppliers({
    ...params,
    applyPreset: applyProviderConfigWithDefaultModelPreset,
  });
}

export function applyProviderConfigWithDefaultModelsPreset(
  cfg: OpenClawConfig,
  params: {
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    defaultModels: ProviderPresetModels;
    defaultModelId?: string;
    aliases?: readonly AgentModelAliasEntry[];
    primaryModelRef?: string;
  },
): OpenClawConfig {
  const next = applyProviderConfigWithDefaultModels(cfg, {
    ...params,
    agentModels: withAgentModelAliases(cfg.agents?.defaults?.models, params.aliases ?? []),
    defaultModels: resolvePresetModels(params.defaultModels),
  });
  return completeProviderPreset(cfg, next, params.primaryModelRef);
}

export function createDefaultModelsPresetAppliers<TArgs extends unknown[]>(params: {
  resolveParams: (
    cfg: OpenClawConfig,
    ...args: TArgs
  ) =>
    | Omit<Parameters<typeof applyProviderConfigWithDefaultModelsPreset>[1], "primaryModelRef">
    | null
    | undefined;
  primaryModelRef: string;
}): ProviderOnboardPresetAppliers<TArgs> {
  return createProviderPresetAppliers({
    ...params,
    applyPreset: applyProviderConfigWithDefaultModelsPreset,
  });
}

export function createDefaultModelsConnectionPresetAppliers<TArgs extends unknown[]>(
  params: Parameters<typeof createDefaultModelsPresetAppliers<TArgs>>[0],
): ProviderOnboardPresetAppliers<TArgs> {
  return createProviderPresetAppliers({
    ...params,
    applyPreset: (cfg, preset: Parameters<typeof applyProviderConfigWithDefaultModelsPreset>[1]) =>
      applyProviderConfigWithDefaultModelsPreset(cfg, {
        ...preset,
        defaultModels: resolveConnectionModels(cfg, preset.defaultModels),
      }),
  });
}

export function applyProviderConfigWithModelCatalog(
  cfg: OpenClawConfig,
  params: {
    agentModels: Record<string, AgentModelEntryConfig>;
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    catalogModels: ModelDefinitionConfig[];
  },
): OpenClawConfig {
  const providerState = resolveProviderModelMergeState(cfg, params.providerId);
  const catalogModels = params.catalogModels;
  const mergedModels =
    providerState.existingModels.length > 0
      ? [
          ...providerState.existingModels,
          ...catalogModels.filter(
            (model) => !providerState.existingModels.some((existing) => existing.id === model.id),
          ),
        ]
      : catalogModels;
  return applyProviderConfigWithMergedModels(cfg, {
    ...params,
    providerState,
    mergedModels,
  });
}

export function applyProviderConfigWithModelCatalogPreset(
  cfg: OpenClawConfig,
  params: {
    providerId: string;
    api: ModelApi;
    baseUrl: string;
    catalogModels: ProviderPresetModels;
    aliases?: readonly AgentModelAliasEntry[];
    primaryModelRef?: string;
  },
): OpenClawConfig {
  const next = applyProviderConfigWithModelCatalog(cfg, {
    ...params,
    agentModels: withAgentModelAliases(cfg.agents?.defaults?.models, params.aliases ?? []),
    catalogModels: resolvePresetModels(params.catalogModels),
  });
  return completeProviderPreset(cfg, next, params.primaryModelRef);
}

export function createModelCatalogPresetAppliers<TArgs extends unknown[]>(params: {
  resolveParams: (
    cfg: OpenClawConfig,
    ...args: TArgs
  ) =>
    | Omit<Parameters<typeof applyProviderConfigWithModelCatalogPreset>[1], "primaryModelRef">
    | null
    | undefined;
  primaryModelRef: string;
}): ProviderOnboardPresetAppliers<TArgs> {
  return createProviderPresetAppliers({
    ...params,
    applyPreset: applyProviderConfigWithModelCatalogPreset,
  });
}

export function applyProviderConnectionConfig(
  cfg: OpenClawConfig,
  params: Parameters<typeof applyProviderConfigWithModelCatalogPreset>[1],
): OpenClawConfig {
  return applyProviderConfigWithModelCatalogPreset(cfg, {
    ...params,
    catalogModels: resolveConnectionModels(cfg, params.catalogModels),
  });
}

export function createProviderConnectionPresetAppliers<TArgs extends unknown[]>(
  params: Parameters<typeof createModelCatalogPresetAppliers<TArgs>>[0],
): ProviderOnboardPresetAppliers<TArgs> {
  return createProviderPresetAppliers({ ...params, applyPreset: applyProviderConnectionConfig });
}

export { ensureStaticModelAllowlistEntry as ensureModelAllowlistEntry } from "../agents/model-allowlist-entry.js";
