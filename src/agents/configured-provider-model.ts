import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { modelKey, stripRedundantProviderPrefix } from "../shared/model-key.js";

type ConfiguredProviderModelParams = {
  cfg?: OpenClawConfig;
  provider: string;
  model: string;
};

type ConfiguredModelIdLookup = ConfiguredProviderModelParams & {
  allowShortened?: boolean;
};

function findConfiguredModelProvider(
  cfg: OpenClawConfig | undefined,
  provider: string,
): ModelProviderConfig | undefined {
  return provider.trim()
    ? findNormalizedProviderValue(cfg?.models?.providers, provider)
    : undefined;
}

export function hasExactConfiguredProviderModel(params: ConfiguredProviderModelParams): boolean {
  const model = params.model.trim();
  return Boolean(
    model &&
    findConfiguredModelProvider(params.cfg, params.provider)?.models?.some(
      (entry) => entry.id.trim() === model,
    ),
  );
}

// Resolved IDs can start with their own provider. Only a declared literal
// owns the doubled key. Keep transport-added prefixes on the normal path.
export function configuredModelKey(
  cfg: OpenClawConfig | undefined,
  provider: string,
  model: string,
): string {
  const key = modelKey(provider, model);
  return key === model.trim() && hasExactConfiguredProviderModel({ cfg, provider, model })
    ? `${provider.trim()}/${key}`
    : key;
}

export function hasConfiguredProviderModelRef(
  cfg: OpenClawConfig | undefined,
  modelRef: string,
  allowShortened?: boolean,
): boolean {
  const slash = modelRef.indexOf("/");
  return (
    slash > 0 &&
    findConfiguredModelId({
      cfg,
      provider: normalizeProviderId(modelRef.slice(0, slash)),
      model: modelRef.slice(slash + 1).trim(),
      allowShortened,
    }) !== undefined
  );
}

function findConfiguredModelId({ cfg, provider, model, allowShortened }: ConfiguredModelIdLookup) {
  if (!model) {
    return undefined;
  }
  let shortenedMatch: string | undefined;
  for (const entry of findConfiguredModelProvider(cfg, provider)?.models ?? []) {
    const id = entry.id.trim();
    if (id === model) {
      return id;
    }
    if (
      allowShortened &&
      shortenedMatch === undefined &&
      stripRedundantProviderPrefix(provider, id) === model
    ) {
      shortenedMatch = id;
    }
  }
  return shortenedMatch;
}

export function resolveConfiguredSelfPrefixedModelId(params: ConfiguredModelIdLookup) {
  const id = findConfiguredModelId(params);
  return id?.toLowerCase().startsWith(params.provider + "/") ? id : undefined;
}

export function allowsPluginModelNormalization(params: ConfiguredProviderModelParams): boolean {
  const provider = findConfiguredModelProvider(params.cfg, params.provider);
  if (!provider) {
    return true;
  }
  if (
    params.cfg?.plugins?.enabled === false ||
    (provider.api && normalizeProviderId(provider.api) !== normalizeProviderId(params.provider))
  ) {
    return false;
  }
  const model = params.model.trim();
  return !model || !(provider.models ?? []).some((entry) => entry.id.trim() === model);
}
