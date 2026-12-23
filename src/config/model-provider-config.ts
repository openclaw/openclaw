import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { stripSelfProviderModelPrefix } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { asOptionalRecord as readRecord } from "@openclaw/normalization-core/record-coerce";
import { ALL_THINKING_LEVELS } from "../auto-reply/thinking.shared.js";
import type { ProviderRouteOverridePresence } from "../plugin-sdk/provider-model-types.js";
import { mergeProviderModelRows } from "./model-provider-rows.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

type MergedModelProviderEntry = {
  providerKey: string;
  providerConfig: ModelProviderConfig;
};

export function findConfiguredProviderModel<T extends { id: string }>(
  providerConfig: { models?: readonly T[] } | undefined,
  provider: string,
  modelId: string,
  canonicalizeModelId?: (modelId: string) => string,
) {
  return createConfiguredProviderModelResolver(
    providerConfig,
    provider,
    canonicalizeModelId,
  )(modelId);
}

export function resolveMergedModelProviderModels<T extends { id: string }>(params: {
  models: readonly T[] | undefined;
  normalizeModelId: (modelId: string) => string | undefined;
}): ReadonlyMap<string, T> {
  const models = new Map<string, T>();
  for (const model of params.models ?? []) {
    const modelId = params.normalizeModelId(model.id);
    if (!modelId) {
      continue;
    }
    const existing = models.get(modelId);
    if (!existing) {
      models.set(modelId, model);
      continue;
    }
    models.set(modelId, mergeProviderModelRows(existing, model));
  }
  return models;
}

export function createConfiguredProviderModelResolver<T extends { id: string }>(
  providerConfig: { models?: readonly T[] } | undefined,
  provider: string,
  canonicalizeModelId?: (modelId: string) => string,
): (modelId: string) => T | undefined {
  const canonicalize = (id: string) =>
    stripSelfProviderModelPrefix(provider, id) !== id ? id : canonicalizeModelId?.(id).trim() || id;
  let configuredModels: Map<string, T> | undefined;
  let hasFallback = false;
  let legacyRows: [string, T][] | undefined;
  return (modelId) => {
    const id = modelId.trim();
    if (!configuredModels) {
      const exactRows = resolveMergedModelProviderModels({
        models: providerConfig?.models,
        normalizeModelId: (candidate) => candidate.trim(),
      });
      configuredModels = new Map();
      for (const [candidate, row] of exactRows) {
        const canonical = canonicalize(candidate);
        if (!configuredModels.has(canonical)) {
          configuredModels.set(canonical, row);
        }
      }
      for (const [candidate, row] of exactRows) {
        configuredModels.set(candidate, row);
      }
    }
    const rows = configuredModels;
    const canonicalId = canonicalize(id);
    const exact = rows.get(id) ?? rows.get(canonicalId);
    if (exact) {
      return exact;
    }
    if (!legacyRows) {
      if (hasFallback) {
        legacyRows = [];
        for (const [candidate, row] of rows) {
          const legacy = stripSelfProviderModelPrefix(provider, candidate);
          if (legacy !== candidate) {
            legacyRows.push([legacy, row]);
          }
        }
      }
      hasFallback = true;
    }
    for (const [candidate, row] of legacyRows ?? rows) {
      const legacy = legacyRows ? candidate : stripSelfProviderModelPrefix(provider, candidate);
      if (
        (legacyRows !== undefined || legacy !== candidate) &&
        (legacy === id || canonicalize(legacy.trim()) === canonicalId)
      ) {
        return row;
      }
    }
    return undefined;
  };
}

function hasNonEmptyRecord(value: unknown): boolean {
  const record = readRecord(value);
  return record !== undefined && Object.keys(record).length > 0;
}

const CANONICAL_THINKING_LEVELS: ReadonlySet<string> = new Set(ALL_THINKING_LEVELS);

function hasRequestCompatOverrides(compat: ModelDefinitionConfig["compat"]): boolean {
  return Object.entries(compat ?? {}).some(([key, value]) => {
    if (key === "supportsReasoningEffort") {
      return value !== true;
    }
    if (key === "supportedReasoningEfforts") {
      return !(
        Array.isArray(value) &&
        value.some((effort) => effort !== "none") &&
        value.every(
          (effort) =>
            typeof effort === "string" &&
            /^(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/u.test(effort),
        )
      );
    }
    if (key === "thinkingLevels") {
      return !(
        Array.isArray(value) &&
        value.some((level) => level !== "off") &&
        value.every((level) => typeof level === "string" && CANONICAL_THINKING_LEVELS.has(level))
      );
    }
    if (key === "defaultThinkingLevel") {
      return !(typeof value === "string" && CANONICAL_THINKING_LEVELS.has(value));
    }
    if (key === "supportsTemperature") {
      return typeof value !== "boolean";
    }
    if (key === "codeMode") {
      return value !== "preferred" && value !== "capable";
    }
    return true;
  });
}

export function createModelProviderRouteOverrideResolver(params: {
  provider: string;
  authoredConfig?: OpenClawConfig;
  canonicalizeModelId?: (modelId: string) => string;
}): (modelId?: string) => ProviderRouteOverridePresence {
  const providerConfig = resolveMergedModelProviderConfig(params.authoredConfig, params.provider);
  if (!providerConfig) {
    return () => "none";
  }
  if (
    readRecord(providerConfig.localService) !== undefined ||
    hasNonEmptyRecord(providerConfig.headers) ||
    hasNonEmptyRecord(providerConfig.request) ||
    hasNonEmptyRecord(providerConfig.params) ||
    typeof providerConfig.authHeader === "boolean" ||
    typeof providerConfig.timeoutSeconds === "number"
  ) {
    return () => "present";
  }
  const findModel = createConfiguredProviderModelResolver(
    providerConfig,
    params.provider,
    params.canonicalizeModelId,
  );
  return (modelId) => {
    if (!modelId) {
      return "none";
    }
    const configuredModel = findModel(modelId);
    return configuredModel &&
      (hasNonEmptyRecord(configuredModel.headers) ||
        hasNonEmptyRecord(configuredModel.params) ||
        hasRequestCompatOverrides(configuredModel.compat))
      ? "present"
      : "none";
  };
}

export function resolveMergedModelProviderEntry(
  config: OpenClawConfig | undefined,
  provider: string,
): MergedModelProviderEntry | undefined {
  const requestedProvider = provider.trim();
  const normalizedProvider = normalizeProviderId(requestedProvider);
  if (!normalizedProvider) {
    return undefined;
  }
  const providers = Object.entries(config?.models?.providers ?? {});
  const exactKey = providers.find(([providerId]) => providerId.trim() === requestedProvider)?.[0];
  const fallbackKey = providers.find(
    ([providerId]) => normalizeProviderId(providerId) === normalizedProvider,
  )?.[0];
  const providerKey = (exactKey ?? fallbackKey)?.trim();
  if (!providerKey) {
    return undefined;
  }
  let matched: ModelProviderConfig | undefined;
  for (const [providerId, providerConfig] of providers) {
    if (providerId.trim() !== providerKey) {
      continue;
    }
    matched = matched
      ? {
          ...matched,
          ...providerConfig,
          models: providerConfig.models ?? matched.models,
        }
      : providerConfig;
  }
  return matched ? { providerKey, providerConfig: matched } : undefined;
}

export function resolveMergedModelProviderConfig(
  config: OpenClawConfig | undefined,
  provider: string,
): ModelProviderConfig | undefined {
  return resolveMergedModelProviderEntry(config, provider)?.providerConfig;
}

export function projectModelProviderConfig(
  config: OpenClawConfig | undefined,
  providerId: string,
  overrides: Pick<ModelProviderConfig, "baseUrl"> &
    Partial<Pick<ModelProviderConfig, "api" | "auth">>,
): OpenClawConfig {
  const provider = normalizeProviderId(providerId);
  const entry = resolveMergedModelProviderEntry(config, provider);
  const providerKey = entry?.providerKey ?? provider;
  const providers = Object.fromEntries(
    Object.entries(config?.models?.providers ?? {}).filter(
      ([candidate]) => normalizeProviderId(candidate) !== provider || candidate === providerKey,
    ),
  );
  return {
    ...config,
    models: {
      ...config?.models,
      providers: {
        ...providers,
        [providerKey]: { ...(entry?.providerConfig ?? { models: [] }), ...overrides },
      },
    },
  };
}
