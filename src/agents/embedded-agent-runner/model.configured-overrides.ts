import { observesStreamedReasoning } from "@openclaw/ai/internal/openai-completions-compat";
import { normalizeResolvedPricing } from "@openclaw/llm-core";
import { ownsThinkingProfile } from "@openclaw/model-catalog-core/model-catalog-types";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeConfiguredProviderCatalogModelId } from "@openclaw/model-catalog-core/provider-model-id-normalization";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord as readModelParams } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { mergeModelCost } from "../../config/model-cost.js";
import { findConfiguredProviderModel } from "../../config/model-provider-config.js";
import {
  authoredModelThinking,
  hasDefaultedReasoning,
  materializeConfiguredProviderModelRows,
  projectModelThinkingDefaults,
} from "../../config/model-provider-rows.js";
import { projectOmlxModelDefaults } from "../../config/omlx-model-defaults.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ModelRegistry } from "../../llm/model-registry.js";
import type { Api, Model } from "../../llm/types.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  createProviderModelCatalogIdNormalizer,
  resolveProviderModelRoutes,
} from "../../plugins/provider-model-routes.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { configuredModelKey } from "../configured-provider-model.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { mergeConfiguredRequestThinking } from "../model-catalog-metadata.js";
import {
  modelTransportRoutesMatch,
  modelTransportRoutesPhysicallyMatch,
} from "../model-compat-catalog.js";
import { normalizeStaticProviderModelId } from "../model-selection-normalize.js";
import {
  resolveBuiltInModelSuppressionFromManifest,
  shouldUnconditionallySuppress,
} from "../model-suppression.js";
import {
  hasDeclaredModelReasoningEfforts,
  projectCatalogThinkingFields,
  resolveCatalogOwnedModelCompat,
} from "../model-thinking-compat.js";
import { resolveProviderEndpoint } from "../provider-attribution.js";
import { configuredLocalService } from "../provider-local-service-target.js";
import { attachModelProviderLocalService } from "../provider-local-service.js";
import {
  attachModelProviderRequestRouteFacts,
  attachModelProviderRequestTransport,
  resolveProviderRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "../provider-request-config.js";
import { mergeModelMediaInput, resolveMergedConfiguredModelReasoning } from "./model.compat.js";
import {
  buildInlineProviderModels,
  type InlineModelEntry,
  type InlineProviderConfig,
  normalizeResolvedTransportApi,
  resolveProviderModelInput,
  sanitizeModelHeaders,
} from "./model.inline-provider.js";
import type { ProviderRuntimeHooks } from "./model.provider-hooks.js";
import { resolveProviderTransport } from "./model.provider-transport.js";
import type { ManifestModelCatalogProviderAliasMetadata } from "./model.static-catalog.js";

function hasConfiguredModelRouteSupport(params: {
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
  configuredModel?: { id: string };
  catalogModel?: ProviderRuntimeModel;
  manifestAlias: ManifestModelCatalogProviderAliasMetadata;
  route: { api?: string | null; baseUrl?: string };
  providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps;
}): boolean {
  if (params.configuredModel) {
    return true;
  }
  const endpoint = resolveProviderEndpoint(params.route.baseUrl, params.providerMetadataOwners);
  if (["custom", "local", "vercel-ai-gateway"].includes(endpoint.endpointClass)) {
    return true;
  }
  if (!params.catalogModel) {
    return false;
  }
  if (modelTransportRoutesMatch(params.catalogModel, params.route)) {
    return true;
  }
  const aliasTransport = params.manifestAlias.transport;
  if (
    aliasTransport &&
    (!aliasTransport.api || aliasTransport.api === params.route.api) &&
    (!aliasTransport.baseUrl ||
      modelTransportRoutesMatch({ ...params.catalogModel, ...aliasTransport }, params.route))
  ) {
    return true;
  }
  const routes = resolveProviderModelRoutes({
    provider: params.provider,
    modelId: params.modelId,
    config: params.cfg,
    api: normalizeResolvedTransportApi(params.route.api),
    baseUrl: params.route.baseUrl,
  });
  return (
    routes?.kind === "routes" &&
    routes.routes.some((route) => modelTransportRoutesMatch(route, params.route))
  );
}

export function shouldSuppressConfiguredModel(params: {
  provider: string;
  modelId: string;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  baseUrl?: string;
}): boolean {
  if (
    shouldUnconditionallySuppress({
      provider: params.provider,
      id: params.modelId,
      ...(params.cfg ? { config: params.cfg } : {}),
      ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
    })
  ) {
    return true;
  }
  const suppression = resolveBuiltInModelSuppressionFromManifest({
    provider: params.provider,
    id: params.modelId,
    ...(params.cfg ? { config: params.cfg } : {}),
    ...(params.baseUrl ? { baseUrl: params.baseUrl } : {}),
    ...(params.workspaceDir ? { workspaceDir: params.workspaceDir } : {}),
  });
  return Boolean(
    suppression?.retirement ||
    (normalizeProviderId(params.provider) === "openai" &&
      normalizeLowercaseStringOrEmpty(params.modelId) === "gpt-5.3-codex-spark" &&
      suppression?.suppress),
  );
}

export function resolveConfiguredProviderDefaultApi(params: {
  provider: string;
  providerConfig: InlineProviderConfig | undefined;
  cfg?: OpenClawConfig;
  workspaceDir?: string;
  runtimeHooks?: ProviderRuntimeHooks;
}): Api | undefined {
  const { providerConfig } = params;
  const explicit = normalizeResolvedTransportApi(providerConfig?.api);
  if (explicit) {
    return explicit;
  }
  const providerConfiguredBaseUrl = normalizeOptionalString(providerConfig?.baseUrl);
  if (!providerConfiguredBaseUrl) {
    return undefined;
  }
  const normalized = resolveProviderTransport({
    ...params,
    modelId: undefined,
    api: undefined,
    baseUrl: providerConfiguredBaseUrl,
  });
  return normalized.api ?? "openai-completions";
}

export function findInlineModelMatch(params: {
  providers: Record<string, InlineProviderConfig>;
  preparedModels?: readonly InlineModelEntry[];
  useListing?: boolean;
  provider: string;
  modelId: string;
}) {
  const inlineModels =
    params.preparedModels ??
    buildInlineProviderModels(params.providers, { useListing: params.useListing });
  const normalizedProvider = normalizeProviderId(params.provider);
  const providers = new Set([
    params.provider,
    ...inlineModels
      .filter((entry) => normalizeProviderId(entry.provider) === normalizedProvider)
      .map((entry) => entry.provider),
  ]);
  const find = (providerKeys: Iterable<string>, normalizeModelId?: (modelId: string) => string) => {
    for (const provider of providerKeys) {
      const match = findConfiguredProviderModel(
        { models: inlineModels.filter((entry) => entry.provider === provider) },
        provider,
        params.modelId,
        normalizeModelId,
      );
      if (match) {
        return match;
      }
    }
    return undefined;
  };
  const rawMatch = find(providers);
  return find(
    rawMatch ? [rawMatch.provider] : providers,
    createProviderModelCatalogIdNormalizer(params.provider),
  );
}

export function resolveConfiguredProviderConfig(
  cfg: OpenClawConfig | undefined,
  provider: string,
): InlineProviderConfig | undefined {
  const configuredProviders = cfg?.models?.providers;
  const selected =
    configuredProviders?.[provider] ?? findNormalizedProviderValue(configuredProviders, provider);
  return selected && projectOmlxModelDefaults(provider, selected, cfg?.models?.mode !== "replace");
}

export function mergeCatalogInlineModel(
  catalogModel: ProviderRuntimeModel | undefined,
  inlineModel: Model,
): Model {
  if (!catalogModel) {
    return inlineModel;
  }
  const compat = resolveCatalogOwnedModelCompat({
    catalogRoute: catalogModel,
    catalogCompat: catalogModel.compat,
    configuredRoute: inlineModel,
    configuredCompat: inlineModel.compat,
  });
  const mediaInput = mergeModelMediaInput(catalogModel.mediaInput, inlineModel.mediaInput);
  const params = mergeModelParams(
    readModelParams(catalogModel.params),
    readModelParams(inlineModel.params),
  );
  const sameRoute = modelTransportRoutesMatch(catalogModel, inlineModel);
  const { thinkingLevelMap, ...catalogFields } = catalogModel;
  return {
    ...catalogFields,
    ...(sameRoute && thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...inlineModel,
    ...(normalizeProviderId(inlineModel.provider) === "omlx" && inlineModel.input === undefined
      ? { input: sameRoute ? catalogModel.input : ["text"] }
      : {}),
    api: inlineModel.api ?? catalogModel.api,
    baseUrl:
      normalizeOptionalString(inlineModel.baseUrl) ?? normalizeOptionalString(catalogModel.baseUrl),
    headers: inlineModel.headers ?? catalogModel.headers,
    contextWindow: inlineModel.contextWindow ?? catalogModel.contextWindow,
    contextTokens: inlineModel.contextTokens ?? catalogModel.contextTokens,
    parameterCount:
      inlineModel.parameterCount ?? (sameRoute ? catalogModel.parameterCount : undefined),
    compat,
    ...(mediaInput ? { mediaInput } : {}),
    ...(params ? { params } : {}),
  } as Model;
}

function mergeModelParams(
  ...entries: Array<Record<string, unknown> | undefined>
): Record<string, unknown> | undefined {
  const merged = Object.assign({}, ...entries);
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function clampModelMaxTokensToContextWindow(
  maxTokens: number | undefined,
  contextWindow: number | undefined,
): number | undefined {
  if (maxTokens === undefined || !Number.isFinite(maxTokens)) {
    return undefined;
  }
  return contextWindow !== undefined && Number.isFinite(contextWindow)
    ? Math.min(maxTokens, contextWindow)
    : maxTokens;
}

export function applyConfiguredProviderOverrides(params: {
  provider: string;
  discoveredModel?: ProviderRuntimeModel;
  providerConfig?: InlineProviderConfig;
  modelId: string;
  cfg?: OpenClawConfig;
  manifestAlias: ManifestModelCatalogProviderAliasMetadata;
  providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps;
  runtimeHooks?: ProviderRuntimeHooks;
  modelRegistry?: Pick<ModelRegistry, "find">;
  preferDiscoveredModelMetadata?: boolean;
  preferDiscoveredTransport?: boolean;
  inlineRegistryModel?: ProviderRuntimeModel;
  staticCatalogModel?: ProviderRuntimeModel;
  getStaticCatalogModel?: () => ProviderRuntimeModel | undefined;
  workspaceDir?: string;
}): ProviderRuntimeModel | undefined {
  const { modelId, discoveredModel: source } = params;
  const providerConfig =
    params.providerConfig ??
    (source ? undefined : resolveConfiguredProviderConfig(params.cfg, params.provider));
  const discoveredModel = source
    ? attachModelProviderRequestRouteFacts<ProviderRuntimeModel>(
        source.maxTokens === undefined || source.maxTokensSource !== undefined
          ? source
          : { ...source, maxTokensSource: "discovered" },
        params.providerMetadataOwners,
      )
    : undefined;
  const manifestAliasTransport = params.manifestAlias.transport;
  const requestTimeoutMs = finiteSecondsToTimerSafeMilliseconds(providerConfig?.timeoutSeconds, {
    floorSeconds: true,
  });
  const defaultModelParams = (() => {
    const configuredModels = params.cfg?.agents?.defaults?.models;
    if (!configuredModels) {
      return undefined;
    }
    const directKeys = [
      configuredModelKey(params.cfg, params.provider, params.modelId),
      `${params.provider}/${params.modelId}`,
    ];
    for (const key of directKeys) {
      const direct = readModelParams(configuredModels[key]?.params);
      if (direct) {
        return direct;
      }
    }

    const normalizedProvider = normalizeProviderId(params.provider);
    const normalizedModelId = normalizeStaticProviderModelId(normalizedProvider, params.modelId)
      .trim()
      .toLowerCase();
    for (const [rawKey, entry] of Object.entries(configuredModels)) {
      const slashIndex = rawKey.indexOf("/");
      if (slashIndex <= 0) {
        continue;
      }
      const candidateProvider = rawKey.slice(0, slashIndex);
      const candidateModelId = rawKey.slice(slashIndex + 1);
      if (
        normalizeProviderId(candidateProvider) === normalizedProvider &&
        normalizeStaticProviderModelId(normalizedProvider, candidateModelId)
          .trim()
          .toLowerCase() === normalizedModelId
      ) {
        return readModelParams(entry.params);
      }
    }
    return undefined;
  })();
  const discoveredHeaders = sanitizeModelHeaders(discoveredModel?.headers);
  const requestParams = {
    provider: params.provider,
    ...(params.providerMetadataOwners
      ? { providerMetadataOwners: params.providerMetadataOwners }
      : {}),
    discoveredHeaders,
    capability: "llm" as const,
    transport: "stream" as const,
  };
  if (!providerConfig) {
    if (!discoveredModel) {
      return undefined;
    }
    const resolvedParams = mergeModelParams(
      readModelParams(discoveredModel.params),
      defaultModelParams,
    );
    const aliasTransport = manifestAliasTransport
      ? resolveProviderTransport({
          ...params,
          api: manifestAliasTransport.api ?? discoveredModel.api,
          baseUrl:
            normalizeOptionalString(manifestAliasTransport.baseUrl) ?? discoveredModel.baseUrl,
        })
      : undefined;
    const requestConfig = resolveProviderRequestConfig({
      ...requestParams,
      api: aliasTransport?.api ?? discoveredModel.api,
      baseUrl: aliasTransport?.baseUrl ?? discoveredModel.baseUrl,
    });
    if (
      !hasConfiguredModelRouteSupport({
        ...params,
        catalogModel: discoveredModel,
        route: requestConfig,
      })
    ) {
      return undefined;
    }
    return {
      ...discoveredModel,
      ...(manifestAliasTransport
        ? {
            provider: params.provider,
            api: requestConfig.api ?? discoveredModel.api,
            baseUrl: requestConfig.baseUrl ?? discoveredModel.baseUrl,
          }
        : {}),
      ...(resolvedParams ? { params: resolvedParams } : {}),
      headers: requestConfig.headers,
    };
  }
  const normalizeModelId = createProviderModelCatalogIdNormalizer(params.provider);
  const configuredModel =
    findConfiguredProviderModel(providerConfig, params.provider, modelId, normalizeModelId) ??
    (discoveredModel && discoveredModel.id !== modelId
      ? findConfiguredProviderModel(
          providerConfig,
          params.provider,
          discoveredModel.id,
          normalizeModelId,
        )
      : undefined);
  if (!discoveredModel && !configuredModel && !providerConfig.baseUrl?.trim()) {
    return undefined;
  }
  const selectedCatalogModel = params.inlineRegistryModel ?? params.staticCatalogModel;
  const configuredStaticCatalogModel =
    configuredModel || !discoveredModel || discoveredModel.maxTokensSource === "configured"
      ? (selectedCatalogModel ?? params.getStaticCatalogModel?.())
      : undefined;
  const metadataOverrideModel =
    params.preferDiscoveredModelMetadata && configuredModel?.metadataSource === "models-add"
      ? undefined
      : configuredModel;
  let authoredModel = metadataOverrideModel;
  if (params.cfg && metadataOverrideModel) {
    const authoredSource = projectConfigOntoRuntimeSourceSnapshot(params.cfg);
    if (authoredSource !== params.cfg) {
      const authoredModelId = metadataOverrideModel.id.trim();
      authoredModel =
        materializeConfiguredProviderModelRows(
          {
            models: resolveConfiguredProviderConfig(authoredSource, params.provider)?.models ?? [],
          },
          (id) =>
            normalizeConfiguredProviderCatalogModelId(
              params.provider,
              id,
              params.providerMetadataOwners?.modelIdNormalizationPolicies,
            ),
        ).models.find((model) => model.id === authoredModelId) ?? metadataOverrideModel;
    }
  }
  const metadataModel =
    metadataOverrideModel ?? (!discoveredModel ? configuredStaticCatalogModel : undefined);
  const providerHeaders = sanitizeModelHeaders(providerConfig.headers);
  const providerRequest = sanitizeConfiguredModelProviderRequest(providerConfig.request);
  const configuredHeaders = sanitizeModelHeaders(configuredModel?.headers);
  const providerParams = readModelParams(providerConfig.params);
  const configuredRequestParams = {
    ...requestParams,
    discoveredHeaders: discoveredModel
      ? discoveredHeaders
      : sanitizeModelHeaders(configuredStaticCatalogModel?.headers),
    providerHeaders,
    modelHeaders: configuredHeaders,
    authHeader: providerConfig.authHeader,
    request: providerRequest,
  };
  if (
    discoveredModel &&
    !configuredModel &&
    !providerConfig.baseUrl &&
    !providerConfig.api &&
    providerConfig.maxTokens === undefined &&
    requestTimeoutMs === undefined &&
    !providerHeaders &&
    !providerRequest &&
    !providerParams &&
    !providerConfig.localService &&
    !manifestAliasTransport
  ) {
    const passthroughRequestConfig = resolveProviderRequestConfig({
      ...configuredRequestParams,
      api: discoveredModel.api,
      baseUrl: discoveredModel.baseUrl,
    });
    const resolvedParams = mergeModelParams(
      readModelParams(discoveredModel.params),
      defaultModelParams,
    );
    return {
      ...discoveredModel,
      ...(resolvedParams ? { params: resolvedParams } : {}),
      headers: passthroughRequestConfig.headers,
      ...(providerConfig.authHeader !== undefined ? { authHeader: providerConfig.authHeader } : {}),
    };
  }
  const resolvedParams = mergeModelParams(
    readModelParams(configuredStaticCatalogModel?.params),
    readModelParams(discoveredModel?.params),
    providerParams,
    defaultModelParams,
    readModelParams(configuredModel?.params),
  );
  const normalizedInput = resolveProviderModelInput({
    provider: params.provider,
    modelId,
    modelName: metadataModel?.name ?? discoveredModel?.name ?? modelId,
    input: metadataModel?.input,
    fallbackInput: discoveredModel?.input,
  });
  const providerDefaultApi = resolveConfiguredProviderDefaultApi({
    ...params,
    providerConfig,
  });
  const preferDiscoveredTransport = params.preferDiscoveredTransport && !manifestAliasTransport;
  const transportSources = preferDiscoveredTransport
    ? [discoveredModel, metadataOverrideModel, providerConfig, configuredStaticCatalogModel]
    : [
        metadataOverrideModel,
        providerConfig,
        manifestAliasTransport,
        discoveredModel,
        configuredStaticCatalogModel,
      ];
  const resolvedTransport = resolveProviderTransport({
    ...params,
    modelId: discoveredModel?.id ?? modelId,
    api: discoveredModel
      ? (transportSources.find((entry) => entry?.api != null)?.api ?? providerDefaultApi)
      : (transportSources
          .map((entry) => normalizeResolvedTransportApi(entry?.api))
          .find((api) => api !== undefined) ??
        providerDefaultApi ??
        "openai-responses"),
    baseUrl: transportSources.map((entry) => normalizeOptionalString(entry?.baseUrl)).find(Boolean),
  });
  if (
    !hasConfiguredModelRouteSupport({
      ...params,
      configuredModel,
      catalogModel: discoveredModel ?? configuredStaticCatalogModel,
      route: resolvedTransport,
    })
  ) {
    return undefined;
  }
  const contextWindow =
    metadataOverrideModel?.contextWindow ??
    discoveredModel?.contextWindow ??
    (!discoveredModel
      ? (configuredStaticCatalogModel?.contextWindow ?? DEFAULT_CONTEXT_TOKENS)
      : undefined);
  const {
    contextWindowSource,
    thinkingLevelMap: _discoveredMap,
    ...discoveredSizing
  } = discoveredModel ?? {};
  let matchingDiscovery =
    discoveredModel && modelTransportRoutesMatch(discoveredModel, resolvedTransport)
      ? discoveredModel
      : undefined;
  const configuredMaxTokens = metadataOverrideModel?.maxTokens ?? providerConfig.maxTokens;
  const resolvedMaxTokens =
    configuredMaxTokens ??
    discoveredModel?.maxTokens ??
    (!discoveredModel ? configuredStaticCatalogModel?.maxTokens : undefined);
  const normalizedResolvedMaxTokens = clampModelMaxTokensToContextWindow(
    resolvedMaxTokens,
    contextWindow,
  );
  let catalogModel =
    selectedCatalogModel ??
    (discoveredModel?.maxTokensSource === "configured"
      ? configuredStaticCatalogModel
      : discoveredModel) ??
    configuredStaticCatalogModel;
  let hasCatalogOwnedModel = discoveredModel
    ? configuredStaticCatalogModel !== undefined || discoveredModel.maxTokensSource !== "configured"
    : configuredStaticCatalogModel !== undefined;
  if (discoveredModel && !selectedCatalogModel && !matchingDiscovery) {
    const staticCatalogModel = configuredStaticCatalogModel ?? params.getStaticCatalogModel?.();
    if (staticCatalogModel && modelTransportRoutesMatch(staticCatalogModel, resolvedTransport)) {
      catalogModel = staticCatalogModel;
      hasCatalogOwnedModel = true;
    }
  }
  if (
    configuredModel &&
    params.preferDiscoveredModelMetadata &&
    matchingDiscovery?.maxTokensSource === "configured" &&
    (!catalogModel || !modelTransportRoutesMatch(catalogModel, resolvedTransport))
  ) {
    const routes = resolveProviderModelRoutes({ provider: params.provider, modelId, env: {} });
    if (
      routes?.kind === "routes" &&
      routes.routes.some(
        (route) =>
          route.authRequirement === "subscription" &&
          modelTransportRoutesPhysicallyMatch(route, resolvedTransport),
      )
    ) {
      const registered = params.modelRegistry?.find(params.provider, modelId);
      const donor =
        registered &&
        modelTransportRoutesMatch(registered, resolvedTransport, params.providerMetadataOwners)
          ? registered
          : undefined;
      catalogModel = {
        ...matchingDiscovery,
        compat: { ...donor?.compat, ...metadataOverrideModel?.compat },
        thinkingLevelMap: donor?.thinkingLevelMap,
      };
      matchingDiscovery = catalogModel;
      hasCatalogOwnedModel = true;
    }
  }
  const catalogRoute = {
    api: catalogModel?.api ?? configuredStaticCatalogModel?.api,
    baseUrl: catalogModel?.baseUrl ?? configuredStaticCatalogModel?.baseUrl,
  };
  const matchingCatalog =
    catalogModel && modelTransportRoutesMatch(catalogModel, resolvedTransport)
      ? catalogModel
      : undefined;
  const base = !selectedCatalogModel && matchingDiscovery ? matchingDiscovery : matchingCatalog;
  const inheritEfforts =
    base &&
    matchingCatalog &&
    configuredModel?.metadataSource !== "models-add" &&
    !hasDeclaredModelReasoningEfforts(base) &&
    !ownsThinkingProfile(base.compat) &&
    base.compat?.thinkingFormat === undefined;
  const fallback = inheritEfforts
    ? (params.staticCatalogModel ?? configuredStaticCatalogModel)
    : configuredStaticCatalogModel;
  const matchingStaticCatalog =
    fallback && modelTransportRoutesMatch(fallback, catalogRoute) ? fallback : undefined;
  const configuredCatalogCompat =
    params.inlineRegistryModel && inheritEfforts
      ? projectCatalogThinkingFields(matchingStaticCatalog?.compat, "request")
      : matchingStaticCatalog?.compat;
  const listed =
    matchingCatalog && base && configuredModel?.metadataSource !== "models-add"
      ? base
      : catalogModel;
  const listedCompat =
    listed === catalogModel
      ? catalogModel?.compat
      : projectCatalogThinkingFields(listed?.compat, "request");
  let catalogCompat =
    configuredCatalogCompat && listedCompat
      ? { ...configuredCatalogCompat, ...listedCompat }
      : (listedCompat ?? configuredCatalogCompat);
  if (
    listed?.thinkingLevelMap &&
    configuredCatalogCompat?.reasoningEffortMap &&
    !listedCompat?.reasoningEffortMap
  ) {
    catalogCompat = mergeConfiguredRequestThinking(
      { id: listed.id, provider: params.provider, ...catalogRoute },
      listed,
      catalogCompat,
    ).compat;
  }
  const thinkingOverride =
    authoredModel &&
    (matchingCatalog || matchingDiscovery) &&
    authoredModel.metadataSource !== "models-add"
      ? authoredModelThinking(authoredModel)
      : metadataOverrideModel &&
        projectModelThinkingDefaults(metadataOverrideModel, params.provider, resolvedTransport);
  let resolvedCompat = resolveCatalogOwnedModelCompat({
    ...(hasCatalogOwnedModel
      ? {
          catalogRoute,
        }
      : {}),
    catalogCompat,
    configuredRoute: resolvedTransport,
    configuredCompat: thinkingOverride?.compat,
  });
  let thinkingLevelMap = (discoveredModel ? matchingDiscovery : configuredModel)?.thinkingLevelMap;
  if (configuredModel?.metadataSource !== "models-add") {
    thinkingLevelMap = (inheritEfforts ? matchingStaticCatalog : base)?.thinkingLevelMap;
    if (thinkingOverride) {
      ({ thinkingLevelMap, compat: resolvedCompat } = mergeConfiguredRequestThinking(
        {
          id: discoveredModel?.id ?? modelId,
          provider: params.provider,
          api: resolvedTransport.api,
          baseUrl: resolvedTransport.baseUrl,
          thinkingLevelMap,
          compat: matchingCatalog ? catalogCompat : base?.compat,
        },
        thinkingOverride,
        resolvedCompat,
        Boolean(
          params.inlineRegistryModel &&
          matchingCatalog &&
          params.staticCatalogModel &&
          hasDeclaredModelReasoningEfforts({ compat: thinkingOverride.compat }) &&
          ownsThinkingProfile(params.staticCatalogModel.compat) &&
          modelTransportRoutesMatch(params.staticCatalogModel, resolvedTransport),
        ),
      ));
    }
  }
  const resolvedReasoning = resolveMergedConfiguredModelReasoning({
    provider: params.provider,
    compat: resolvedCompat,
    configuredReasoning: metadataModel?.reasoning,
    discoveredReasoning: discoveredModel?.reasoning,
  });
  if (
    !discoveredModel &&
    configuredModel &&
    shouldSuppressConfiguredModel({ ...params, baseUrl: resolvedTransport.baseUrl })
  ) {
    return undefined;
  }
  const requestConfig = resolveProviderRequestConfig({
    ...configuredRequestParams,
    api:
      resolvedTransport.api ??
      normalizeResolvedTransportApi(configuredStaticCatalogModel?.api) ??
      normalizeResolvedTransportApi(discoveredModel?.api) ??
      providerDefaultApi ??
      "openai-responses",
    baseUrl:
      resolvedTransport.baseUrl ??
      configuredStaticCatalogModel?.baseUrl ??
      discoveredModel?.baseUrl,
  });
  return attachModelProviderRequestRouteFacts(
    attachModelProviderLocalService(
      attachModelProviderRequestTransport(
        {
          ...(discoveredModel
            ? discoveredSizing
            : { id: modelId, name: metadataModel?.name ?? modelId }),
          provider: params.provider,
          api: requestConfig.api ?? "openai-responses",
          baseUrl: requestConfig.baseUrl ?? discoveredModel?.baseUrl,
          reasoning: resolvedReasoning,
          ...(!resolvedReasoning &&
          (hasDefaultedReasoning(configuredModel) || observesStreamedReasoning(discoveredModel))
            ? { reasoningSource: "default" }
            : {}),
          input: normalizedInput,
          cost: normalizeResolvedPricing(
            mergeModelCost(
              discoveredModel?.cost ?? configuredStaticCatalogModel?.cost,
              authoredModel?.cost,
            ) ?? {},
          ),
          contextWindow,
          ...(contextWindowSource && metadataOverrideModel?.contextWindow === undefined
            ? { contextWindowSource }
            : {}),
          contextTokens:
            metadataOverrideModel?.contextTokens ??
            discoveredModel?.contextTokens ??
            (!discoveredModel ? configuredStaticCatalogModel?.contextTokens : undefined),
          parameterCount:
            metadataOverrideModel?.parameterCount ??
            matchingDiscovery?.parameterCount ??
            matchingCatalog?.parameterCount,
          ...(normalizedResolvedMaxTokens !== undefined
            ? {
                maxTokens: normalizedResolvedMaxTokens,
                maxTokensSource:
                  configuredMaxTokens !== undefined
                    ? "configured"
                    : (discoveredModel?.maxTokensSource ?? "discovered"),
              }
            : {}),
          ...(resolvedParams ? { params: resolvedParams } : {}),
          ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
          headers: requestConfig.headers,
          ...(providerConfig.authHeader !== undefined
            ? { authHeader: providerConfig.authHeader }
            : {}),
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
          compat: resolvedCompat,
          mediaInput: mergeModelMediaInput(
            mergeModelMediaInput(
              configuredStaticCatalogModel?.mediaInput,
              discoveredModel?.mediaInput,
            ),
            metadataOverrideModel?.mediaInput,
          ),
        } as Model, // SAFETY: Runtime models allow an omitted unknown output cap.
        providerRequest,
      ),
      configuredLocalService(providerConfig),
    ),
    params.providerMetadataOwners,
  );
}
