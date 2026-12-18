import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import { resolveOAuthApiKeyMarker } from "../agents/model-auth-markers.js";
import { resolveProviderRequestHeaders } from "../agents/provider-request-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeModelCompat } from "../plugins/provider-model-compat.js";
import type {
  ProviderCatalogContext,
  ProviderCatalogOutcome,
  ProviderCatalogResult,
  ProviderPlugin,
} from "../plugins/types.js";
import {
  buildDefaultLiveModelCatalogHeaders,
  fetchLiveProviderModelIds,
  getCachedLiveProviderModelRows,
  getCachedUpstreamProviderCatalog,
  liveModelCatalogAuthCacheKey,
  type FetchLiveProviderModelIdsParams,
  type FetchLiveProviderModelRowsParams,
  type LiveModelCatalogFetchGuard,
  type LiveModelCatalogHeaderContext,
  type LiveModelRowProjection,
} from "./provider-catalog-live-acquisition.internal.js";
import {
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogId,
  readOpenAICompatibleLiveModelId,
  type ProjectedUpstreamProviderCatalogModel,
} from "./provider-catalog-live-normalize.internal.js";
import {
  LiveModelCatalogHttpError,
  runLiveProviderCatalog,
} from "./provider-catalog-live-outcome.internal.js";
import {
  applyProviderManifestModelDefaults,
  buildSingleProviderApiKeyCatalog,
  resolveFirstProviderCatalogAuth,
  type ManifestProviderCatalogEntry,
} from "./provider-catalog-shared.js";
import {
  projectProviderCatalogSnapshotRows,
  projectUpstreamProviderCatalogSnapshot,
  type ProviderCatalogSnapshot,
} from "./provider-catalog-snapshot.internal.js";
import {
  normalizeProviderId,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "./provider-model-shared.js";

export { LiveModelCatalogHttpError, runLiveProviderCatalog };
export { fetchLiveProviderModelIds, getCachedLiveProviderModelRows };
export {
  fetchLiveProviderModelRows,
  getCachedUpstreamProviderCatalog,
} from "./provider-catalog-live-acquisition.internal.js";
export type {
  CachedLiveProviderModelRowsParams,
  FetchLiveProviderModelIdsParams,
  FetchLiveProviderModelRowsParams,
  GetCachedUpstreamProviderCatalogParams,
  LiveModelCatalogFetchGuard,
  LiveModelCatalogHeaderContext,
  LiveModelRowProjection,
} from "./provider-catalog-live-acquisition.internal.js";
export { clearLiveCatalogCacheForTests } from "./provider-catalog-shared.js";
export {
  buildOpenAICompatibleLiveModels,
  readEligibleOpenAICompatibleLiveModelId,
  readLiveModelCatalogBooleanField,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
} from "./provider-catalog-live-normalize.internal.js";
export {
  listProviderCatalogSnapshotEntries,
  projectProviderCatalogSnapshotRows,
  projectUpstreamProviderCatalogSnapshot,
  type ProviderCatalogSnapshot,
} from "./provider-catalog-snapshot.internal.js";
export type {
  ProjectedUpstreamProviderCatalogModel,
  UpstreamProviderCatalog,
  UpstreamProviderCatalogModel,
} from "./provider-catalog-live-normalize.internal.js";

export type {
  BundledModelIdentityFacts,
  BundledModelIdentityLookup,
} from "../agents/bundled-model-identity-facts.js";

export async function loadBundledModelIdentityFactsResolver() {
  const { createBundledModelIdentityFactsResolver } =
    await import("../agents/bundled-model-identity-facts.js");
  return createBundledModelIdentityFactsResolver();
}

export type BuildLiveModelProviderConfigParams<T extends ModelDefinitionConfig> =
  FetchLiveProviderModelIdsParams & {
    discoveryMode?: "strict";
    providerConfig: Omit<ModelProviderConfig, "models">;
    models: readonly T[];
    ttlMs?: number;
    cacheKeyParts?: readonly unknown[];
    projectRows?: LiveModelRowProjection<T>;
    fallbackToAnonymousOnUnauthorized?: boolean;
  };

export type OpenAICompatibleModelDiscoveryOptions = {
  authentication?: "none";
  endpointUrl?: {
    url: string;
    requireBaseUrl: string;
  };
  endpointPath?: string;
  readRows?: FetchLiveProviderModelRowsParams["readRows"];
  projectRows?: LiveModelRowProjection;
  timeoutMs?: number;
  ttlMs?: number;
  buildRequestHeaders?: FetchLiveProviderModelRowsParams["buildRequestHeaders"];
  acceptUnknownModel?: (params: { id: string; record: Record<string, unknown> }) => boolean;
  unknownModelChatEvidence?: "unlikely";
};

export type BuildOpenAICompatibleProviderCatalogParams = {
  ctx: ProviderCatalogContext;
  providerId: string;
  providerAliases?: readonly string[];
  buildProvider: () => ModelProviderConfig | Promise<ModelProviderConfig>;
  manifestModelDefaults?: ProviderCatalogContext["manifestModelDefaults"];
  allowExplicitBaseUrl?: boolean;
  modelDiscovery?: OpenAICompatibleModelDiscoveryOptions;
  discoveryMode?: "strict";
};

function matchesProviderCatalogScope(
  ctx: Pick<ProviderCatalogContext, "providerIds">,
  providerIds: readonly string[],
): boolean {
  const selected = ctx.providerIds;
  return (
    selected === undefined || providerIds.some((id) => selected.includes(normalizeProviderId(id)))
  );
}

function projectSelectedLiveModelRows(
  readModelId: (row: unknown) => string | undefined,
): LiveModelRowProjection {
  return (rows, fallback) =>
    buildOpenAICompatibleLiveModels(
      rows.flatMap((row) => {
        const id = readModelId(row);
        return id ? [{ ...asOptionalRecord(row), id }] : [];
      }),
      fallback,
    );
}

async function projectCachedLiveModelRows<T extends ModelDefinitionConfig>(
  params: BuildLiveModelProviderConfigParams<T> & {
    fallback: ModelProviderConfig;
    projectRows: LiveModelRowProjection<T>;
  },
): Promise<readonly T[]> {
  const load = async (requestAuth: { apiKey?: string; discoveryApiKey?: string }) => {
    let projected: readonly T[] | undefined;
    const rows = await getCachedLiveProviderModelRows({
      ...params,
      ...requestAuth,
      cacheKeyParts:
        requestAuth.apiKey === params.apiKey &&
        requestAuth.discoveryApiKey === params.discoveryApiKey
          ? params.cacheKeyParts
          : undefined,
      shouldCacheRows: (candidateRows) => {
        projected = params.projectRows(candidateRows, params.fallback);
        return projected.length > 0 || params.discoveryMode === "strict";
      },
    });
    return projected ?? params.projectRows(rows, params.fallback);
  };

  try {
    return await load({ apiKey: params.apiKey, discoveryApiKey: params.discoveryApiKey });
  } catch (error) {
    if (
      params.fallbackToAnonymousOnUnauthorized &&
      params.discoveryMode !== "strict" &&
      error instanceof LiveModelCatalogHttpError &&
      error.status === 401 &&
      (params.apiKey || params.discoveryApiKey)
    ) {
      return await load({ apiKey: undefined, discoveryApiKey: undefined });
    }
    throw error;
  }
}

export async function buildLiveModelProviderConfig<T extends ModelDefinitionConfig>(
  params: BuildLiveModelProviderConfigParams<T>,
): Promise<ModelProviderConfig> {
  const fallback: ModelProviderConfig = {
    ...params.providerConfig,
    ...(params.apiKey ? { apiKey: params.apiKey } : {}),
    models: [...params.models],
  };
  const cacheKeyParts =
    params.discoveryMode === "strict"
      ? [
          params.providerId,
          "model-rows",
          params.endpoint,
          liveModelCatalogAuthCacheKey(params),
          "strict",
          params.cacheKeyParts,
        ]
      : params.cacheKeyParts;
  try {
    const models = await projectCachedLiveModelRows<ModelDefinitionConfig>({
      ...params,
      cacheKeyParts,
      fallback,
      projectRows:
        params.projectRows ??
        projectSelectedLiveModelRows(params.readModelId ?? readLiveModelCatalogId),
    });
    if (models.length > 0 || params.discoveryMode === "strict") {
      return { ...fallback, models: [...models] };
    }
  } catch (error) {
    if (params.discoveryMode === "strict") {
      throw error;
    }
  }
  return fallback;
}

type UpstreamProviderCatalogRequest = Pick<
  FetchLiveProviderModelIdsParams,
  "apiKey" | "discoveryApiKey" | "fetchGuard" | "signal"
>;

export function createUpstreamProviderCatalog(params: {
  providerId: string;
  seed: ProviderCatalogSnapshot;
  upstreamSeed?: ProviderCatalogSnapshot;
  providerConfig: Omit<ModelProviderConfig, "models" | "apiKey">;
  metadataEndpoint: string;
  modelsEndpoint: string;
  anthropicBaseUrl: string;
  timeoutMs: number;
  ttlMs: number;
  auditContext: string;
  starterModelAuditContext: string;
  isStaticEntryActive: (entry: ReturnType<ProviderCatalogSnapshot["get"]>) => boolean;
  decorateModel?: Parameters<typeof projectUpstreamProviderCatalogSnapshot>[0]["decorateModel"];
  projectRows?: (
    rows: readonly unknown[],
    snapshot: ProviderCatalogSnapshot,
  ) => ProjectedUpstreamProviderCatalogModel[];
}) {
  let snapshot = params.seed;
  const projectRows = params.projectRows ?? projectProviderCatalogSnapshotRows;
  const buildRequestHeaders = (ctx: LiveModelCatalogHeaderContext): HeadersInit => ({
    ...omitNullRequestHeaders(
      resolveProviderRequestHeaders({
        provider: params.providerId,
        api: params.providerConfig.api,
        baseUrl: params.providerConfig.baseUrl,
        capability: "llm",
        transport: "http",
      }),
    ),
    ...buildDefaultLiveModelCatalogHeaders(ctx),
  });
  const buildStaticProvider = (apiKey?: string): ModelProviderConfig => ({
    ...params.providerConfig,
    ...(apiKey ? { apiKey } : {}),
    models: [...params.seed.values()]
      .filter(({ model }) => params.isStaticEntryActive(snapshot.get(model.id)))
      .map(({ model }) => model),
  });
  const refreshMetadata = async (
    request: Pick<UpstreamProviderCatalogRequest, "fetchGuard" | "signal">,
  ): Promise<ProviderCatalogSnapshot | undefined> => {
    const provider = await getCachedUpstreamProviderCatalog({
      endpoint: params.metadataEndpoint,
      providerId: params.providerId,
      fetchGuard: request.fetchGuard,
      signal: request.signal,
    });
    if (!provider) {
      return undefined;
    }
    snapshot = projectUpstreamProviderCatalogSnapshot({
      providerId: params.providerId,
      provider,
      seed: params.upstreamSeed ?? params.seed,
      anthropicBaseUrl: params.anthropicBaseUrl,
      defaultBaseUrl: params.providerConfig.baseUrl,
      decorateModel: params.decorateModel,
    });
    return snapshot;
  };
  return {
    getSnapshot: () => snapshot,
    buildStaticProvider,
    refreshMetadata,
    async resolveStarterModel(
      this: void,
      request: Pick<UpstreamProviderCatalogRequest, "fetchGuard" | "signal"> & {
        apiKey: string;
        preferredModelRef: string;
      },
    ): Promise<string | undefined> {
      const liveModelIds = await fetchLiveProviderModelIds({
        providerId: params.providerId,
        endpoint: params.modelsEndpoint,
        discoveryApiKey: request.apiKey,
        fetchGuard: request.fetchGuard,
        signal: request.signal,
        timeoutMs: params.timeoutMs,
        auditContext: params.starterModelAuditContext,
        buildRequestHeaders,
      });
      const preferredModelId = request.preferredModelRef.replace(`${params.providerId}/`, "");
      return liveModelIds.includes(preferredModelId) ? request.preferredModelRef : undefined;
    },
    async buildLiveProvider(
      this: void,
      request: UpstreamProviderCatalogRequest = {},
    ): Promise<ModelProviderConfig> {
      if (!request.apiKey && !request.discoveryApiKey) {
        return buildStaticProvider();
      }
      try {
        await refreshMetadata(request);
      } catch {}
      return await buildLiveModelProviderConfig({
        discoveryMode: "strict",
        providerId: params.providerId,
        endpoint: params.modelsEndpoint,
        providerConfig: params.providerConfig,
        models: buildStaticProvider().models,
        apiKey: request.apiKey,
        discoveryApiKey: request.discoveryApiKey,
        fetchGuard: request.fetchGuard,
        signal: request.signal,
        timeoutMs: params.timeoutMs,
        ttlMs: params.ttlMs,
        auditContext: params.auditContext,
        buildRequestHeaders,
        projectRows: (rows) => projectRows(rows, snapshot),
      });
    },
  };
}

function resolveLiveModelDiscoveryEndpoint(baseUrl: string, endpointPath: string): string {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const normalizedPath = endpointPath.trim().replace(/^\/+/, "");
  return `${normalizedBaseUrl}/${normalizedPath}`;
}

function resolveFixedLiveModelDiscoveryEndpoint(
  baseUrl: string,
  endpoint: NonNullable<OpenAICompatibleModelDiscoveryOptions["endpointUrl"]>,
): string | undefined {
  const effectiveBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const requiredBaseUrl = endpoint.requireBaseUrl.trim().replace(/\/+$/, "");
  return effectiveBaseUrl === requiredBaseUrl ? endpoint.url : undefined;
}

type OpenAICompatibleLiveModelProviderParams = {
  providerId: string;
  providerConfig: ModelProviderConfig;
  apiKey?: string;
  discoveryApiKey?: string;
  profileId?: string;
  modelDiscovery?: OpenAICompatibleModelDiscoveryOptions;
  fetchGuard?: LiveModelCatalogFetchGuard;
  signal?: AbortSignal;
  discoveryMode?: "strict";
};

function prepareOpenAICompatibleLiveModelDiscovery(
  params: OpenAICompatibleLiveModelProviderParams,
) {
  const fallback = {
    ...params.providerConfig,
    ...(params.apiKey ? { apiKey: params.apiKey } : {}),
  };
  const acceptUnknownModel = params.modelDiscovery?.acceptUnknownModel;
  const unknownModelChatEvidence = params.modelDiscovery?.unknownModelChatEvidence;
  const endpoint = params.modelDiscovery?.endpointUrl
    ? resolveFixedLiveModelDiscoveryEndpoint(fallback.baseUrl, params.modelDiscovery.endpointUrl)
    : resolveLiveModelDiscoveryEndpoint(
        fallback.baseUrl,
        params.modelDiscovery?.endpointPath ?? "models",
      );
  if (!endpoint) {
    return { kind: "static" as const, provider: fallback };
  }
  const { models, ...providerConfig } = fallback;
  const auth =
    params.modelDiscovery?.authentication === "none"
      ? {}
      : {
          apiKey: params.apiKey,
          discoveryApiKey: params.discoveryApiKey,
          profileId: params.profileId,
        };
  const request = {
    discoveryMode: params.discoveryMode,
    providerId: params.providerId,
    endpoint,
    providerConfig,
    models,
    apiKey: auth.apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    fetchGuard: params.fetchGuard,
    signal: params.signal,
    timeoutMs: params.modelDiscovery?.timeoutMs,
    ttlMs: params.modelDiscovery?.ttlMs ?? 60_000,
    auditContext: `${params.providerId}-model-discovery`,
    readRows: params.modelDiscovery?.readRows,
    buildRequestHeaders: params.modelDiscovery?.buildRequestHeaders,
    projectRows:
      params.modelDiscovery?.projectRows ??
      ((rows, fallbackProvider) =>
        buildOpenAICompatibleLiveModels(
          rows,
          fallbackProvider,
          acceptUnknownModel,
          unknownModelChatEvidence,
        )),
  } satisfies BuildLiveModelProviderConfigParams<ModelDefinitionConfig>;
  return { kind: "live" as const, request, profileId: auth.profileId };
}

export async function buildOpenAICompatibleLiveModelProviderConfig(
  params: OpenAICompatibleLiveModelProviderParams,
): Promise<ModelProviderConfig> {
  const discovery = prepareOpenAICompatibleLiveModelDiscovery(params);
  return discovery.kind === "static"
    ? discovery.provider
    : await buildLiveModelProviderConfig(discovery.request);
}

export async function buildOpenAICompatibleLiveProviderCatalog(
  params: OpenAICompatibleLiveModelProviderParams,
): Promise<ProviderCatalogResult> {
  const discovery = prepareOpenAICompatibleLiveModelDiscovery(params);
  if (discovery.kind === "static") {
    return { provider: discovery.provider };
  }
  const run = async () => {
    let modelIdCatalog: ProviderCatalogOutcome["modelIdCatalog"];
    const projectRows = discovery.request.projectRows;
    const provider = await buildLiveModelProviderConfig({
      ...discovery.request,
      projectRows: (rows, fallback) => {
        modelIdCatalog = {
          baseUrl: fallback.baseUrl,
          modelIds: rows.map(readOpenAICompatibleLiveModelId).filter((id) => id !== undefined),
        };
        return projectRows(rows, fallback);
      },
    });
    return {
      provider,
      ...(modelIdCatalog
        ? {
            outcomes: [
              {
                provider: params.providerId,
                profileId: discovery.profileId,
                status: "ready" as const,
                modelIdCatalog,
              },
            ],
          }
        : {}),
    };
  };
  return params.discoveryMode === "strict"
    ? await runLiveProviderCatalog({
        providerId: params.providerId,
        profileId: discovery.profileId,
        run,
      })
    : await run();
}

export function buildOpenAICompatibleProviderFamilyCatalog(params: {
  credentialProviderId: string;
  entries: readonly ManifestProviderCatalogEntry[];
  staticCatalog: () => Promise<{ providers: Record<string, ModelProviderConfig> }>;
  augmentModelCatalog: NonNullable<ProviderPlugin["augmentModelCatalog"]>;
  discoveryMode?: "strict";
}) {
  return {
    catalog: {
      order: "paired" as const,
      run: async (ctx: ProviderCatalogContext) => {
        const entries = params.entries.filter(({ id }) => matchesProviderCatalogScope(ctx, [id]));
        if (entries.length === 0) {
          return null;
        }
        const auth = ctx.resolveProviderApiKey(params.credentialProviderId);
        if (!auth.apiKey) {
          return null;
        }
        const results = await Promise.all(
          entries.map(async ({ id, buildProvider }) => ({
            id,
            result: await buildOpenAICompatibleLiveProviderCatalog({
              providerId: id,
              providerConfig: buildProvider(),
              apiKey: auth.apiKey,
              discoveryApiKey: auth.discoveryApiKey,
              profileId: auth.profileId,
              signal: ctx.signal,
              discoveryMode: params.discoveryMode,
            }),
          })),
        );
        return {
          providers: Object.fromEntries(
            results.flatMap(({ id, result }) =>
              result && "provider" in result ? [[id, result.provider]] : [],
            ),
          ),
          ...(params.discoveryMode === "strict"
            ? { outcomes: results.flatMap(({ result }) => result?.outcomes ?? []) }
            : {}),
        };
      },
      staticRun: params.staticCatalog,
    },
    augmentModelCatalog: params.augmentModelCatalog,
  };
}

export async function buildOpenAICompatibleProviderCatalog(
  params: BuildOpenAICompatibleProviderCatalogParams,
): Promise<ProviderCatalogResult> {
  if (
    !matchesProviderCatalogScope(params.ctx, [params.providerId, ...(params.providerAliases ?? [])])
  ) {
    return null;
  }
  const auth = params.ctx.resolveProviderApiKey(normalizeProviderId(params.providerId));
  const result = await buildSingleProviderApiKeyCatalog({
    ctx: { ...params.ctx, resolveProviderApiKey: () => auth },
    providerId: params.providerId,
    buildProvider: params.buildProvider,
    allowExplicitBaseUrl: params.allowExplicitBaseUrl,
  });
  if (!result || !("provider" in result)) {
    return result;
  }
  const catalog = await buildOpenAICompatibleLiveProviderCatalog({
    providerId: params.providerId,
    providerConfig: result.provider,
    apiKey: auth.apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    modelDiscovery: params.modelDiscovery,
    profileId: auth.profileId,
    signal: params.ctx.signal,
    discoveryMode: params.discoveryMode,
  });
  if (!params.manifestModelDefaults || !catalog || !("provider" in catalog)) {
    return catalog;
  }
  return {
    ...catalog,
    provider: applyProviderManifestModelDefaults(catalog.provider, params.manifestModelDefaults),
  };
}

export async function resolveRecommendedStarterModel(params: {
  providerId: string;
  config: OpenClawConfig;
  endpoint: string;
  apiKey: string;
  auditContext: string;
  fetchGuard?: LiveModelCatalogFetchGuard;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const [
    { isRemoteModelCatalogRefreshEnabled },
    { refreshRemoteModelCatalog },
    { readRemoteModelCatalogProviderRecommendations },
  ] = await Promise.all([
    import("../model-catalog/remote-config.js"),
    import("../model-catalog/remote-refresh.js"),
    import("../model-catalog/remote-overlay.js"),
  ]);
  if (!isRemoteModelCatalogRefreshEnabled(params.config)) {
    return undefined;
  }
  const [served] = await Promise.all([
    fetchLiveProviderModelIds({
      providerId: params.providerId,
      endpoint: params.endpoint,
      discoveryApiKey: params.apiKey,
      fetchGuard: params.fetchGuard,
      signal: params.signal,
      auditContext: params.auditContext,
    }),
    refreshRemoteModelCatalog({ config: params.config, signal: params.signal }),
  ]);
  const providerId = normalizeProviderId(params.providerId);
  const recommended = await readRemoteModelCatalogProviderRecommendations(
    params.config,
    providerId,
  );
  const modelId = recommended?.find((id) => served.includes(id));
  return modelId ? `${providerId}/${modelId}` : undefined;
}

/** Hydrate a bundled manifest provider entry into a normalized catalog seed snapshot. */
export function buildManifestSeedCatalogSnapshot(params: {
  providerId: string;
  provider: {
    api?: string;
    baseUrl?: string;
    models: readonly Record<string, unknown>[];
  };
}): ProviderCatalogSnapshot {
  return new Map(
    params.provider.models.map((row) => {
      const rawModel = {
        ...row,
        provider: params.providerId,
        api: "api" in row ? row.api : params.provider.api,
        baseUrl: "baseUrl" in row ? row.baseUrl : params.provider.baseUrl,
      };
      // SAFETY: Bundled rows and inherited transport supply the complete runtime model shape.
      const normalized = normalizeModelCompat(rawModel as ProjectedUpstreamProviderCatalogModel);
      // SAFETY: normalizeModelCompat preserves the projected upstream catalog model shape.
      const model = normalized as ProjectedUpstreamProviderCatalogModel;
      return [
        model.id.toLowerCase(),
        {
          model,
          ...("status" in row && (row.status === "deprecated" || row.status === "preview")
            ? { status: row.status }
            : {}),
          ...("replacedBy" in row && typeof row.replacedBy === "string"
            ? { replacedBy: row.replacedBy }
            : {}),
        },
      ];
    }),
  );
}

/** Project live model rows against a known snapshot, appending unknown rows on an OpenAI-compatible fallback route. */
export function projectUpstreamCatalogWithOpenAiFallback(params: {
  providerId: string;
  route: { api: "openai-completions"; baseUrl: string };
  rows: readonly unknown[];
  snapshot: ProviderCatalogSnapshot;
  normalizeFallbackCompat?: boolean;
}): ProjectedUpstreamProviderCatalogModel[] {
  const unknown = buildOpenAICompatibleLiveModels(params.rows, { ...params.route, models: [] })
    .filter((model) => !params.snapshot.has(model.id.toLowerCase()))
    .map((model): ProjectedUpstreamProviderCatalogModel => {
      const input: ProjectedUpstreamProviderCatalogModel["input"] = model.input.includes("image")
        ? ["text", "image"]
        : ["text"];
      const projected = Object.assign(model, params.route, { provider: params.providerId, input });
      if (!params.normalizeFallbackCompat) {
        return projected;
      }
      // SAFETY: normalizeModelCompat preserves the projected upstream catalog model shape.
      return normalizeModelCompat(projected) as ProjectedUpstreamProviderCatalogModel;
    });
  return [...projectProviderCatalogSnapshotRows(params.rows, params.snapshot), ...unknown];
}

/** Build a live provider catalog backed by provider OAuth or a fallback list of shared API-key providers. */
export function createOAuthOrSharedApiKeyLiveCatalog(params: {
  providerId: string;
  apiKeyProviderIds: readonly string[];
  buildStaticProvider: (apiKey?: string) => ModelProviderConfig;
  buildLiveProvider: (args: {
    apiKey?: string;
    discoveryApiKey: string;
  }) => Promise<ModelProviderConfig>;
  includeStaticRun?: boolean;
}) {
  return {
    order: "simple" as const,
    run: async (ctx: ProviderCatalogContext): Promise<ProviderCatalogResult> => {
      if (ctx.providerIds !== undefined && !ctx.providerIds.includes(params.providerId)) {
        return null;
      }
      const oauth = ctx.resolveProviderAuth(params.providerId, {
        oauthMarker: resolveOAuthApiKeyMarker(params.providerId),
      });
      const auth =
        oauth.mode === "oauth" && oauth.discoveryApiKey
          ? oauth
          : resolveFirstProviderCatalogAuth(ctx.resolveProviderApiKey, params.apiKeyProviderIds);
      if (!auth) {
        return null;
      }
      const discoveryApiKey = auth.discoveryApiKey;
      if (!discoveryApiKey) {
        return { provider: params.buildStaticProvider(auth.apiKey) };
      }
      return await runLiveProviderCatalog({
        providerId: params.providerId,
        profileId: auth.profileId,
        run: async () => ({
          provider: await params.buildLiveProvider({
            apiKey: auth.apiKey ?? discoveryApiKey,
            discoveryApiKey,
          }),
        }),
      });
    },
    ...(params.includeStaticRun
      ? { staticRun: async () => ({ provider: params.buildStaticProvider() }) }
      : {}),
  };
}
