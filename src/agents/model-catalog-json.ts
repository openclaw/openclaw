import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { copyModelOutputLimit } from "../config/model-provider-rows.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";

export type PlannedModelCatalogSources = {
  models: unknown;
  pluginCatalogs: readonly { pluginId: string; catalog: unknown }[];
};

export function cloneModelCatalogSource(source: unknown): unknown {
  const cloned = structuredClone(source);
  if (isRecord(source) && isRecord(cloned) && isRecord(source.providers)) {
    const copies = isRecord(cloned.providers) ? cloned.providers : {};
    for (const [id, provider] of Object.entries(source.providers)) {
      const target = copies[id];
      if (!isRecord(provider) || !isRecord(target) || !Array.isArray(provider.models)) {
        continue;
      }
      const models = Array.isArray(target.models) ? target.models : [];
      provider.models.forEach((model: unknown, index) => {
        const copy = models[index];
        if (isRecord(model) && isRecord(copy)) {
          copyModelOutputLimit(model, copy);
        }
      });
    }
  }
  if (isRecord(source) && isRecord(cloned) && isRecord(source.pluginModelDefaults)) {
    const copies = isRecord(cloned.pluginModelDefaults) ? cloned.pluginModelDefaults : {};
    for (const [provider, models] of Object.entries(source.pluginModelDefaults)) {
      const targets = copies[provider];
      if (!isRecord(models) || !isRecord(targets)) {
        continue;
      }
      for (const [id, model] of Object.entries(models)) {
        const target = targets[id];
        if (isRecord(model) && isRecord(target)) {
          copyModelOutputLimit(model, target);
        }
      }
    }
  }
  return cloned;
}

type InheritedRoute = { api: boolean; baseUrl: boolean };
type PluginModelSource = ModelDefinitionConfig & { inheritedRoute?: InheritedRoute };
export type InheritedRoutes = WeakMap<object, InheritedRoute>;
export type ConfiguredModelSources = Map<string, Map<string, PluginModelSource | null>>;

export function restorePluginModelSources(
  catalog: unknown,
  declarations: Readonly<Record<string, ModelProviderConfig>>,
  inheritedRoutes?: InheritedRoutes,
): void {
  if (!isRecord(catalog) || !isRecord(catalog.providers)) {
    return;
  }
  for (const [id, provider] of Object.entries(catalog.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) {
      continue;
    }
    const only = isRecord(catalog.configuredOnlyModelIds) && catalog.configuredOnlyModelIds[id];
    const originals = isRecord(catalog.pluginModelDefaults) && catalog.pluginModelDefaults[id];
    const current = declarations[normalizeProviderId(id)];
    const api = current?.api ?? provider.api;
    if (!Array.isArray(only) && !isRecord(originals) && api === provider.api) {
      continue;
    }
    const overrides = new Map(current?.models?.map((model) => [model.id, model]));
    const configuredOnly = new Set(Array.isArray(only) ? only : []);
    provider.models = provider.models.flatMap((row: unknown) => {
      if (!isRecord(row) || typeof row.id !== "string") {
        return [row];
      }
      if (configuredOnly.has(row.id)) {
        return [];
      }
      const original = isRecord(originals) && originals[row.id];
      const source = isRecord(original) && original.id === row.id ? original : row;
      const flags = isRecord(source.inheritedRoute) ? source.inheritedRoute : undefined;
      const override = overrides.get(row.id);
      const sourceApi = source.api ?? provider.api;
      if (
        (!source.api || flags?.api) &&
        sourceApi &&
        sourceApi !== api &&
        sourceApi !== override?.api
      ) {
        return [];
      }
      if (!flags) {
        return [source];
      }
      const { inheritedRoute: _flags, ...model } = source;
      copyModelOutputLimit(source, model);
      if (
        flags.baseUrl &&
        !modelTransportRoutesPhysicallyMatch(model, {
          baseUrl: api === provider.api ? provider.baseUrl : current?.baseUrl,
        }) &&
        (!override?.baseUrl || !modelTransportRoutesPhysicallyMatch(model, override))
      ) {
        return [];
      }
      inheritedRoutes?.set(model, { api: flags.api === true, baseUrl: flags.baseUrl === true });
      return [model];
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
