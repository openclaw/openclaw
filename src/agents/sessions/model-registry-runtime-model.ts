import { normalizeResolvedPricing } from "@openclaw/llm-core";
import { normalizeModelFamily } from "@openclaw/model-catalog-core/model-catalog-types";
import { ModelInferenceCapabilitiesSchema } from "@openclaw/model-catalog-core/model-inference-capabilities";
import {
  modelOutputLimitSource,
  recordModelOutputLimit,
} from "../../config/model-provider-rows.js";
import type { Api, Model } from "../../llm/types.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderModelCatalog } from "../models-config.merge.js";
import { storeModelHeaders, type RegistryProviderSources } from "./model-registry-sources.js";

export function createRegistryRuntimeModel(
  provider: string,
  config: ProviderModelCatalog,
  model: NonNullable<ProviderModelCatalog["models"]>[number],
  api: string | undefined,
  catalog?: { baseUrl: string; input: Model["input"] },
  owners?: PluginMetadataSnapshotOwnerMaps,
): Model {
  const family = normalizeModelFamily(model.family);
  const inference =
    model.inference === undefined
      ? undefined
      : ModelInferenceCapabilitiesSchema.safeParse(model.inference);
  const baseUrl = catalog ? catalog.baseUrl : (model.baseUrl ?? config.baseUrl!);
  const runtime = {
    id: model.id,
    name: catalog ? (model.name ?? model.id) : model.name,
    // SAFETY: both callers skip or reject rows with neither a model nor provider API.
    api: api as Api,
    provider,
    baseUrl,
    reasoning: catalog ? (model.reasoning ?? false) : model.reasoning,
    thinkingLevelMap: model.thinkingLevelMap,
    input: catalog ? catalog.input : model.input,
    ...(catalog && model.input && model.input.length !== catalog.input.length
      ? { catalogInput: model.input }
      : {}),
    cost: catalog ? normalizeResolvedPricing(model.cost ?? {}) : model.cost,
    contextWindow: model.contextWindow ?? Math.max(model.contextTokens ?? 0, 128000),
    ...(model.contextWindow === undefined ? { contextWindowSource: "synthetic" } : {}),
    contextTokens: model.contextTokens,
    ...(model.parameterCount !== undefined ? { parameterCount: model.parameterCount } : {}),
    ...(family ? { family } : {}),
    ...(inference ? { inference: inference.success ? inference.data : { chat: false } } : {}),
    contextWindows: model.contextWindows,
    contextWindowDefault: model.contextWindowDefault,
    maxTokens: catalog ? (model.maxTokens ?? 16384) : model.maxTokens,
    ...(model.maxTokens !== undefined
      ? {
          maxTokensSource: catalog
            ? model.maxTokensSource
            : modelOutputLimitSource(model, { api, baseUrl }, owners).maxTokens === undefined
              ? undefined
              : "discovered",
        }
      : {}),
    params: model.params,
    headers: undefined,
    compat: model.compat,
    ...(model.catalogReasoningEfforts ? { catalogReasoningEfforts: true } : {}),
  } as Model; // SAFETY: registration validates required fields; persisted rows use `catalog`.
  return recordModelOutputLimit(runtime, modelOutputLimitSource(model));
}

export function parseRegistryRuntimeModels(
  providers: RegistryProviderSources,
  modelRequestHeaders: Map<string, Record<string, string>>,
): Model[] {
  const models: Model[] = [];

  for (const [providerName, providerConfig] of Object.entries(providers)) {
    for (const modelDef of providerConfig.models ?? []) {
      const api = modelDef.api ?? providerConfig.api;
      if (!api) {
        continue;
      }

      const baseUrl = modelDef.baseUrl ?? providerConfig.baseUrl;
      if (!baseUrl) {
        continue;
      }

      const runtimeInput = (modelDef.input ?? ["text"]).filter(
        (input): input is "text" | "image" => input === "text" || input === "image",
      );
      if ((modelDef.input?.length ?? 0) > 0 && runtimeInput.length === 0) {
        continue;
      }

      storeModelHeaders(modelRequestHeaders, providerName, modelDef.id, modelDef.headers);
      models.push(
        createRegistryRuntimeModel(providerName, providerConfig, modelDef, api, {
          baseUrl,
          input: runtimeInput,
        }),
      );
    }
  }

  return models;
}
