import { isDeepStrictEqual } from "node:util";
import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { normalizeCatalogRouteBaseUrl } from "../agents/model-compat-catalog.js";
import {
  getConfigModelIdNormalizationPolicies,
  getProviderModelId,
  recordConfigModelIdNormalizationPolicies,
  selectConfiguredProviderModelRows,
} from "./model-provider-rows.js";
import { projectRuntimeChangesOntoSource } from "./runtime-value-projection.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export { projectRuntimeChangesOntoSource } from "./runtime-value-projection.js";

function providerKeepsSavedSettings(
  savedProvider: ModelProviderConfig,
  writtenProvider: ModelProviderConfig,
): boolean {
  const settings = (provider: ModelProviderConfig) => ({
    ...provider,
    baseUrl: normalizeCatalogRouteBaseUrl(provider.baseUrl),
    models: undefined,
  });
  return isDeepStrictEqual(settings(savedProvider), settings(writtenProvider));
}

export function projectSetupConfigChanges(
  current: OpenClawConfig,
  base: OpenClawConfig,
  candidate: OpenClawConfig,
): OpenClawConfig {
  const normalizationPolicies =
    getConfigModelIdNormalizationPolicies(base) ??
    getConfigModelIdNormalizationPolicies(current) ??
    getConfigModelIdNormalizationPolicies(candidate);
  // SAFETY: All three inputs are typed configs; projection only copies their values at the same paths.
  const next = projectRuntimeChangesOntoSource(current, base, candidate) as OpenClawConfig;
  recordConfigModelIdNormalizationPolicies(next, normalizationPolicies);
  for (const [id, provider] of Object.entries(next.models?.providers ?? {})) {
    const savedProvider = current.models?.providers?.[id];
    const saved = savedProvider?.models;
    const before = base.models?.providers?.[id]?.models;
    const after = candidate.models?.providers?.[id]?.models;
    if (
      !savedProvider ||
      !Array.isArray(saved) ||
      !Array.isArray(after) ||
      !Array.isArray(provider.models) ||
      isDeepStrictEqual(before, after)
    ) {
      continue;
    }
    const normalizeModelId = (rawId: string) =>
      normalizeConfiguredProviderCatalogModelId(id, rawId, normalizationPolicies) || rawId;
    const { normalizedIds, selectedRows: savedById } = selectConfiguredProviderModelRows(
      saved,
      normalizeModelId,
    );
    const resolveSavedModelKey = (rawId: string) =>
      savedById.has(rawId) ? rawId : (normalizedIds.get(rawId) ?? normalizeModelId(rawId));
    const { selectedRows: baseById } = selectConfiguredProviderModelRows(
      Array.isArray(before) ? before : [],
      resolveSavedModelKey,
    );
    const activeIds = new Set<string>();
    provider.models = provider.models.map((row) => {
      const rawId = getProviderModelId(row)?.trim();
      const key = rawId ? resolveSavedModelKey(rawId) : row?.id;
      if (key) {
        activeIds.add(key);
      }
      const source = rawId ? savedById.get(key) : undefined;
      const baseline = rawId ? baseById.get(key) : undefined;
      return source && baseline
        ? (projectRuntimeChangesOntoSource(source, baseline, row) as ModelDefinitionConfig) // SAFETY: Same model ID and field types in all three rows.
        : row;
    });
    if (!providerKeepsSavedSettings(savedProvider, provider)) {
      continue;
    }
    for (const [key, model] of savedById) {
      if (!baseById.has(key) && !activeIds.has(key)) {
        provider.models.push(structuredClone(model));
        activeIds.add(key);
      }
    }
  }
  return next;
}
