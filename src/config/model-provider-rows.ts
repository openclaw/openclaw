import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  modelTransportRoutesMatch,
  type ModelTransportRoute,
} from "../agents/model-compat-catalog.js";
import { mergeModelCost } from "./model-cost.js";
import { copySelectedOmlxDefaults } from "./omlx-model-defaults.js";
import { projectRuntimeChangesOntoSource } from "./source-value-projection.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./types.models.js";

type ModelThinking = Pick<ModelDefinitionConfig, "thinkingLevelMap" | "compat">;
type ThinkingRow = ModelThinking & ModelTransportRoute & { id: string };
type ThinkingSeed = {
  authored?: object;
  materialized: object;
  providerId: string;
  modelId: string;
  route: ModelTransportRoute;
};
const catalogSeeds = new WeakMap<object, ThinkingSeed>();
const defaultedReasoningRows = new WeakSet<object>();

export function recordDefaultedReasoning(row: object): void {
  defaultedReasoningRows.add(row);
}

export function hasDefaultedReasoning(row: object | undefined): boolean {
  return row !== undefined && defaultedReasoningRows.has(row);
}

function modelRoute(row: ThinkingRow, provider: ModelTransportRoute): ModelTransportRoute {
  return { api: row.api ?? provider.api, baseUrl: row.baseUrl ?? provider.baseUrl };
}

function authoredField<T extends object>(value: T | undefined): T | undefined {
  const seed = value && catalogSeeds.get(value);
  if (!seed || !value) {
    return value;
  }
  return projectRuntimeChangesOntoSource(seed.authored, seed.materialized, value, {
    pruneUnauthoredDeletions: true,
  }) as T | undefined; // SAFETY: The seed and edits come from the same typed field, including across clones.
}

export function authoredModelThinking(row: ModelThinking): ModelThinking {
  return {
    thinkingLevelMap: authoredField(row.thinkingLevelMap),
    compat: authoredField(row.compat),
  };
}

export function projectModelThinkingDefaults<T extends ThinkingRow>(
  row: T,
  providerId: string | undefined,
  provider: ModelTransportRoute,
): T {
  let result = row;
  for (const key of ["thinkingLevelMap", "compat"] as const) {
    const field = row[key];
    const seed = field && catalogSeeds.get(field);
    if (
      !seed ||
      ((!providerId || seed.providerId === normalizeProviderId(providerId)) &&
        seed.modelId === row.id.trim() &&
        modelTransportRoutesMatch(seed.route, modelRoute(row, provider)))
    ) {
      continue;
    }
    if (result === row) {
      result = { ...row };
    }
    const authored = authoredField(field);
    if (authored === undefined) {
      delete result[key];
    } else {
      Object.assign(result, { [key]: authored });
    }
  }
  return result;
}

export function recordModelThinkingDefaults(
  source: ModelThinking,
  row: ThinkingRow,
  providerId: string,
  provider: ModelTransportRoute,
): void {
  for (const key of ["thinkingLevelMap", "compat"] as const) {
    const materialized = row[key];
    if (materialized && materialized !== source[key]) {
      catalogSeeds.set(materialized, {
        ...structuredClone({ authored: authoredField(source[key]), materialized }),
        providerId: normalizeProviderId(providerId),
        modelId: row.id.trim(),
        route: modelRoute(row, provider),
      });
    }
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
      if (defaultedReasoningRows.has(row)) {
        defaultedReasoningRows.add(copy);
      }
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
  T extends Pick<ModelProviderConfig, "models"> & ModelTransportRoute,
>(provider: T, normalizeModelId: (id: string) => string, providerId?: string): T {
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
    const row = selected.id === id ? selected : { ...selected, id };
    return [providerId ? projectModelThinkingDefaults(row, providerId, provider) : row];
  });
  return models.length === provider.models.length &&
    models.every((model, index) => model === provider.models[index])
    ? provider
    : { ...provider, models };
}
