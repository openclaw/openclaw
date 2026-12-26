import { isDeepStrictEqual } from "node:util";
import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatConfigPatchPath, isMergePatchObjectKeyAllowed } from "./patch-replace-paths.js";
import type { ModelDefinitionConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

function modelRowKey(providerId: string, row: ModelDefinitionConfig): string {
  const trimmed = typeof row?.id === "string" ? row.id.trim() : "";
  if (!trimmed) {
    return row?.id;
  }
  return normalizeConfiguredProviderCatalogModelId(providerId, trimmed) || trimmed;
}

function indexModelRows(
  providerId: string,
  rows: readonly ModelDefinitionConfig[],
): Map<string, ModelDefinitionConfig> {
  const byId = new Map<string, ModelDefinitionConfig>();
  for (const row of rows) {
    const key = modelRowKey(providerId, row);
    if (!byId.has(key) || row.id === key) {
      byId.set(key, row);
    }
  }
  return byId;
}

export function projectRuntimeChangesOntoSource(
  sourceConfig: unknown,
  runtimeConfig: unknown,
  nextConfig: unknown,
  options: { pruneUnauthoredDeletions?: boolean } = {},
): unknown {
  const absent = Symbol("absent config value");
  const unchanged = Symbol("unchanged config value");
  const project = (
    source: unknown,
    runtime: unknown,
    candidate: unknown,
    path: string,
    prune: boolean,
  ): unknown => {
    if (isDeepStrictEqual(runtime, candidate)) {
      return unchanged;
    }
    if (!isRecord(candidate)) {
      return candidate;
    }
    const sourceRecord = isRecord(source) ? source : {};
    const runtimeRecord = isRecord(runtime) ? runtime : {};
    const projected = { ...sourceRecord };
    const pruneChildren =
      prune && (source === undefined || isRecord(source)) && Object.keys(candidate).length > 0;
    let changed = !isRecord(runtime);
    for (const key of new Set([...Object.keys(runtimeRecord), ...Object.keys(candidate)])) {
      const sourceValue = Object.hasOwn(sourceRecord, key) ? sourceRecord[key] : undefined;
      const value = Object.hasOwn(candidate, key)
        ? project(
            sourceValue,
            Object.hasOwn(runtimeRecord, key) ? runtimeRecord[key] : absent,
            candidate[key],
            formatConfigPatchPath(path, key),
            pruneChildren,
          )
        : absent;
      if (value === unchanged || (value === absent && pruneChildren && sourceValue === undefined)) {
        continue;
      }
      changed = true;
      if (!isMergePatchObjectKeyAllowed(key, path)) {
        continue;
      }
      if (value === absent) {
        delete projected[key];
      } else {
        projected[key] = value;
      }
    }
    return changed ? projected : unchanged;
  };
  const projected = project(
    sourceConfig,
    runtimeConfig,
    nextConfig,
    "",
    options.pruneUnauthoredDeletions === true,
  );
  return structuredClone(projected === unchanged ? sourceConfig : projected);
}

export function projectSetupConfigChanges(
  current: OpenClawConfig,
  base: OpenClawConfig,
  candidate: OpenClawConfig,
): OpenClawConfig {
  // SAFETY: All three inputs are typed configs; projection only copies their values at the same paths.
  const next = projectRuntimeChangesOntoSource(current, base, candidate) as OpenClawConfig;
  for (const [id, provider] of Object.entries(next.models?.providers ?? {})) {
    const saved = current.models?.providers?.[id]?.models;
    const before = base.models?.providers?.[id]?.models;
    const after = candidate.models?.providers?.[id]?.models;
    if (
      !Array.isArray(saved) ||
      !Array.isArray(after) ||
      !Array.isArray(provider.models) ||
      isDeepStrictEqual(before, after)
    ) {
      continue;
    }
    const savedById = indexModelRows(id, saved);
    const baseById = indexModelRows(id, Array.isArray(before) ? before : []);
    const activeIds = new Set<string>();
    provider.models = provider.models.map((row) => {
      const key = modelRowKey(id, row);
      activeIds.add(key);
      const source = savedById.get(key);
      const baseline = baseById.get(key);
      return source && baseline
        ? (projectRuntimeChangesOntoSource(source, baseline, row) as ModelDefinitionConfig) // SAFETY: Same model ID and field types in all three rows.
        : row;
    });
    for (const model of saved) {
      const key = modelRowKey(id, model);
      if (!baseById.has(key) && !activeIds.has(key)) {
        provider.models.push(structuredClone(model));
        activeIds.add(key);
      }
    }
  }
  return next;
}
