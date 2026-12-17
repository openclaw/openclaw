import { createHash } from "node:crypto";
import path from "node:path";
import {
  normalizeModelCostConfig,
  normalizeResolvedPricing,
  type ModelCostConfig,
  type RawModelCostConfig,
} from "@openclaw/llm-core";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeBuiltInProviderModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  listAgentEntries,
  resolveAgentDir,
  tryResolveDefaultAgentId,
} from "../agents/agent-scope-config.js";
import {
  captureModelsJsonCostSource,
  type ModelKeyNormalizer,
} from "../agents/models-config-state.js";
import { normalizeProviderMapKeys } from "../agents/models-config.merge.js";
import { mergeModelCost } from "../config/model-cost.js";
import { resolveStateDir } from "../config/paths.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../config/runtime-source-projection.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  hasKnownPricing,
  modelCatalogPricingFingerprint,
  prepareModelPricingContext,
  resolveModelPricing,
  type PricingContext,
} from "./pricing.js";

const EMPTY_PROVIDER_COST_INDEX = new Map<string, RawModelCostConfig>();

const providerCostIndexByNormalizer = new WeakMap<
  ModelKeyNormalizer,
  WeakMap<Record<string, ModelProviderConfig>, Map<string, RawModelCostConfig>>
>();

function normalizeRawModelKey(provider: string, model: string): string {
  const providerId = normalizeProviderId(provider);
  return buildModelCatalogRef(
    providerId,
    normalizeBuiltInProviderModelId(providerId, model.trim()),
  );
}

function hasModelCostRates(
  cost: Partial<RawModelCostConfig> | undefined,
): cost is Partial<RawModelCostConfig> {
  return (
    cost !== undefined &&
    (cost.input !== undefined ||
      cost.output !== undefined ||
      cost.cacheRead !== undefined ||
      cost.cacheWrite !== undefined ||
      Boolean(cost.tieredPricing?.length))
  );
}

function hasCompleteModelCost(
  cost: Partial<RawModelCostConfig> | undefined,
): cost is RawModelCostConfig {
  return (
    cost?.input !== undefined &&
    cost.output !== undefined &&
    cost.cacheRead !== undefined &&
    cost.cacheWrite !== undefined
  );
}

function getProviderCostIndex(
  providers: Record<string, ModelProviderConfig> | undefined,
  normalizeKey: ModelKeyNormalizer = normalizeRawModelKey,
): Map<string, RawModelCostConfig> {
  if (!providers) {
    return EMPTY_PROVIDER_COST_INDEX;
  }
  let cache = providerCostIndexByNormalizer.get(normalizeKey);
  if (!cache) {
    cache = new WeakMap();
    providerCostIndexByNormalizer.set(normalizeKey, cache);
  }
  let index = cache.get(providers);
  if (!index) {
    index = new Map();
    for (const [providerKey, provider] of Object.entries(normalizeProviderMapKeys(providers))) {
      for (const model of provider?.models ?? []) {
        if (model.cost !== null && typeof model.cost === "object") {
          const key = normalizeKey(providerKey, model.id);
          const cost = mergeModelCost(model.cost, index.get(key));
          if (cost) {
            index.set(key, cost);
          }
        }
      }
    }
    cache.set(providers, index);
  }
  return index;
}

async function loadModelsJsonCostSource(agentDir: string | undefined) {
  if (!agentDir) {
    return undefined;
  }
  try {
    return (await captureModelsJsonCostSource(agentDir)).providers;
  } catch {
    return undefined;
  }
}

function getModelsJsonCostIndex(
  providers: Record<string, ModelProviderConfig> | undefined,
  normalizeKey?: ModelKeyNormalizer,
) {
  try {
    return getProviderCostIndex(providers, normalizeKey);
  } catch {
    return EMPTY_PROVIDER_COST_INDEX;
  }
}

function resolveCostAgentDir(config?: OpenClawConfig, agentDir?: string): string | undefined {
  if (agentDir) {
    return agentDir;
  }
  if (config && listAgentEntries(config).length > 0) {
    const defaultAgentId = tryResolveDefaultAgentId(config);
    return defaultAgentId ? resolveAgentDir(config, defaultAgentId) : undefined;
  }
  return path.join(resolveStateDir(), "agents", "main", "agent");
}

function stableCostFingerprintValue(value: unknown): string {
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableCostFingerprintValue(entry)).join(",")}]`;
  }
  // SAFETY: The guards leave a non-null object; keys come from Object.keys and values stay unknown.
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .toSorted()
    .map((key) => `${JSON.stringify(key)}:${stableCostFingerprintValue(record[key])}`)
    .join(",")}}`;
}

function serializeCostIndex(
  entries: Map<string, RawModelCostConfig>,
): Array<[string, RawModelCostConfig]> {
  return Array.from(entries.entries()).toSorted(([a], [b]) => a.localeCompare(b));
}

export async function resolveModelCostConfigFingerprint(
  config?: OpenClawConfig,
  agentDir?: string,
): Promise<string> {
  return (await captureModelCostPricing(config, agentDir)).fingerprint();
}

function fingerprintModelCostPricing(
  config: OpenClawConfig | undefined,
  modelsProviders: Record<string, ModelProviderConfig> | undefined,
  pricingContext: PricingContext | undefined,
): string {
  const sourceConfig = config ? projectConfigOntoRuntimeSourceSnapshot(config) : undefined;
  const serialized = stableCostFingerprintValue({
    configuredRaw: serializeCostIndex(getProviderCostIndex(sourceConfig?.models?.providers)),
    configuredNormalized: serializeCostIndex(
      getProviderCostIndex(sourceConfig?.models?.providers, pricingContext?.normalizeKey),
    ),
    modelsJsonRaw: serializeCostIndex(getModelsJsonCostIndex(modelsProviders)),
    modelsJsonNormalized: serializeCostIndex(
      getModelsJsonCostIndex(modelsProviders, pricingContext?.normalizeKey),
    ),
    catalogPricing: pricingContext && modelCatalogPricingFingerprint(pricingContext),
  });
  return createHash("sha256").update(serialized).digest("hex");
}

export type CapturedModelCostPricing = Awaited<ReturnType<typeof captureModelCostPricing>>;

export async function captureModelCostPricing(
  config?: OpenClawConfig,
  agentDir?: string,
  allowPluginNormalization = true,
) {
  const modelsProviders = await loadModelsJsonCostSource(resolveCostAgentDir(config, agentDir));
  const pricingContext = allowPluginNormalization
    ? await prepareModelPricingContext(config)
    : undefined;
  return {
    fingerprint: () => fingerprintModelCostPricing(config, modelsProviders, pricingContext),
    resolve: (provider?: string, model?: string, normalize = allowPluginNormalization) => {
      const lookupParams = {
        provider,
        model,
        config,
        agentDir,
        allowPluginNormalization: normalize,
      };
      const lookup = lookupDirectModelCost(lookupParams, modelsProviders);
      return lookup
        ? (lookup.direct ??
            finishModelCostWithPricing(lookupParams, modelsProviders, lookup, pricingContext))
        : undefined;
    },
  };
}

type ModelCostLookup = {
  provider?: string;
  model?: string;
  config?: OpenClawConfig;
  agentDir?: string;
  allowPluginNormalization?: boolean;
};

function lookupDirectModelCost(
  params: ModelCostLookup,
  modelsProviders: Record<string, ModelProviderConfig> | undefined,
) {
  const provider = normalizeProviderId(normalizeOptionalString(params.provider) ?? "");
  const model = normalizeOptionalString(params.model);
  if (!provider || !model) {
    return undefined;
  }
  const rawKey = normalizeRawModelKey(provider, model);
  const localIndex = getModelsJsonCostIndex(modelsProviders);
  // Materialized catalog defaults are not authored overrides. Preserve raw
  // partial fields and empty tiers until merging with the inherited schedule.
  const sourceProviders = params.config
    ? projectConfigOntoRuntimeSourceSnapshot(params.config).models?.providers
    : undefined;
  const authoredIndex = getProviderCostIndex(sourceProviders);
  const local = localIndex.get(rawKey);
  const configuredCost = authoredIndex.get(rawKey);
  const direct = hasModelCostRates(local)
    ? normalizeModelCostConfig(local)
    : hasCompleteModelCost(configuredCost)
      ? normalizeModelCostConfig(configuredCost)
      : undefined;
  return {
    provider,
    model,
    rawKey,
    localIndex,
    sourceProviders,
    authoredIndex,
    configuredCost,
    direct,
  };
}

function finishModelCostWithPricing(
  params: ModelCostLookup,
  modelsProviders: Record<string, ModelProviderConfig> | undefined,
  lookup: NonNullable<ReturnType<typeof lookupDirectModelCost>>,
  pricingContext?: PricingContext,
): ModelCostConfig | undefined {
  const { provider, model, rawKey, sourceProviders } = lookup;
  let { configuredCost } = lookup;
  if (params.allowPluginNormalization !== false && !configuredCost && pricingContext) {
    const key = pricingContext.normalizeKey(provider, model);
    const modelsJsonCost = getModelsJsonCostIndex(modelsProviders, pricingContext.normalizeKey).get(
      key,
    );
    if (hasModelCostRates(modelsJsonCost)) {
      return normalizeModelCostConfig(modelsJsonCost);
    }
    configuredCost = getProviderCostIndex(sourceProviders, pricingContext.normalizeKey).get(key);
    if (hasCompleteModelCost(configuredCost)) {
      return normalizeModelCostConfig(configuredCost);
    }
  }
  // Display-only lookups reuse prepared prices without discovering plugins;
  // ordinary lookups inherit current catalog rates, never materialized defaults.
  const inheritedCost = pricingContext
    ? resolveModelPricing(pricingContext, pricingContext.normalizeKey(provider, model))
    : getProviderCostIndex(params.config?.models?.providers).get(rawKey);
  const merged = mergeModelCost(
    hasModelCostRates(inheritedCost) ? normalizeResolvedPricing(inheritedCost) : undefined,
    configuredCost,
  );
  return hasModelCostRates(merged) ? normalizeResolvedPricing(merged) : undefined;
}

/**
 * Resolves local models.json first, then authored overrides over effective catalog prices.
 * Complete direct prices need no plugin normalization or provider discovery.
 */
export function resolveModelCostConfig(
  params: ModelCostLookup & { runtimeCost: RawModelCostConfig },
): Promise<RawModelCostConfig | undefined>;
export function resolveModelCostConfig(
  params: ModelCostLookup,
): Promise<ModelCostConfig | undefined>;
export async function resolveModelCostConfig(
  params: ModelCostLookup & {
    runtimeCost?: RawModelCostConfig;
  },
): Promise<RawModelCostConfig | undefined> {
  if (!normalizeOptionalString(params.provider) || !normalizeOptionalString(params.model)) {
    return undefined;
  }
  const modelsProviders = await loadModelsJsonCostSource(
    resolveCostAgentDir(params.config, params.agentDir),
  );
  const lookup = lookupDirectModelCost(params, modelsProviders);
  if (!lookup) {
    return undefined;
  }
  if (
    params.runtimeCost &&
    hasKnownPricing(params.runtimeCost) &&
    [lookup.authoredIndex, lookup.localIndex].some((index) =>
      [...index].some(
        ([modelKey, cost]) => modelKey.startsWith(`${lookup.provider}/`) && hasModelCostRates(cost),
      ),
    )
  ) {
    return params.runtimeCost;
  }
  return (
    lookup.direct ??
    finishModelCostWithPricing(
      params,
      modelsProviders,
      lookup,
      params.allowPluginNormalization === false
        ? undefined
        : await prepareModelPricingContext(params.config),
    )
  );
}
