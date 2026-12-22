/** Configured provider rows own exact model ids before plugin normalization. */
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { stripSelfProviderModelPrefix } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { modelKey } from "../shared/model-key.js";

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
    // models list may omit the outer provider when the literal ID starts with it.
    if (
      allowShortened &&
      shortenedMatch === undefined &&
      stripSelfProviderModelPrefix(provider, id) === model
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

export type ExactConfiguredProviderRefParts = {
  configuredProvider: string;
  modelRaw: string;
};

export function findExactConfiguredProviderRefParts(params: {
  cfg?: OpenClawConfig;
  raw: string;
}): ExactConfiguredProviderRefParts | null {
  const slash = params.raw.indexOf("/");
  if (slash <= 0 || !params.cfg?.models?.providers) {
    return null;
  }
  const providerRaw = params.raw.slice(0, slash).trim();
  const modelRaw = params.raw.slice(slash + 1).trim();
  if (!providerRaw || !modelRaw) {
    return null;
  }
  const providerKey = normalizeLowercaseStringOrEmpty(providerRaw);
  const exactConfigured = Object.entries(params.cfg.models.providers).find(
    ([key]) => normalizeLowercaseStringOrEmpty(key) === providerKey,
  );
  if (!exactConfigured) {
    return null;
  }
  const [configuredProvider, providerConfig] = exactConfigured;
  const normalizedConfiguredProvider = normalizeProviderId(configuredProvider);
  const apiOwner =
    typeof providerConfig?.api === "string" ? normalizeProviderId(providerConfig.api) : "";
  if (!apiOwner || apiOwner === normalizedConfiguredProvider) {
    return null;
  }
  return { configuredProvider, modelRaw };
}
