import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatConfigPatchPath, isMergePatchObjectKeyAllowed } from "./patch-replace-paths.js";
import type { ModelDefinitionConfig } from "./types.models.js";
import type { OpenClawConfig } from "./types.openclaw.js";

/** Projects runtime edits onto source values; only missing keys represent deletion. */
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
    // Explicit empty objects and authored scalars own their replacement shape.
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

/** Replay setup edits without turning inherited catalog fields into per-model overrides. */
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
    if (!saved || !before || !after || isDeepStrictEqual(before, after)) {
      continue;
    }
    const savedById = new Map(saved.map((row) => [row.id, row]));
    const baseById = new Map(before.map((row) => [row.id, row]));
    provider.models = provider.models.map((row) => {
      const source = savedById.get(row.id);
      const baseline = baseById.get(row.id);
      return source && baseline
        ? (projectRuntimeChangesOntoSource(source, baseline, row) as ModelDefinitionConfig) // SAFETY: Same model ID and field types in all three rows.
        : row;
    });
  }
  return next;
}
