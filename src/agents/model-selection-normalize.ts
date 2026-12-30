import {
  findNormalizedProviderValue as findNormalizedProviderValueCore,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import {
  normalizeBuiltInProviderModelId,
  normalizeConfiguredProviderCatalogModelRef,
  normalizeStaticProviderModelIdWithPolicies,
} from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveManifestModelIdNormalizationPolicies } from "../plugins/manifest-model-id-normalization.js";
import { modelKey, stripRedundantProviderPrefix } from "../shared/model-key.js";
import {
  configuredModelKey,
  resolveConfiguredSelfPrefixedModelId,
} from "./configured-provider-model.js";
import type {
  ModelRef,
  ModelRefNormalizeOptions,
  ProviderModelIdNormalizationOptions,
} from "./model-ref-shared.js";
import { normalizeProviderModelIdWithRuntime } from "./provider-model-normalization.runtime.js";

const OPENROUTER_AUTO_COMPAT_ALIAS = "openrouter:auto";
type ConfiguredModelRefNormalizeOptions = ModelRefNormalizeOptions & {
  cfg?: OpenClawConfig;
  allowShortenedConfiguredRef?: boolean;
};

export function findNormalizedProviderValue<T>(
  entries: Record<string, T> | undefined,
  provider: string,
): T | undefined {
  return findNormalizedProviderValueCore(entries, provider);
}

export function parseModelRef(
  raw: string,
  defaultProvider: string,
  options?: ConfiguredModelRefNormalizeOptions,
): ModelRef | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (normalizeLowercaseStringOrEmpty(trimmed) === OPENROUTER_AUTO_COMPAT_ALIAS) {
    return normalizeModelRef("openrouter", "auto", options);
  }
  const slash = trimmed.indexOf("/");
  if (slash === -1) {
    return normalizeModelRef(defaultProvider, trimmed, options);
  }
  const providerRaw = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (!providerRaw || !model) {
    return null;
  }
  return normalizeModelRef(providerRaw, model, options);
}

export function normalizeStaticProviderModelId(
  provider: string,
  model: string,
  options: ProviderModelIdNormalizationOptions = {},
): string {
  const normalizedProvider = normalizeProviderId(provider);
  if (options.allowManifestNormalization === false) {
    return normalizeBuiltInProviderModelId(normalizedProvider, model);
  }
  return normalizeStaticProviderModelIdWithPolicies(
    normalizedProvider,
    model,
    resolveManifestModelIdNormalizationPolicies({ plugins: options.manifestPlugins }),
  );
}

export function resolveAgentDefaultModelParams(
  cfg: OpenClawConfig | undefined,
  provider: string,
  modelId: string,
): Record<string, unknown> | undefined {
  const configuredModels = cfg?.agents?.defaults?.models;
  if (!configuredModels) {
    return undefined;
  }
  const directKeys = [configuredModelKey(cfg, provider, modelId), `${provider}/${modelId}`];
  for (const key of directKeys) {
    const direct = configuredModels[key]?.params;
    if (direct && typeof direct === "object" && !Array.isArray(direct)) {
      return direct;
    }
  }

  const normalizedProvider = normalizeProviderId(provider);
  const normalizedModelId = normalizeStaticProviderModelId(normalizedProvider, modelId)
    .trim()
    .toLowerCase();
  for (const [rawKey, entry] of Object.entries(configuredModels)) {
    const slashIndex = rawKey.indexOf("/");
    if (slashIndex <= 0) {
      continue;
    }
    const candidateProvider = rawKey.slice(0, slashIndex);
    const candidateModelId = rawKey.slice(slashIndex + 1);
    if (
      normalizeProviderId(candidateProvider) === normalizedProvider &&
      normalizeStaticProviderModelId(normalizedProvider, candidateModelId).trim().toLowerCase() ===
        normalizedModelId
    ) {
      const candidate = entry.params;
      return candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? candidate
        : undefined;
    }
  }
  return undefined;
}

export function createStaticProviderModelIdNormalizer(
  options: ProviderModelIdNormalizationOptions = {},
): (provider: string, model: string) => string {
  if (options.allowManifestNormalization === false) {
    return (provider, model) =>
      normalizeBuiltInProviderModelId(normalizeProviderId(provider), model);
  }
  if (options.manifestPlugins) {
    const policies = resolveManifestModelIdNormalizationPolicies({
      plugins: options.manifestPlugins,
    });
    return (provider, model) =>
      normalizeStaticProviderModelIdWithPolicies(normalizeProviderId(provider), model, policies);
  }
  return (provider, model) => normalizeStaticProviderModelId(provider, model, options);
}

export function normalizeConfiguredProviderCatalogModelId(
  provider: string,
  model: string,
  options: ProviderModelIdNormalizationOptions = {},
): string {
  return normalizeConfiguredProviderCatalogModelRef(
    normalizeStaticProviderModelId(provider, model, options),
  );
}

export function createConfiguredProviderCatalogModelIdNormalizer(
  options: ProviderModelIdNormalizationOptions = {},
): (provider: string, model: string) => string {
  let normalizeStatic: ReturnType<typeof createStaticProviderModelIdNormalizer> | undefined;
  return (provider, model) =>
    normalizeConfiguredProviderCatalogModelRef(
      (normalizeStatic ??= createStaticProviderModelIdNormalizer(options))(provider, model),
    );
}

function normalizeProviderModelId(
  provider: string,
  model: string,
  options?: ModelRefNormalizeOptions,
): string {
  const providerModel = stripRedundantProviderPrefix(provider, model);
  const staticModelId = normalizeStaticProviderModelId(provider, providerModel, options);
  if (options?.allowPluginNormalization === false) {
    return staticModelId;
  }
  return (
    normalizeProviderModelIdWithRuntime({
      provider,
      context: {
        provider,
        modelId: staticModelId,
      },
    }) ?? staticModelId
  );
}

export function normalizeModelRef(
  provider: string,
  model: string,
  options?: ConfiguredModelRefNormalizeOptions,
): ModelRef {
  const normalizedProvider = normalizeProviderId(provider);
  const id = model.trim();
  const normalizedModel =
    resolveConfiguredSelfPrefixedModelId({
      cfg: options?.cfg,
      provider: normalizedProvider,
      model: id,
      allowShortened: options?.allowShortenedConfiguredRef,
    }) ?? normalizeProviderModelId(normalizedProvider, id, options);
  return { provider: normalizedProvider, model: normalizedModel };
}

export function resolveStaticAllowlistModelKey(
  raw: string,
  defaultProvider: string,
): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const slash = trimmed.indexOf("/");
  const providerRaw = slash === -1 ? defaultProvider : trimmed.slice(0, slash).trim();
  const modelRaw = slash === -1 ? trimmed : trimmed.slice(slash + 1).trim();
  if (!providerRaw || !modelRaw) {
    return null;
  }
  const provider = normalizeProviderId(providerRaw);
  return modelKey(provider, normalizeStaticProviderModelId(provider, modelRaw));
}
