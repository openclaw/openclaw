import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  modelTransportRoutesMatch,
  type ModelTransportRoute,
} from "../agents/model-compat-catalog.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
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
type ModelOutputLimit = { maxTokens?: number };
type ModelOutputLimitSource = ModelOutputLimit & {
  source?: "configured" | "discovered";
  route?: { api?: string; baseUrl?: string };
};
const outputLimitSources = resolveGlobalSingleton(
  Symbol.for("openclaw.modelOutputLimitSources"),
  () =>
    new WeakMap<
      object,
      { source: Readonly<ModelOutputLimitSource>; materialized: ModelOutputLimit }
    >(),
);

function modelOutputLimit(row: object): ModelOutputLimit {
  const value = asOptionalRecord(row)?.maxTokens;
  return { maxTokens: typeof value === "number" ? value : undefined };
}

export function modelOutputLimitSource(
  row: object,
  route?: ModelTransportRoute,
  owners?: PluginMetadataSnapshotOwnerMaps,
): Readonly<ModelOutputLimitSource> {
  const current = modelOutputLimit(row);
  const seed = outputLimitSources.get(row);
  if (!seed) {
    return current;
  }
  if (current.maxTokens === seed.materialized.maxTokens) {
    return seed.source.route &&
      route &&
      !modelTransportRoutesMatch(seed.source.route, route, owners)
      ? {}
      : seed.source;
  }
  return current;
}

export function recordModelOutputLimit<T extends object>(
  row: T,
  source: ModelOutputLimitSource,
): T {
  outputLimitSources.set(row, {
    source: {
      maxTokens: source.maxTokens,
      source: source.source,
      ...(source.route ? { route: { ...source.route } } : {}),
    },
    materialized: modelOutputLimit(row),
  });
  return row;
}

export function copyModelOutputLimit(source: object, target: object): void {
  const seed = outputLimitSources.get(source);
  if (seed) {
    outputLimitSources.set(target, seed);
  }
}

const defaultedReasoningRows = new WeakSet<object>();
const defaultedInputValues = new WeakMap<object, readonly string[]>();

export function recordDefaultedReasoning(row: object): void {
  defaultedReasoningRows.add(row);
}

export function hasDefaultedReasoning(row: object | undefined): boolean {
  return row !== undefined && defaultedReasoningRows.has(row);
}

export function recordDefaultedInput(row: Pick<ModelDefinitionConfig, "input">): void {
  if (Array.isArray(row.input)) {
    defaultedInputValues.set(row, row.input.slice());
  }
}

function copyDefaultedInput(source: object, target: object): void {
  const defaulted = defaultedInputValues.get(source);
  if (defaulted) {
    defaultedInputValues.set(target, defaulted);
  }
}

export function hasDefaultedInput(row: object | undefined): boolean {
  const defaulted = row ? defaultedInputValues.get(row) : undefined;
  const input = isRecord(row) ? row.input : undefined;
  return (
    defaulted !== undefined &&
    Array.isArray(input) &&
    input.length === defaulted.length &&
    defaulted.every((value, index) => value === input[index])
  );
}

export function captureDefaultedModelInputs(
  providers: Record<string, ModelProviderConfig> | undefined,
) {
  return Object.entries(providers ?? {}).flatMap(([provider, config]) =>
    (config.models ?? []).flatMap((row, index) =>
      hasDefaultedInput(row) ? [{ provider, index }] : [],
    ),
  );
}

export function restoreDefaultedModelInputs(
  providers: Record<string, ModelProviderConfig> | undefined,
  defaults: ReturnType<typeof captureDefaultedModelInputs>,
) {
  for (const { provider, index } of defaults) {
    const row = providers?.[provider]?.models?.[index];
    if (row) {
      recordDefaultedInput(row);
    }
  }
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
      copyModelOutputLimit(row, result);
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

export function copyModelDefaults(source: unknown, target: unknown): void {
  if (!isRecord(source) || !isRecord(target)) {
    return;
  }
  copyModelOutputLimit(source, target);
  copySelectedOmlxDefaults(source, target);
  if (defaultedReasoningRows.has(source)) {
    defaultedReasoningRows.add(target);
  }
  copyDefaultedInput(source, target);
  for (const field of ["thinkingLevelMap", "compat"]) {
    const original = source[field];
    const copied = target[field];
    const seed = isRecord(original) ? catalogSeeds.get(original) : undefined;
    if (seed && isRecord(copied)) {
      catalogSeeds.set(copied, seed);
    }
  }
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
      copyModelDefaults(row, copy);
    });
  }
}

export function getProviderModelId(model: ModelDefinitionConfig): string | undefined {
  return typeof model.id === "string" && model.id.trim() ? model.id : undefined;
}

export function mergeProviderModelRows<T extends { id: string }>(existing: T, incoming: T): T {
  const defaulted = hasDefaultedInput(existing);
  const incomingInput = asOptionalRecord(incoming)?.input;
  const useIncoming =
    incomingInput !== undefined &&
    (asOptionalRecord(existing)?.input === undefined ||
      (defaulted && !hasDefaultedInput(incoming)));
  const merged = { ...incoming, ...existing, ...(useIncoming ? { input: incomingInput } : {}) };
  copyDefaultedInput(useIncoming ? incoming : existing, merged);
  return outputLimitSources.has(incoming) || outputLimitSources.has(existing)
    ? recordModelOutputLimit(
        merged,
        modelOutputLimitSource(Object.hasOwn(existing, "maxTokens") ? existing : incoming),
      )
    : merged;
}

export function mergeNormalizedProviderModel(
  existing: ModelDefinitionConfig,
  incoming: ModelDefinitionConfig,
): ModelDefinitionConfig {
  const merged = mergeProviderModelRows(existing, incoming);
  const cost = mergeModelCost(incoming.cost, existing.cost);
  if (cost) {
    merged.cost = cost;
  }
  return merged;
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
    if (row !== selected) {
      copyModelOutputLimit(selected, row);
      if (defaultedReasoningRows.has(selected)) {
        defaultedReasoningRows.add(row);
      }
      copyDefaultedInput(selected, row);
    }
    const projected = providerId ? projectModelThinkingDefaults(row, providerId, provider) : row;
    if (projected !== row) {
      if (defaultedReasoningRows.has(row)) {
        defaultedReasoningRows.add(projected);
      }
      copyDefaultedInput(row, projected);
    }
    return [projected];
  });
  return models.length === provider.models.length &&
    models.every((model, index) => model === provider.models[index])
    ? provider
    : { ...provider, models };
}
