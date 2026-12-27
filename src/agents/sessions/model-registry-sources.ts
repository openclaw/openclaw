import { readFile } from "node:fs/promises";
import { dirname, join, normalize } from "node:path";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  copyModelOutputLimit,
  modelOutputLimitSource,
  recordModelOutputLimit,
} from "../../config/model-provider-rows.js";
import type { ModelCompatConfig, ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isMissingPathError } from "../../infra/errno.js";
import type { Model, ModelRequestHeaders } from "../../llm/types.js";
import { planEffectiveModelCatalogRows } from "../../model-catalog/index.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import { buildEffectiveManifestProviderConfig } from "../../plugins/provider-catalog.js";
import { mergeProfileDefaultOrigin } from "../../plugins/provider-manifest-defaults.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { parseModelCatalogJson, type PlannedModelCatalogSources } from "../model-catalog-json.js";
import {
  modelTransportRoutesMatch,
  modelTransportRoutesPhysicallyMatch,
} from "../model-compat-catalog.js";
import { MODELS_JSON_STATE } from "../models-config-state.js";
import {
  mergeProviderModels,
  type ProviderModelCatalog,
  withoutRouteAudio,
} from "../models-config.merge.js";
import { loadPersistedPluginModelCatalogs } from "../plugin-model-catalog-execution.js";
import { readLegacyPluginModelCatalogWarning } from "../plugin-model-catalog-read.js";
import type { PersistedPluginModelCatalog } from "../plugin-model-catalog-read.types.js";
import { filterGeneratedPluginModelCatalogProviders } from "../plugin-model-catalog.js";
import type { ModelsConfig, ProviderAuthMode } from "./model-registry-schema.js";

export type RegistryProviderSources = Record<
  string,
  ProviderModelCatalog &
    Pick<ModelsConfig["providers"][string], "apiKey" | "auth" | "authHeader"> & {
      headers?: Record<string, string>;
    }
>;

export function captureProviderSource(
  ...[provider, source, owners]:
    | [
        provider: RegistryProviderSources[string],
        source: "authored",
        owners?: PluginMetadataSnapshotOwnerMaps,
      ]
    | [
        provider: ProviderModelCatalog,
        source: "static" | "composed",
        owners?: PluginMetadataSnapshotOwnerMaps,
      ]
): RegistryProviderSources[string] {
  return {
    ...(source === "authored"
      ? provider
      : { api: provider.api, baseUrl: provider.baseUrl, compat: provider.compat }),
    models: provider.models?.map((model) => {
      const { headers: _headers, ...inventory } = model;
      const route = { api: model.api ?? provider.api, baseUrl: model.baseUrl ?? provider.baseUrl };
      const outputLimit = modelOutputLimitSource(model, route, owners);
      const maxTokensSource: typeof model.maxTokensSource =
        source === "composed"
          ? model.maxTokensSource
          : outputLimit.maxTokens === undefined
            ? undefined
            : source === "static"
              ? "discovered"
              : (outputLimit.source ?? "configured");
      const captured = Object.assign(source === "authored" ? model : inventory, {
        ...route,
        maxTokensSource,
        compat: source === "composed" ? model.compat : mergeCompat(provider.compat, model.compat),
      });
      copyModelOutputLimit(model, captured);
      return captured;
    }),
  };
}

export function cloneMapValues<T extends object>(source: ReadonlyMap<string, T>): Map<string, T> {
  return new Map(
    [...source].map(([key, value]) => {
      const clone = { ...value };
      copyModelOutputLimit(value, clone);
      return [key, clone];
    }),
  );
}

export function storeModelHeaders(
  target: Map<string, Record<string, string>>,
  providerName: string,
  modelId: string,
  headers?: Record<string, string>,
): void {
  const key = JSON.stringify([providerName, modelId]);
  if (!headers || Object.keys(headers).length === 0) {
    target.delete(key);
    return;
  }
  target.set(key, headers);
}

function mergeCompat(
  baseCompat: ProviderModelCatalog["compat"],
  overrideCompat: ProviderModelCatalog["compat"],
): ProviderModelCatalog["compat"] {
  if (!overrideCompat) {
    return baseCompat;
  }

  const merged = { ...baseCompat, ...overrideCompat };
  for (const routing of ["openRouterRouting", "vercelGatewayRouting"] as const) {
    if (baseCompat?.[routing] || overrideCompat[routing]) {
      merged[routing] = { ...baseCompat?.[routing], ...overrideCompat[routing] };
    }
  }
  return merged;
}

export type PreparedModelRegistrySources = {
  plannedCatalogs?: PlannedModelCatalogSources;
  contents: string | null;
  catalogs?: readonly PersistedPluginModelCatalog[];
  rootError?: string;
  catalogError?: string;
  legacyWarning?: string;
};

export async function readModelRegistrySources(
  modelsJsonPath: string,
  options: {
    config?: OpenClawConfig;
    modelsJsonContents?: string | null;
    includePluginCatalogs?: boolean;
    pluginCatalogs?: readonly PersistedPluginModelCatalog[];
    staticProviderConfigs?: Readonly<Record<string, ModelProviderConfig>>;
  },
): Promise<PreparedModelRegistrySources> {
  const prepared: PreparedModelRegistrySources = { contents: options.modelsJsonContents ?? null };
  if (options.config?.models?.mode === "replace") {
    return prepared;
  }
  if (options.modelsJsonContents === undefined) {
    try {
      prepared.contents = await MODELS_JSON_STATE.writeQueue.enqueue(
        normalize(modelsJsonPath),
        () => readFile(modelsJsonPath, "utf8"),
      );
    } catch (error) {
      if (!isMissingPathError(error)) {
        prepared.rootError = `Failed to load models.json: ${error instanceof Error ? error.message : String(error)}\n\nFile: ${modelsJsonPath}`;
      }
    }
  }
  if (options.includePluginCatalogs === false || options.pluginCatalogs !== undefined) {
    return prepared;
  }
  const agentDir = dirname(modelsJsonPath);
  prepared.catalogs = [];
  if (prepared.contents !== null || prepared.rootError) {
    try {
      prepared.catalogs = await loadPersistedPluginModelCatalogs(agentDir);
    } catch (error) {
      prepared.catalogError = `Failed to load generated plugin model catalogs: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (options.modelsJsonContents === undefined && options.staticProviderConfigs === undefined) {
    try {
      prepared.legacyWarning = await readLegacyPluginModelCatalogWarning(agentDir);
    } catch {
      prepared.legacyWarning = `Could not inspect legacy provider catalogs: ${join(agentDir, "plugins")}\nRun openclaw doctor --fix to verify and import legacy provider catalogs.`;
    }
  }
  return prepared;
}

export interface ProviderRequestConfig {
  baseUrls?: readonly string[];
  apiKey?: string;
  auth?: ProviderAuthMode;
  headers?: Record<string, string>;
  authHeader?: boolean;
}

export type ResolvedRequestAuth =
  | {
      ok: true;
      apiKey?: string;
      headers?: ModelRequestHeaders;
    }
  | {
      ok: false;
      error: string;
    };

export interface CustomModelsResult {
  providers: RegistryProviderSources;
  error: string | undefined;
}

export function emptyCustomModelsResult(error?: string): CustomModelsResult {
  return { providers: {}, error };
}

export function mergeProviderSources(
  owners: PluginMetadataSnapshotOwnerMaps | undefined,
  ...sources: readonly RegistryProviderSources[]
): RegistryProviderSources {
  const providers: RegistryProviderSources = {};
  for (const source of sources) {
    for (const [providerId, provider] of Object.entries(source)) {
      const existing = providers[providerId];
      providers[providerId] = existing
        ? mergeProviderModels(existing, provider, {
            providerId,
            modelIdMatching: "exact",
            owners,
          })
        : provider;
    }
  }
  return providers;
}

export function projectProviderRequestConfig(config: {
  baseUrl?: string;
  models?: readonly { baseUrl?: string }[];
  apiKey?: string;
  auth?: ProviderAuthMode;
  headers?: Record<string, string>;
  authHeader?: boolean;
}): ProviderRequestConfig | undefined {
  if (!config.apiKey && !config.auth && !config.headers && !config.authHeader) {
    return undefined;
  }

  return {
    baseUrls: config.baseUrl
      ? [config.baseUrl, ...(config.models ?? []).flatMap((model) => model.baseUrl ?? [])]
      : undefined,
    apiKey: config.apiKey,
    auth: config.auth,
    headers: config.headers,
    authHeader: config.authHeader,
  };
}

export function readGeneratedPluginModelCatalogProviders<
  T extends {
    api?: string;
    baseUrl?: string;
    models?: readonly {
      id: string;
      api?: string;
      baseUrl?: string;
      cost?: unknown;
      input?: readonly string[];
      inference?: { chat?: boolean; audioInput?: boolean };
      compat?: ModelCompatConfig;
    }[];
  },
>(params: Parameters<typeof filterGeneratedPluginModelCatalogProviders<T>>[0]): Record<string, T> {
  const providers = filterGeneratedPluginModelCatalogProviders(params);
  const plugin = params.pluginMetadataSnapshot?.manifestRegistry?.plugins.find(
    (candidate) => candidate.id === params.catalogPluginId,
  );
  if (!plugin?.modelCatalog?.providers) {
    return providers;
  }
  return Object.fromEntries(
    Object.entries(providers).map(([providerKey, provider]) => {
      if (!provider.models?.length) {
        return [providerKey, provider];
      }
      const providerId = normalizeProviderId(providerKey);
      const rows = planEffectiveModelCatalogRows({
        registry: { plugins: [plugin] },
        config: params.config ?? {},
        providerFilter: providerId,
      }).rows.filter((row) => row.provider === providerId);
      const catalogRows = new Map(rows.map((row) => [row.id, row]));
      const catalogModels = new Map(
        buildEffectiveManifestProviderConfig(rows)?.models.map((model) => [model.id, model]),
      );
      const models = provider.models.map((model) => {
        const row = catalogRows.get(model.id);
        const catalogModel = catalogModels.get(model.id);
        if (!row || !catalogModel) {
          return model;
        }
        const { api: _api, baseUrl: _baseUrl, headers: _headers, ...metadata } = catalogModel;
        const discoveredRoute = {
          api: model.api ?? provider.api,
          baseUrl: model.baseUrl ?? provider.baseUrl,
        };
        const sameRoute = modelTransportRoutesMatch(
          row,
          discoveredRoute,
          params.pluginMetadataSnapshot?.owners,
        );
        const samePhysicalRoute = modelTransportRoutesPhysicallyMatch(row, discoveredRoute);
        // Keep the saved endpoint's sizing facts when refreshing its description by ID.
        // A different host can serve a smaller or larger model under the same name.
        if (
          (metadata.parameterCount !== undefined || metadata.family !== undefined) &&
          !sameRoute
        ) {
          delete metadata.parameterCount;
          delete metadata.family;
        }
        const { inference: discoveredInference, ...discovered } = model;
        const inheritedInference =
          samePhysicalRoute && !discovered.input?.includes("audio")
            ? row.inference
            : withoutRouteAudio({ inference: row.inference }).inference;
        const audioDenied = discoveredInference?.audioInput === false;
        const inference =
          discoveredInference?.chat === false
            ? discoveredInference
            : audioDenied
              ? {
                  ...inheritedInference,
                  chat: inheritedInference?.chat ?? true,
                  audioInput: false,
                }
              : inheritedInference;
        const routeApi = model.api ?? provider.api;
        let input = metadata.input;
        if (input) {
          const shouldStripAudio =
            audioDenied ||
            discoveredInference?.chat === false ||
            (!samePhysicalRoute && !discovered.input?.includes("audio"));
          if (shouldStripAudio && input.includes("audio")) {
            const filtered = input.filter((modality) => modality !== "audio");
            input = filtered.length > 0 ? filtered : ["text"];
          } else if (
            !audioDenied &&
            discoveredInference?.chat !== false &&
            routeApi !== "anthropic-messages" &&
            discovered.input?.includes("audio") &&
            !input.includes("audio")
          ) {
            input = [...input, "audio"];
          }
        }
        const savedOutputLimit = modelOutputLimitSource(model);
        const described = {
          ...discovered,
          ...metadata,
          ...(input ? { input } : {}),
          ...(model.compat?.supportedReasoningEfforts !== undefined
            ? {
                compat: mergeProfileDefaultOrigin(
                  {
                    ...(metadata.compat ?? model.compat),
                    supportedReasoningEfforts: model.compat.supportedReasoningEfforts,
                  },
                  metadata.compat,
                  model.compat,
                ),
              }
            : {}),
          ...(row.cost ? {} : { cost: model.cost }),
          ...(inference ? { inference } : {}),
        };
        return recordModelOutputLimit(
          described,
          metadata.maxTokens !== undefined && metadata.maxTokens !== savedOutputLimit.maxTokens
            ? sameRoute
              ? modelOutputLimitSource(catalogModel)
              : {}
            : savedOutputLimit,
        );
      });
      return [providerKey, { ...provider, models }];
    }),
  );
}

export function publishSavedModelOutputLimits(
  runtimeModels: Map<string, Model[]>,
  catalogs: readonly PersistedPluginModelCatalog[],
  options: Pick<
    Parameters<typeof filterGeneratedPluginModelCatalogProviders>[0],
    "config" | "pluginMetadataSnapshot"
  >,
): Map<string, Model[]> {
  const published = new Map(runtimeModels);
  for (const { pluginId, contents } of catalogs) {
    const catalog = parseModelCatalogJson(contents, true);
    if (!isRecord(catalog) || !isRecord(catalog.providers)) {
      continue;
    }
    const providers = filterGeneratedPluginModelCatalogProviders({
      ...options,
      catalogPluginId: pluginId,
      parsedCatalog: catalog,
      providers: catalog.providers,
    });
    for (const [id, provider] of Object.entries(providers)) {
      const providerId = normalizeProviderId(id);
      const models = published.get(providerId);
      if (!models || !isRecord(provider) || !Array.isArray(provider.models)) {
        continue;
      }
      const saved = new Map(provider.models.filter(isRecord).map((model) => [model.id, model]));
      published.set(
        providerId,
        models.map((model: Model & Pick<ProviderRuntimeModel, "maxTokensSource">) => {
          const row = saved.get(model.id);
          if (
            model.maxTokensSource !== undefined ||
            !row ||
            row.maxTokens !== model.maxTokens ||
            !modelTransportRoutesMatch(
              {
                api:
                  typeof row.api === "string"
                    ? row.api
                    : typeof provider.api === "string"
                      ? provider.api
                      : undefined,
                baseUrl:
                  typeof row.baseUrl === "string"
                    ? row.baseUrl
                    : typeof provider.baseUrl === "string"
                      ? provider.baseUrl
                      : undefined,
              },
              model,
              options.pluginMetadataSnapshot?.owners,
            )
          ) {
            return model;
          }
          return Object.assign({}, model, { maxTokensSource: "discovered" as const });
        }),
      );
    }
  }
  return published;
}
