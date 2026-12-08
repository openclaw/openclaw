/** Configured provider rows own exact model ids before plugin normalization. */
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { stripRedundantProviderPrefix } from "../shared/model-key.js";

type ConfiguredProviderModelParams = {
  cfg?: OpenClawConfig;
  provider: string;
  model: string;
};

type ConfiguredModelIdLookup = ConfiguredProviderModelParams & {
  allowShortened?: boolean;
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
    // models list may omit the outer provider when the literal ID starts with it.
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

/** A configured self-prefixed ID must survive both legacy prefix and provider alias normalization. */
export function resolveConfiguredSelfPrefixedModelId(params: ConfiguredModelIdLookup) {
  const id = findConfiguredModelId(params);
  return id?.toLowerCase().startsWith(params.provider + "/") ? id : undefined;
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
