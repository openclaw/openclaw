import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getRemoteModelCatalogProviderRecommendations } from "../model-catalog/remote-overlay.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { createModelCatalogIdentityKeyResolver } from "./openai-model-routes.js";

export function assignProviderModelOrder(
  entries: readonly ModelCatalogEntry[],
  existingEntries: readonly ModelCatalogEntry[] = [],
  options: {
    appendUnknown?: boolean;
    identityKeyOf?: ReturnType<typeof createModelCatalogIdentityKeyResolver>;
  } = {},
): ModelCatalogEntry[] {
  const keyOf = options.identityKeyOf ?? createModelCatalogIdentityKeyResolver();
  const orderByModel = new Map<string, number>();
  const nextOrderByProvider = new Map<string, number>();
  for (const entry of existingEntries) {
    if (entry.providerOrder === undefined) {
      continue;
    }
    const provider = normalizeProviderId(entry.provider);
    const key = keyOf(entry);
    orderByModel.set(key, entry.providerOrder);
    nextOrderByProvider.set(
      provider,
      Math.max(nextOrderByProvider.get(provider) ?? 0, entry.providerOrder + 1),
    );
  }
  return entries.map((entry) => {
    const provider = normalizeProviderId(entry.provider);
    const key = keyOf(entry);
    const existingOrder = orderByModel.get(key);
    if (existingOrder !== undefined) {
      return { ...entry, providerOrder: existingOrder };
    }
    if (options.appendUnknown === false) {
      return entry;
    }
    const providerOrder = nextOrderByProvider.get(provider) ?? 0;
    nextOrderByProvider.set(provider, providerOrder + 1);
    orderByModel.set(key, providerOrder);
    return { ...entry, providerOrder };
  });
}

export function compareModelCatalogEntries(a: ModelCatalogEntry, b: ModelCatalogEntry): number {
  return (
    normalizeProviderId(a.provider).localeCompare(normalizeProviderId(b.provider)) ||
    (a.providerOrder ?? Number.MAX_SAFE_INTEGER) - (b.providerOrder ?? Number.MAX_SAFE_INTEGER) ||
    a.id.localeCompare(b.id) ||
    a.name.localeCompare(b.name)
  );
}

export type ModelPickerRecommendationRank = (
  entry: Pick<ModelCatalogEntry, "provider" | "id">,
) => number | undefined;

export function createModelPickerRecommendationRank(
  config: OpenClawConfig,
): ModelPickerRecommendationRank {
  const keyOf = createModelCatalogIdentityKeyResolver();
  const ranksByProvider = new Map<string, Map<string, number>>();
  const providerRanks = (provider: string) => {
    let ranks = ranksByProvider.get(provider);
    if (!ranks) {
      ranks = new Map();
      const recommended = getRemoteModelCatalogProviderRecommendations(config, provider);
      for (const [rank, id] of (recommended ?? []).entries()) {
        const key = keyOf({ provider, id });
        if (!ranks.has(key)) {
          ranks.set(key, rank);
        }
      }
      ranksByProvider.set(provider, ranks);
    }
    return ranks;
  };
  return (entry) => {
    const provider = normalizeProviderId(entry.provider);
    const ranks = providerRanks(provider);
    if (ranks.size > 0) {
      return ranks.get(keyOf(entry));
    }
    const upstreamRef = provider === "clawrouter" ? parseModelCatalogRef(entry.id) : null;
    if (upstreamRef) {
      const upstreamRanks = providerRanks(upstreamRef.provider);
      return upstreamRanks.size > 0
        ? upstreamRanks.get(keyOf({ provider: upstreamRef.provider, id: upstreamRef.modelId }))
        : undefined;
    }
    return undefined;
  };
}

export function orderModelCatalogForPicker(
  entries: readonly ModelCatalogEntry[],
  selected?: { provider: string; model: string },
  recommendationRank?: ModelPickerRecommendationRank,
): ModelCatalogEntry[] {
  const ordered = entries
    .map((entry) => ({ entry, rank: recommendationRank?.(entry) ?? Number.MAX_SAFE_INTEGER }))
    .toSorted(
      (a, b) =>
        normalizeProviderId(a.entry.provider).localeCompare(
          normalizeProviderId(b.entry.provider),
        ) ||
        a.rank - b.rank ||
        compareModelCatalogEntries(a.entry, b.entry),
    )
    .map(({ entry }) => entry);
  if (selected) {
    const keyOf = createModelCatalogIdentityKeyResolver();
    const selectedKey = keyOf({ provider: selected.provider, id: selected.model });
    const index = ordered.findIndex((entry) => keyOf(entry) === selectedKey);
    if (index > 0) {
      ordered.unshift(...ordered.splice(index, 1));
    }
  }
  return ordered;
}
