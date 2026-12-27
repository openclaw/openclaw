import { normalizeModelCatalog } from "@openclaw/model-catalog-core/model-catalog-normalize";
import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type {
  ModelCatalogCost,
  ModelCatalogModel,
  NormalizedModelCatalogRow,
} from "@openclaw/model-catalog-core/model-catalog-types";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { copyModelOutputLimit } from "../config/model-provider-rows.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { ProviderCatalogContext, ProviderCatalogResult, ProviderPlugin } from "./types.js";

export function findCatalogTemplate(params: {
  entries: ReadonlyArray<{ provider: string; id: string }>;
  providerId: string;
  templateIds: readonly string[];
}) {
  let selected: (typeof params.entries)[number] | undefined;
  params.templateIds.some((templateId) => {
    selected = params.entries.find(
      (entry) =>
        normalizeProviderId(entry.provider) === normalizeProviderId(params.providerId) &&
        normalizeLowercaseStringOrEmpty(entry.id) === normalizeLowercaseStringOrEmpty(templateId),
    );
    return selected !== undefined;
  });
  return selected;
}

export function resolveFirstProviderCatalogAuth(
  resolveProviderApiKey: ProviderCatalogContext["resolveProviderApiKey"],
  providerIds: readonly string[],
): ReturnType<ProviderCatalogContext["resolveProviderApiKey"]> | undefined {
  for (const providerId of providerIds) {
    const auth = resolveProviderApiKey(providerId);
    if (auth.apiKey || auth.discoveryApiKey) {
      return auth;
    }
  }
  return undefined;
}

export async function buildSingleProviderApiKeyCatalog(params: {
  ctx: ProviderCatalogContext;
  providerId: string;
  buildProvider: () => ModelProviderConfig | Promise<ModelProviderConfig>;
  allowExplicitBaseUrl?: boolean;
}): Promise<ProviderCatalogResult> {
  const providerId = normalizeProviderId(params.providerId);
  const apiKey = params.ctx.resolveProviderApiKey(providerId).apiKey;
  if (!apiKey) {
    return null;
  }

  const explicitProvider = params.allowExplicitBaseUrl
    ? findNormalizedProviderValue(params.ctx.config.models?.providers, providerId)
    : undefined;
  const explicitBaseUrl = normalizeOptionalString(explicitProvider?.baseUrl) ?? "";

  return {
    provider: {
      ...(await params.buildProvider()),
      ...(explicitBaseUrl ? { baseUrl: explicitBaseUrl } : {}),
      apiKey,
    },
  };
}

function countRawManifestCatalogModels(catalog: unknown): number | undefined {
  if (!catalog || typeof catalog !== "object") {
    return undefined;
  }
  // SAFETY: Only the unknown models field is read; Array.isArray validates it next.
  const models = (catalog as { models?: unknown }).models;
  return Array.isArray(models) ? models.length : undefined;
}

export function readManifestProviderDefaultModelRef(
  manifest: unknown,
  providerId: string,
): string | undefined {
  // SAFETY: Optional reads locate metadata without trusting its model value.
  const catalog = (manifest as { modelCatalog?: { providers?: Record<string, unknown> } })
    ?.modelCatalog?.providers?.[providerId];
  const defaultModel = normalizeOptionalString(
    // SAFETY: The field stays unknown until normalizeOptionalString validates it.
    (catalog as { defaultModel?: unknown })?.defaultModel,
  );
  return defaultModel ? buildModelCatalogRef(providerId, defaultModel) : undefined;
}

function cloneManifestCatalogCost(cost: ModelCatalogCost): ModelDefinitionConfig["cost"] {
  return {
    input: cost.input ?? 0,
    output: cost.output ?? 0,
    cacheRead: cost.cacheRead ?? 0,
    cacheWrite: cost.cacheWrite ?? 0,
    ...(cost.tieredPricing ? { tieredPricing: cost.tieredPricing } : {}),
  };
}

function buildManifestCatalogModelInput(
  model: ModelCatalogModel,
  allowEmptyInput = false,
): ModelDefinitionConfig["input"] {
  const input = model.input?.filter((item) => item !== "document");
  if (!allowEmptyInput && input?.length === 0) {
    throw new Error(
      `Manifest modelCatalog row ${model.id} uses unsupported runtime input document`,
    );
  }
  return input ?? ["text"];
}

function buildManifestCatalogModel(
  model: ModelCatalogModel,
  options: { providerId?: string; allowEmptyInput?: boolean } = {},
): ModelDefinitionConfig & Pick<ModelCatalogModel, "contextWindows" | "contextWindowDefault"> {
  if (model.contextWindow === undefined) {
    throw new Error(`Manifest modelCatalog row ${model.id} is missing contextWindow`);
  }
  if (model.maxTokens === undefined) {
    throw new Error(`Manifest modelCatalog row ${model.id} is missing maxTokens`);
  }
  const id = options.providerId
    ? normalizeConfiguredProviderCatalogModelId(options.providerId, model.id, new Map())
    : model.id;
  return {
    id,
    name: model.name ?? id,
    ...(model.api ? { api: model.api } : {}),
    ...(model.baseUrl ? { baseUrl: model.baseUrl } : {}),
    reasoning: model.reasoning ?? false,
    input: buildManifestCatalogModelInput(model, options.allowEmptyInput),
    cost: cloneManifestCatalogCost(model.cost ?? {}),
    contextWindow: model.contextWindow,
    ...(model.contextWindows
      ? { contextWindows: model.contextWindows.map((option) => ({ ...option })) }
      : {}),
    ...(model.contextWindowDefault ? { contextWindowDefault: model.contextWindowDefault } : {}),
    ...(model.contextTokens !== undefined ? { contextTokens: model.contextTokens } : {}),
    ...(model.parameterCount !== undefined ? { parameterCount: model.parameterCount } : {}),
    ...(model.family ? { family: model.family } : {}),
    maxTokens: model.maxTokens,
    ...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
    ...(model.headers ? { headers: { ...model.headers } } : {}),
    ...(model.compat ? { compat: { ...model.compat } } : {}),
    ...(model.mediaInput
      ? {
          mediaInput: model.mediaInput.image ? { image: { ...model.mediaInput.image } } : undefined,
        }
      : {}),
  };
}

export function applyProviderManifestModelDefaults(
  provider: ModelProviderConfig,
  defaults: ProviderCatalogContext["manifestModelDefaults"],
): ModelProviderConfig {
  if (!defaults?.models.length) {
    return provider;
  }
  let changed = false;
  const models = provider.models.map((model) => {
    const source = defaults.models.find((row) => row.id === model.id);
    if (!source) {
      return model;
    }
    changed = true;
    const decorated = { ...model, compat: { ...model.compat, ...source.compat } };
    copyModelOutputLimit(model, decorated);
    return decorated;
  });
  return changed ? { ...provider, models } : provider;
}

export function buildManifestModelProviderConfig(params: {
  providerId: string;
  catalog: unknown;
  manifestModelDefaults?: ProviderCatalogContext["manifestModelDefaults"];
}): ModelProviderConfig {
  const catalog = normalizeModelCatalog(
    { providers: { [params.providerId]: params.catalog } },
    { ownedProviders: new Set([params.providerId]) },
  )?.providers?.[params.providerId];
  if (!catalog) {
    throw new Error(`Missing modelCatalog.providers.${params.providerId}`);
  }
  if (!catalog.baseUrl) {
    throw new Error(`Missing modelCatalog.providers.${params.providerId}.baseUrl`);
  }
  const rawModelCount = countRawManifestCatalogModels(params.catalog);
  if (rawModelCount !== undefined && rawModelCount !== catalog.models.length) {
    throw new Error(`Invalid modelCatalog.providers.${params.providerId}.models`);
  }
  return applyProviderManifestModelDefaults(
    {
      baseUrl: catalog.baseUrl,
      ...(catalog.api ? { api: catalog.api } : {}),
      ...(catalog.headers ? { headers: { ...catalog.headers } } : {}),
      models: catalog.models.map((model) =>
        buildManifestCatalogModel(
          catalog.family && !model.family ? { ...model, family: catalog.family } : model,
          { providerId: params.providerId },
        ),
      ),
    },
    params.manifestModelDefaults,
  );
}

export function buildEffectiveManifestProviderConfig(
  rows: readonly NormalizedModelCatalogRow[],
): ModelProviderConfig | undefined {
  const firstRow = rows[0];
  if (!firstRow?.baseUrl || !firstRow.api) {
    return undefined;
  }
  const models = rows.flatMap((row) =>
    !row.contextWindow || !row.maxTokens
      ? []
      : [buildManifestCatalogModel(row, { allowEmptyInput: true })],
  );
  return models.length > 0 ? { baseUrl: firstRow.baseUrl, api: firstRow.api, models } : undefined;
}

type ManifestProviderCatalogSurface = {
  id: string;
  label: string;
  catalog: unknown;
};

export type ManifestProviderCatalogEntry = {
  id: string;
  label: string;
  baseUrl: string;
  models: ModelProviderConfig["models"];
  buildProvider: () => ModelProviderConfig;
};

export function buildManifestProviderCatalogFamily(params: {
  surfaces: readonly ManifestProviderCatalogSurface[];
  docsPath?: string;
}) {
  const entries: ManifestProviderCatalogEntry[] = params.surfaces.map((surface) => {
    const buildProvider = () =>
      buildManifestModelProviderConfig({
        providerId: surface.id,
        catalog: surface.catalog,
      });
    const provider = buildProvider();
    return {
      id: surface.id,
      label: surface.label,
      baseUrl: provider.baseUrl,
      models: provider.models,
      buildProvider,
    };
  });
  const staticDiscovery: ProviderPlugin[] = entries.map(({ id, label, buildProvider }) => ({
    id,
    label,
    docsPath: params.docsPath ?? "/providers/models",
    auth: [],
    staticCatalog: {
      order: "simple",
      run: async (ctx) => ({
        provider: applyProviderManifestModelDefaults(buildProvider(), ctx.manifestModelDefaults),
      }),
    },
  }));

  return {
    entries,
    staticDiscovery,
    staticCatalog: async () => ({
      providers: Object.fromEntries(entries.map(({ id, buildProvider }) => [id, buildProvider()])),
    }),
    augmentModelCatalog: () =>
      entries.flatMap(({ id: provider, models }) =>
        models.map((entry) => ({
          provider,
          id: entry.id,
          name: entry.name,
          reasoning: entry.reasoning,
          input: [...entry.input],
          contextWindow: entry.contextWindow,
          ...(entry.parameterCount !== undefined ? { parameterCount: entry.parameterCount } : {}),
          ...(entry.family ? { family: entry.family } : {}),
        })),
      ),
  };
}
