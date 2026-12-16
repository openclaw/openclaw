import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { mergeModelCost } from "./model-cost.js";
import { copySelectedOmlxDefaults } from "./omlx-model-defaults.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./types.models.js";

type ModelThinking = Pick<ModelDefinitionConfig, "thinkingLevelMap" | "compat">;
const catalogSeeds = new WeakMap<object, ModelThinking>();

export function authoredModelThinking(row: ModelThinking): ModelThinking {
  const { thinkingLevelMap, compat } = row;
  const source = thinkingLevelMap && catalogSeeds.get(thinkingLevelMap);
  return {
    thinkingLevelMap: source ? source.thinkingLevelMap : thinkingLevelMap,
    compat: compat && catalogSeeds.has(compat) ? undefined : compat,
  };
}

export function recordModelThinkingDefaults(source: ModelThinking, row: ModelThinking): void {
  if (row.thinkingLevelMap && row.thinkingLevelMap !== source.thinkingLevelMap) {
    catalogSeeds.set(row.thinkingLevelMap, {
      thinkingLevelMap: structuredClone(source.thinkingLevelMap),
    });
  }
  if (row.compat && row.compat !== source.compat) {
    catalogSeeds.set(row.compat, {});
  }
}

function modelProviders(value: unknown) {
  return asOptionalRecord(asOptionalRecord(asOptionalRecord(value)?.models)?.providers);
}

export function copyConfiguredModelDefaults(source: unknown, clone: unknown) {
  const providers = modelProviders(source);
  const copies = modelProviders(clone);
  if (!providers || !copies) {
    return;
  }
  for (const [id, provider] of Object.entries(providers)) {
    const rows = asOptionalRecord(provider)?.models;
    const clonedRows = asOptionalRecord(copies[id])?.models;
    if (!Array.isArray(rows) || !Array.isArray(clonedRows)) {
      continue;
    }
    rows.forEach((row: unknown, i) => {
      const copy: unknown = clonedRows[i];
      if (!isRecord(row) || !isRecord(copy)) {
        return;
      }
      copySelectedOmlxDefaults(row, copy);
      for (const field of ["thinkingLevelMap", "compat"]) {
        const original = row[field];
        const target = copy[field];
        const seed = isRecord(original) ? catalogSeeds.get(original) : undefined;
        if (seed && isRecord(target)) {
          catalogSeeds.set(target, seed);
        }
      }
    });
  }
}

export function getProviderModelId(model: ModelDefinitionConfig): string | undefined {
  return typeof model.id === "string" && model.id.trim() ? model.id : undefined;
}

export function mergeNormalizedProviderModel(
  existing: ModelDefinitionConfig,
  incoming: ModelDefinitionConfig,
): ModelDefinitionConfig {
  const cost = mergeModelCost(incoming.cost, existing.cost);
  return { ...incoming, ...existing, ...(cost ? { cost } : {}) };
}

export function materializeConfiguredProviderModelRows<
  T extends Pick<ModelProviderConfig, "models">,
>(provider: T, normalizeModelId: (id: string) => string): T {
  if (!Array.isArray(provider.models) || provider.models.length === 0) {
    return provider;
  }
  const exactRows = new Map<string, ModelDefinitionConfig>();
  for (const model of provider.models) {
    const id = getProviderModelId(model)?.trim();
    if (id) {
      const existing = exactRows.get(id);
      exactRows.set(id, existing ? mergeNormalizedProviderModel(existing, model) : model);
    }
  }
  const normalizedIds = new Map<string, string>();
  const selectedRows = new Map<string, ModelDefinitionConfig>();
  for (const [id, model] of exactRows) {
    const normalized = normalizeModelId(id) || id;
    normalizedIds.set(id, normalized);
    if (!selectedRows.has(normalized)) {
      selectedRows.set(normalized, exactRows.get(normalized) ?? model);
    }
  }
  const seen = new Set<string>();
  const models = provider.models.flatMap((model) => {
    const rawId = getProviderModelId(model);
    if (!rawId) {
      return [model];
    }
    const id = normalizedIds.get(rawId.trim())!;
    if (seen.has(id)) {
      return [];
    }
    seen.add(id);
    const selected = selectedRows.get(id)!;
    return [selected.id === id ? selected : { ...selected, id }];
  });
  return models.length === provider.models.length &&
    models.every((model, index) => model === provider.models[index])
    ? provider
    : { ...provider, models };
}
