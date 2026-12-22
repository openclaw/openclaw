import type { ModelCatalogContextWindowOption } from "@openclaw/model-catalog-core/model-catalog-types";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { mergeModelCost } from "../config/model-cost.js";
import {
  authoredModelThinking,
  hasDefaultedInput,
  projectModelThinkingDefaults,
} from "../config/model-provider-rows.js";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig as ProviderConfig,
} from "../config/types.models.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../plugins/plugin-metadata-snapshot.types.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import { mergeConfiguredRequestThinking } from "./model-catalog-metadata.js";
import {
  modelTransportRoutesMatch,
  modelTransportRoutesPhysicallyMatch,
} from "./model-compat-catalog.js";
import {
  hasDeclaredModelReasoningEfforts,
  resolveCatalogOwnedModelCompat,
} from "./model-thinking-compat.js";
import { resolveVendorAlias } from "./vendor-model-alias.js";

export function normalizeProviderMapKeys<T>(
  providers: Record<string, T> | null | undefined,
): Record<string, T> {
  const normalized: Record<string, T> = {};
  const canonicalKeys = new Set<string>();
  for (const [key, value] of Object.entries(providers ?? {})) {
    const providerKey = normalizeProviderId(key);
    if (!providerKey) {
      continue;
    }
    if (key === providerKey) {
      canonicalKeys.add(providerKey);
      delete normalized[providerKey];
      normalized[providerKey] = value;
      continue;
    }
    if (!canonicalKeys.has(providerKey)) {
      normalized[providerKey] = value;
    }
  }
  return normalized;
}

export type ExistingProviderConfig = ProviderConfig & {
  apiKey?: string;
};

export type SourceModelFields = ReadonlyMap<
  string,
  {
    inputOmitted: boolean;
    contextWindowOmitted: boolean;
    reasoningOmitted: boolean;
    maxTokensOmitted: boolean;
    cost: ProviderConfig["models"][number]["cost"] | undefined;
    thinking: ReturnType<typeof authoredModelThinking>;
  }
>;

export type ProviderModelCatalog = {
  api?: string;
  baseUrl?: string;
  headers?: ProviderConfig["headers"];
  compat?: ModelDefinitionConfig["compat"];
  models?: Array<
    Omit<Partial<ModelDefinitionConfig>, "id" | "api"> & {
      id: string;
      api?: string;
      maxTokensSource?: "configured" | "discovered";
      contextWindows?: ModelCatalogContextWindowOption[];
      contextWindowDefault?: string;
    }
  >;
};

type ProviderModelMergeOptions = {
  providerId: string;
  modelIdMatching?: "exact";
  sourceModelFields?: SourceModelFields;
  owners?: PluginMetadataSnapshotOwnerMaps;
};

export function buildSourceModelFields(
  sourceProviders: Record<string, ProviderConfig> | undefined,
): SourceModelFields {
  return new Map(
    Object.entries(normalizeProviderMapKeys(sourceProviders)).flatMap(([providerId, provider]) =>
      (provider.models ?? []).map(
        (model) =>
          [
            JSON.stringify([providerId, model.id.trim()]),
            {
              inputOmitted: !Object.hasOwn(model, "input"),
              contextWindowOmitted: !Object.hasOwn(model, "contextWindow"),
              reasoningOmitted: !Object.hasOwn(model, "reasoning"),
              maxTokensOmitted:
                !Object.hasOwn(model, "maxTokens") && provider.maxTokens === undefined,
              cost: model.cost,
              thinking: authoredModelThinking(model),
            },
          ] as const,
      ),
    ),
  );
}

export function mergeProviderModels<TProvider extends ProviderModelCatalog>(
  implicit: TProvider | undefined,
  explicit: TProvider,
  options?: ProviderModelMergeOptions,
): TProvider;
export function mergeProviderModels(
  implicit: ProviderModelCatalog | undefined,
  explicit: ProviderModelCatalog,
  options?: ProviderModelMergeOptions,
): ProviderModelCatalog {
  const implicitModels = implicit?.models ?? [];
  const explicitModels = explicit.models ?? [];
  const mergedProvider = {
    ...implicit,
    ...explicit,
    ...(implicit?.headers || explicit.headers
      ? { headers: { ...implicit?.headers, ...explicit.headers } }
      : {}),
  };
  if (implicitModels.length === 0 && explicitModels.length === 0) {
    return mergedProvider;
  }

  const getModelId = (model: { id: string }) =>
    options?.modelIdMatching === "exact" ? model.id : model.id.trim();
  const implicitById = new Map(
    implicitModels
      .map((model) => [getModelId(model), model] as const)
      .filter(([id]) => Boolean(id)),
  );
  const seen = new Set<string>();

  const mergedModels = explicitModels.map((candidate) => {
    const explicitModel = projectModelThinkingDefaults(
      candidate,
      options?.providerId,
      mergedProvider,
    );
    const id = getModelId(explicitModel);
    if (!id) {
      return explicitModel;
    }
    seen.add(id);
    const implicitModel = implicitById.get(id);
    if (!implicitModel) {
      return explicitModel;
    }
    const sourceFields = options?.sourceModelFields?.get(
      JSON.stringify([normalizeProviderId(options.providerId), id]),
    );
    const cost = mergeModelCost(
      implicitModel.cost,
      sourceFields ? sourceFields.cost : explicitModel.cost,
    );

    const explicitMaxTokens = asPositiveFiniteNumber(explicitModel.maxTokens);
    const catalogRoute = {
      api: implicitModel.api ?? implicit?.api,
      baseUrl: implicitModel.baseUrl ?? implicit?.baseUrl,
    };
    const configuredRoute = {
      api: explicitModel.api ?? explicit.api ?? catalogRoute.api,
      baseUrl: explicitModel.baseUrl ?? explicit.baseUrl ?? catalogRoute.baseUrl,
    };
    const configured =
      explicitModel.metadataSource === "models-add"
        ? explicitModel
        : (sourceFields?.thinking ?? authoredModelThinking(explicitModel));
    const resolvedCompat = resolveCatalogOwnedModelCompat({
      catalogRoute,
      catalogCompat: implicitModel.compat,
      configuredRoute,
      configuredCompat: configured.compat,
    });
    const catalogRouteMatches = modelTransportRoutesMatch(
      catalogRoute,
      configuredRoute,
      options?.owners,
    );
    const alias = catalogRoute.api === "openai-completions" && resolveVendorAlias(id);
    const samePhysicalRoute = modelTransportRoutesPhysicallyMatch(catalogRoute, configuredRoute);
    const useListing = alias && samePhysicalRoute;
    const inheritedInput: ModelDefinitionConfig["input"] | undefined =
      implicitModel.input !== undefined &&
      !samePhysicalRoute &&
      implicitModel.input.includes("audio")
        ? (() => {
            const filtered = implicitModel.input.filter((modality) => modality !== "audio");
            return filtered.length > 0 ? filtered : ["text"];
          })()
        : implicitModel.input;
    const input =
      (sourceFields?.inputOmitted || hasDefaultedInput(explicitModel)) &&
      (!alias || useListing) &&
      inheritedInput !== undefined
        ? inheritedInput
        : "input" in explicitModel
          ? explicitModel.input
          : inheritedInput;
    const listedWindow = asPositiveFiniteNumber(implicitModel.contextWindow);
    const configuredWindow = asPositiveFiniteNumber(explicitModel.contextWindow);
    const contextWindow =
      sourceFields?.contextWindowOmitted && useListing && listedWindow
        ? listedWindow
        : (configuredWindow ?? listedWindow);
    const inheritedTokens = asPositiveFiniteNumber(implicitModel.contextTokens);
    const contextTokens =
      asPositiveFiniteNumber(explicitModel.contextTokens) ??
      (inheritedTokens && configuredWindow
        ? Math.min(inheritedTokens, configuredWindow)
        : inheritedTokens);
    const listedLimit = asPositiveFiniteNumber(implicitModel.maxTokens);
    const useListedLimit =
      explicitMaxTokens === undefined ||
      (sourceFields?.maxTokensOmitted &&
        useListing &&
        listedLimit !== undefined &&
        listedLimit < explicitMaxTokens);
    const selectedLimit = useListedLimit ? listedLimit : explicitMaxTokens;
    const maxTokens =
      useListing && contextWindow && selectedLimit
        ? Math.min(contextWindow, selectedLimit)
        : selectedLimit;
    const maxTokensSource = useListedLimit
      ? implicitModel.maxTokensSource
      : explicitModel.maxTokensSource;
    const parameterCount =
      explicitModel.parameterCount ??
      (catalogRouteMatches ? implicitModel.parameterCount : undefined);
    const family = explicitModel.family ?? (catalogRouteMatches ? implicitModel.family : undefined);
    const contextSelection = explicitModel.contextWindows
      ? explicitModel
      : catalogRouteMatches
        ? implicitModel
        : undefined;

    const {
      api: _api,
      baseUrl: _baseUrl,
      headers: _headers,
      maxTokensSource: _maxTokensSource,
      parameterCount: _parameterCount,
      family: _family,
      inference: _inference,
      thinkingLevelMap: inheritedMap,
      catalogReasoningEfforts: implicitCatalogReasoningEfforts,
      ...implicitMetadata
    } = implicitModel;
    const configDeclaresEfforts = hasDeclaredModelReasoningEfforts(configured);
    const { thinkingLevelMap, compat } =
      catalogRouteMatches && explicitModel.metadataSource !== "models-add"
        ? mergeConfiguredRequestThinking(
            {
              id,
              provider: options?.providerId,
              ...configuredRoute,
              compat: implicitModel.compat,
              thinkingLevelMap: inheritedMap,
            },
            configured,
            resolvedCompat,
          )
        : {
            thinkingLevelMap:
              configured.thinkingLevelMap ?? (catalogRouteMatches ? inheritedMap : undefined),
            compat: resolvedCompat,
          };
    return Object.assign(
      {},
      implicitMetadata,
      ...(implicitCatalogReasoningEfforts && catalogRouteMatches && !configDeclaresEfforts
        ? [{ catalogReasoningEfforts: true }]
        : []),
      explicitModel,
      thinkingLevelMap === undefined && explicitModel.thinkingLevelMap === undefined
        ? {}
        : { thinkingLevelMap },
      {
        input,
        cost,
        reasoning:
          sourceFields?.reasoningOmitted && useListing && implicitModel.reasoning !== undefined
            ? implicitModel.reasoning
            : "reasoning" in explicitModel
              ? explicitModel.reasoning
              : implicitModel.reasoning,
      },
      contextWindow === undefined ? {} : { contextWindow },
      contextTokens === undefined ? {} : { contextTokens },
      parameterCount === undefined ? {} : { parameterCount },
      family === undefined ? {} : { family },
      maxTokens === undefined ? {} : { maxTokens },
      maxTokensSource === undefined ? {} : { maxTokensSource },
      { compat },
      {
        inference:
          explicitModel.inference ??
          (catalogRouteMatches
            ? implicitModel.inference
            : implicitModel.inference &&
                (!implicitModel.inference.chat || implicitModel.inference.decision)
              ? { chat: false }
              : undefined),
      },
      {
        contextWindows: contextSelection?.contextWindows,
        contextWindowDefault: contextSelection?.contextWindowDefault,
      },
    );
  });

  for (const implicitModel of implicitModels) {
    const id = getModelId(implicitModel);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    // A provider override can move even an unlisted row. Keep its tool restrictions,
    // but never classify the new server's model from the old server's size or family.
    if (
      (implicitModel.parameterCount !== undefined || implicitModel.family !== undefined) &&
      !modelTransportRoutesMatch(
        {
          api: implicitModel.api ?? implicit?.api,
          baseUrl: implicitModel.baseUrl ?? implicit?.baseUrl,
        },
        {
          api: implicitModel.api ?? mergedProvider.api,
          baseUrl: implicitModel.baseUrl ?? mergedProvider.baseUrl,
        },
        options?.owners,
      )
    ) {
      const { parameterCount: _count, family: _family, ...inventory } = implicitModel;
      mergedModels.push(inventory);
    } else {
      mergedModels.push(implicitModel);
    }
  }

  return {
    ...mergedProvider,
    models: mergedModels,
  };
}

export function mergeProviders(params: {
  implicit?: Record<string, ProviderConfig> | null;
  explicit?: Record<string, ProviderConfig> | null;
  sourceModelFields?: SourceModelFields;
  owners?: PluginMetadataSnapshotOwnerMaps;
}): Record<string, ProviderConfig> {
  const out = normalizeProviderMapKeys(params.implicit);
  for (const [providerKey, explicit] of Object.entries(normalizeProviderMapKeys(params.explicit))) {
    out[providerKey] = mergeProviderModels(out[providerKey], explicit, {
      providerId: providerKey,
      sourceModelFields: params.sourceModelFields,
      owners: params.owners,
    });
  }
  return out;
}

function resolveModelApiSurface(entry: { models?: unknown } | undefined): string | undefined {
  if (!Array.isArray(entry?.models)) {
    return undefined;
  }

  const apis = entry.models
    .flatMap((model) => {
      if (!model || typeof model !== "object") {
        return [];
      }
      const api = (model as { api?: unknown }).api;
      const normalized = normalizeOptionalString(api);
      return normalized ? [normalized] : [];
    })
    .toSorted();

  return apis.length > 0 ? JSON.stringify(apis) : undefined;
}

function resolveProviderApiSurface(
  entry: ExistingProviderConfig | ProviderConfig | undefined,
): string | undefined {
  return normalizeOptionalString(entry?.api) ?? resolveModelApiSurface(entry);
}

function shouldPreserveExistingApiKey(params: {
  providerKey: string;
  existing: ExistingProviderConfig;
  nextEntry: ProviderConfig;
  secretRefManagedProviders: ReadonlySet<string>;
}): boolean {
  const { providerKey, existing, nextEntry, secretRefManagedProviders } = params;
  const nextApiKey = typeof nextEntry.apiKey === "string" ? nextEntry.apiKey : "";
  if (nextApiKey && isNonSecretApiKeyMarker(nextApiKey)) {
    return false;
  }
  return (
    !secretRefManagedProviders.has(providerKey) &&
    typeof existing.apiKey === "string" &&
    existing.apiKey.length > 0 &&
    !isNonSecretApiKeyMarker(existing.apiKey, { includeEnvVarName: false })
  );
}

function shouldPreserveExistingBaseUrl(params: {
  existing: ExistingProviderConfig;
  nextEntry: ProviderConfig;
}): boolean {
  const { existing, nextEntry } = params;
  if (typeof existing.baseUrl !== "string" || existing.baseUrl.length === 0) {
    return false;
  }

  const existingApi = resolveProviderApiSurface(existing);
  const nextApi = resolveProviderApiSurface(nextEntry);
  return !existingApi || !nextApi || existingApi === nextApi;
}

function findProviderModelsError(
  providerName: string,
  config: ProviderModelCatalog,
  source: "catalog" | "registration",
): string | undefined {
  const models = config.models ?? [];
  if (models.length > 0 && !config.baseUrl) {
    const subject = source === "catalog" ? "custom models" : "models";
    return `Provider ${providerName}: "baseUrl" is required when defining ${subject}.`;
  }
  for (const model of models) {
    if (!model.api && !config.api) {
      const guidance = source === "catalog" ? " Set at provider or model level." : "";
      return `Provider ${providerName}, model ${model.id}: no "api" specified.${guidance}`;
    }
    if (source === "catalog") {
      for (const field of ["contextWindow", "maxTokens"] as const) {
        if (model[field] !== undefined && model[field] <= 0) {
          return `Provider ${providerName}, model ${model.id}: invalid ${field}`;
        }
      }
    }
  }
  return undefined;
}

export function validateProviderModels(
  ...params: Parameters<typeof findProviderModelsError>
): void {
  const error = findProviderModelsError(...params);
  if (error) {
    throw new Error(error);
  }
}

export function findUnwritableProviderReason(
  providerName: string,
  entry: ProviderConfig,
): string | undefined {
  if (entry.apiKey === "" && entry.models?.length) {
    return `Provider ${providerName}: "apiKey" is empty.`;
  }
  return findProviderModelsError(providerName, entry, "catalog");
}

function isWritableProviderConfig(entry: ProviderConfig): boolean {
  if (!Array.isArray(entry.models) || entry.models.length === 0) {
    return true;
  }
  return Boolean(entry.baseUrl?.trim() && (entry.apiKey === undefined || entry.apiKey));
}

export function modelForChangedRoute(
  model: ProviderConfig["models"][number],
  declared?: ProviderConfig["models"][number],
  sizeSource = declared,
) {
  const {
    parameterCount: _count,
    family: _family,
    thinkingLevelMap: _map,
    catalogReasoningEfforts: _efforts,
    compat: _compat,
    inference: existingInference,
    input: existingInput,
    ...inventory
  } = model;
  const authored = declared && authoredModelThinking(declared);
  let inference = existingInference;
  if (existingInference?.audioInput !== undefined) {
    const { audioInput: _audioInput, ...rest } = existingInference;
    inference = Object.keys(rest).length > 0 ? rest : undefined;
  }
  let input: ProviderConfig["models"][number]["input"] = existingInput;
  if (declared?.input !== undefined) {
    input = declared.input;
  } else if (existingInput?.includes("audio")) {
    const filtered = existingInput.filter((modality) => modality !== "audio");
    input = filtered.length > 0 ? filtered : ["text"];
  }
  return {
    ...inventory,
    input,
    ...(inference !== undefined ? { inference } : {}),
    ...(sizeSource?.parameterCount !== undefined
      ? { parameterCount: sizeSource.parameterCount }
      : {}),
    ...(sizeSource?.family !== undefined ? { family: sizeSource.family } : {}),
    ...(authored?.thinkingLevelMap ? { thinkingLevelMap: authored.thinkingLevelMap } : {}),
    ...(authored?.compat ? { compat: authored.compat } : {}),
  };
}

export function mergeWithExistingProviderSecrets(params: {
  declarations: Record<string, ProviderConfig>;
  nextProviders: Record<string, ProviderConfig>;
  existingProviders: Record<string, ExistingProviderConfig>;
  secretRefManagedProviders: ReadonlySet<string>;
  owners?: PluginMetadataSnapshotOwnerMaps;
}): Record<string, ProviderConfig> {
  const { nextProviders, existingProviders, secretRefManagedProviders } = params;
  const normalizedExistingProviders = normalizeProviderMapKeys(existingProviders);
  const normalizedNextProviders = normalizeProviderMapKeys(nextProviders);

  const mergedProviders: Record<string, ProviderConfig> = {};
  for (const [key, entry] of Object.entries(normalizedExistingProviders)) {
    if (!isWritableProviderConfig(entry)) {
      continue;
    }
    mergedProviders[key] = entry;
  }
  for (const [key, newEntry] of Object.entries(normalizedNextProviders)) {
    const existing = normalizedExistingProviders[key];
    if (!existing) {
      mergedProviders[key] = newEntry;
      continue;
    }
    const preserved: Record<string, unknown> = {};
    if (
      shouldPreserveExistingApiKey({
        providerKey: key,
        existing,
        nextEntry: newEntry,
        secretRefManagedProviders,
      })
    ) {
      preserved.apiKey = existing.apiKey;
    }
    if (
      shouldPreserveExistingBaseUrl({
        existing,
        nextEntry: newEntry,
      })
    ) {
      preserved.baseUrl = existing.baseUrl;
      if (newEntry.baseUrl !== existing.baseUrl && newEntry.models?.length) {
        const declared = new Map(params.declarations[key]?.models?.map((row) => [row.id, row]));
        const target = { baseUrl: existing.baseUrl };
        preserved.models = newEntry.models.map((model) => {
          const source = { api: model.api ?? newEntry.api, baseUrl: newEntry.baseUrl };
          return model.baseUrl || modelTransportRoutesPhysicallyMatch(source, target)
            ? model
            : modelForChangedRoute(
                model,
                declared.get(model.id),
                // Declared regions share catalog metadata. Observed limits and
                // endpoint-specific reasoning still follow the physical route.
                (model.parameterCount !== undefined || model.family !== undefined) &&
                  modelTransportRoutesMatch(source, target, params.owners)
                  ? model
                  : undefined,
              );
        });
      }
    }
    mergedProviders[key] = { ...newEntry, ...preserved };
  }
  return mergedProviders;
}
