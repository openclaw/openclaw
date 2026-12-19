/** Configured provider rows own exact model ids before plugin normalization. */
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { modelKey } from "../shared/model-key.js";

type ConfiguredProviderModelParams = {
  cfg?: OpenClawConfig;
  provider: string;
  model: string;
};

/** Find the first configured provider without rediscovering its normalized key. */
function findConfiguredModelProvider(
  cfg: OpenClawConfig | undefined,
  provider: string,
): ModelProviderConfig | undefined {
  return provider.trim()
    ? findNormalizedProviderValue(cfg?.models?.providers, provider)
    : undefined;
}

/** Exact configured model rows must survive provider-owned alias rewriting. */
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

export function hasExactConfiguredProviderModelRef(
  cfg: OpenClawConfig | undefined,
  modelRef: string,
): boolean {
  const slash = modelRef.indexOf("/");
  return (
    slash > 0 &&
    hasExactConfiguredProviderModel({
      cfg,
      provider: modelRef.slice(0, slash),
      model: modelRef.slice(slash + 1),
    })
  );
}

/** Authored API routes and exact model rows own their IDs before runtime aliases. */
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
