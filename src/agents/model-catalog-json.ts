import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ModelDefinitionConfig } from "../config/types.models.js";

export type ConfiguredModelSources = Map<string, Map<string, ModelDefinitionConfig | null>>;

export function restorePluginModelSources(catalog: unknown): void {
  if (!isRecord(catalog) || !isRecord(catalog.providers)) {
    return;
  }
  for (const [id, provider] of Object.entries(catalog.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) {
      continue;
    }
    const only = isRecord(catalog.configuredOnlyModelIds) && catalog.configuredOnlyModelIds[id];
    const originals = isRecord(catalog.pluginModelDefaults) && catalog.pluginModelDefaults[id];
    if (!Array.isArray(only) && !isRecord(originals)) {
      continue;
    }
    const configuredOnly = new Set(Array.isArray(only) ? only : []);
    provider.models = provider.models.flatMap((row: unknown) => {
      if (!isRecord(row) || typeof row.id !== "string") {
        return [row];
      }
      if (configuredOnly.has(row.id)) {
        return [];
      }
      const original = isRecord(originals) && originals[row.id];
      return [isRecord(original) && original.id === row.id ? original : row];
    });
  }
}

export function parseModelCatalogJson(input: string, generated = false): unknown {
  if (generated) {
    try {
      return JSON.parse(input) as unknown;
    } catch {}
  }
  const json = input
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) => (match[0] === '"' ? match : ""))
    .replace(
      /"(?:\\.|[^"\\])*"|,(\s*[}\]])/g,
      (match, tail) => tail ?? (match[0] === '"' ? match : ""),
    );
  return JSON.parse(json) as unknown;
}
