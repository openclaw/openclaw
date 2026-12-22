import type { ModelCatalogContextWindowOption } from "@openclaw/model-catalog-core/model-catalog-types";
/**
 * Merges generated model-provider config with explicit user config and
 * preserved secret fields. Setup and doctor flows use this boundary to update
 * model catalogs without discarding existing credentials.
 */
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { mergeModelCost } from "../config/model-cost.js";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig as ProviderConfig,
} from "../config/types.models.js";
import { isNonSecretApiKeyMarker } from "./model-auth-markers.js";
import {
  modelTransportRoutesMatch,
  resolveCatalogOwnedModelCompat,
} from "./model-compat-catalog.js";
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
      // A prior alias inserted this key at the alias's position. Reinsert it so
      // canonical spelling also controls deterministic provider order.
      delete normalized[providerKey];
      normalized[providerKey] = value;
      continue;
    }
    // Exact canonical spelling wins over aliases regardless of object order.
    // Without one, the later variant wins, matching existing trim-collision behavior.
    if (!canonicalKeys.has(providerKey)) {
      normalized[providerKey] = value;
    }
  }
  return normalized;
}

/** Existing provider config shape that may carry persisted secret/base URL fields. */
export type ExistingProviderConfig = ProviderConfig & {
  apiKey?: string;
};

/** Authored fields keyed by exact provider/model tuples, independent of display ref syntax. */
export type SourceModelFields = ReadonlyMap<
  string,
  {
    inputOmitted: boolean;
    contextWindowOmitted: boolean;
    reasoningOmitted: boolean;
    compatOmitted: boolean;
    thinkingLevelMapOmitted: boolean;
    maxTokensOmitted: boolean;
    cost: ProviderConfig["models"][number]["cost"] | undefined;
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
              compatOmitted: model.compat === undefined,
              thinkingLevelMapOmitted: model.thinkingLevelMap === undefined,
              maxTokensOmitted:
                !Object.hasOwn(model, "maxTokens") && provider.maxTokens === undefined,
              cost: model.cost,
            },
          ] as const,
      ),
    ),
  );
}

/** Merges implicit provider models with explicit config while preserving explicit fields. */
export function mergeProviderModels<TProvider extends ProviderModelCatalog>(
  implicit: TProvider,
  explicit: TProvider,
  options?: ProviderModelMergeOptions,
): TProvider;
export function mergeProviderModels(
  implicit: ProviderModelCatalog,
  explicit: ProviderModelCatalog,
  options?: ProviderModelMergeOptions,
): ProviderModelCatalog {
  const implicitModels = implicit.models ?? [];
  const explicitModels = explicit.models ?? [];
  const mergedProvider = {
    ...implicit,
    ...explicit,
    ...(implicit.headers || explicit.headers
      ? { headers: { ...implicit.headers, ...explicit.headers } }
      : {}),
  };
  if (implicitModels.length === 0) {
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

  const mergedModels = explicitModels.map((explicitModel) => {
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
    // Materialized defaults are not authored pins. Reuse raw source cost in both
    // merge passes so the final pass cannot restore an older catalog schedule.
    const cost = mergeModelCost(
      implicitModel.cost,
      sourceFields ? sourceFields.cost : explicitModel.cost,
    );

    const explicitMaxTokens = asPositiveFiniteNumber(explicitModel.maxTokens);
    const catalogRoute = {
      api: implicitModel.api ?? implicit.api,
      baseUrl: implicitModel.baseUrl ?? implicit.baseUrl,
    };
    const configuredRoute = {
      api: explicitModel.api ?? explicit.api ?? catalogRoute.api,
      baseUrl: explicitModel.baseUrl ?? explicit.baseUrl ?? catalogRoute.baseUrl,
    };
    const alias = catalogRoute.api === "openai-completions" && resolveVendorAlias(id);
    const catalogRouteMatches = modelTransportRoutesMatch(catalogRoute, configuredRoute);
    const useListing = alias && catalogRouteMatches;
    const disableDefaults =
      useListing && sourceFields?.reasoningOmitted && implicitModel.reasoning === false;
    const compat = resolveCatalogOwnedModelCompat({
      catalogRoute,
      catalogCompat: implicitModel.compat,
      configuredRoute,
      configuredCompat:
        disableDefaults && sourceFields.compatOmitted ? undefined : explicitModel.compat,
    });
    const input =
      sourceFields?.inputOmitted && (!alias || useListing) && implicitModel.input !== undefined
        ? implicitModel.input
        : "input" in explicitModel
          ? explicitModel.input
          : implicitModel.input;
    const listedWindow = asPositiveFiniteNumber(implicitModel.contextWindow);
    const configuredWindow = asPositiveFiniteNumber(explicitModel.contextWindow);
    const contextWindow =
      sourceFields?.contextWindowOmitted && useListing && listedWindow
        ? listedWindow
        : (configuredWindow ?? listedWindow);
    const inheritedTokens = asPositiveFiniteNumber(implicitModel.contextTokens);
    const contextTokens =
      asPositiveFiniteNumber(explicitModel.contextTokens) ??
      (useListing && inheritedTokens && configuredWindow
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
    // A configured route that leaves the catalog's endpoint may serve a different model.
    const family = explicitModel.family ?? (catalogRouteMatches ? implicitModel.family : undefined);
    const contextSelection = explicitModel.contextWindows
      ? explicitModel
      : modelTransportRoutesMatch(catalogRoute, configuredRoute)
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
      ...implicitMetadata
    } = implicitModel;
    return Object.assign(
      {},
      implicitMetadata,
      explicitModel,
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
      ...(disableDefaults && sourceFields.thinkingLevelMapOmitted
        ? [{ thinkingLevelMap: undefined }]
        : []),
      {
        // Another route withdraws a plain chat grant to unknown, as if discovery had not
        // matched this row. Only a typed route keeps the veto so it never becomes legacy chat.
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

/** Merges implicit and explicit provider config maps by provider id. */
export function mergeProviders(params: {
  implicit?: Record<string, ProviderConfig> | null;
  explicit?: Record<string, ProviderConfig> | null;
  sourceModelFields?: SourceModelFields;
}): Record<string, ProviderConfig> {
  const out = normalizeProviderMapKeys(params.implicit);
  for (const [providerKey, explicit] of Object.entries(normalizeProviderMapKeys(params.explicit))) {
    const implicit = out[providerKey];
    out[providerKey] = implicit
      ? mergeProviderModels(implicit, explicit, {
          providerId: providerKey,
          sourceModelFields: params.sourceModelFields,
        })
      : explicit;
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

/** Returns why the model registry rejects this provider's models, if it does. */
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

/** Throws the model registry's rejection reason for this provider's models. */
export function validateProviderModels(
  ...params: Parameters<typeof findProviderModelsError>
): void {
  const error = findProviderModelsError(...params);
  if (error) {
    throw new Error(error);
  }
}

/** Returns why models.json must omit this provider: the model registry would reject the file. */
export function findUnwritableProviderReason(
  providerName: string,
  entry: ProviderConfig,
): string | undefined {
  // AuthStorage can supply omitted keys; an explicitly empty key still violates the schema.
  if (entry.apiKey === "" && entry.models?.length) {
    return `Provider ${providerName}: "apiKey" is empty.`;
  }
  return findProviderModelsError(providerName, entry, "catalog");
}

/**
 * Retention rule for entries already in models.json. It skips the registry's model rule:
 * an entry that exists only in the file is the user's data, so a rewrite never drops it for that.
 */
function isWritableProviderConfig(entry: ProviderConfig): boolean {
  if (!Array.isArray(entry.models) || entry.models.length === 0) {
    return true;
  }
  // AuthStorage can supply omitted keys; an explicitly empty key still violates the schema.
  return Boolean(entry.baseUrl?.trim() && (entry.apiKey === undefined || entry.apiKey));
}

/** Merges generated provider config with existing secrets safe to preserve. */
export function mergeWithExistingProviderSecrets(params: {
  nextProviders: Record<string, ProviderConfig>;
  existingProviders: Record<string, ExistingProviderConfig>;
  secretRefManagedProviders: ReadonlySet<string>;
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
    }
    mergedProviders[key] = { ...newEntry, ...preserved };
  }
  return mergedProviders;
}
