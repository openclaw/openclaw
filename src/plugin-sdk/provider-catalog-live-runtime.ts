import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { omitNullRequestHeaders } from "../../packages/llm-core/src/utils/request-headers.js";
import {
  buildProviderRequestDispatcherPolicy,
  resolveProviderRequestHeaders,
  resolveProviderRequestPolicyConfig,
  sanitizeConfiguredModelProviderRequest,
} from "../agents/provider-request-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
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
  liveModelCatalogTransportCacheKeyParts,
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
  buildSingleProviderApiKeyCatalog,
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

/**
 * Loads the model-identity facts (Code Mode tier, temperature support, media limits)
 * that bundled first-party catalogs declare, for live rows routed to the same upstream
 * model over the same API. Manifest planning loads only when a routing catalog asks.
 */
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
    /**
     * Provider-owned projection for catalogs that publish richer metadata than model ids.
     * Defaults to shared capability projection; declared non-chat rows retain
     * inference.chat=false for pins.
     */
    projectRows?: LiveModelRowProjection<T>;
    /** Retry a rejected authenticated catalog request against the provider's public catalog. */
    fallbackToAnonymousOnUnauthorized?: boolean;
  };

export type OpenAICompatibleModelDiscoveryOptions = {
  authentication?: "none";
  /** Fixed endpoint used only while the effective inference base remains canonical. */
  endpointUrl?: {
    url: string;
    requireBaseUrl: string;
  };
  /** Relative path appended to the effective provider base URL. Defaults to `models`. */
  endpointPath?: string;
  /** Provider-specific response row selector when the response is not `{ data: [] }`. */
  readRows?: FetchLiveProviderModelRowsParams["readRows"];
  /** Provider-owned projection when the conservative OpenAI-compatible projection is insufficient. */
  projectRows?: LiveModelRowProjection;
  /** Live catalog request timeout. Defaults to 5 seconds. */
  timeoutMs?: number;
  /** Successful live catalog cache lifetime. Defaults to 60 seconds. */
  ttlMs?: number;
  /** Provider-specific authorization headers for non-Bearer model-list APIs. */
  buildRequestHeaders?: FetchLiveProviderModelRowsParams["buildRequestHeaders"];
  /**
   * Gate for discovered ids the manifest does not already publish. Providers
   * whose request shaping is model-version specific use this to drop models
   * they cannot yet shape, so discovery never surfaces a selectable model that
   * would build an invalid request. Manifest-published ids bypass it.
   */
  acceptUnknownModel?: (params: { id: string; record: Record<string, unknown> }) => boolean;
  /**
   * Provider prior for discovered ids the manifest does not publish whose rows carry no
   * capability evidence. `"unlikely"` keeps them out of default pickers; typed and configured
   * refs still run. Rows that declare chat or non-chat support are unaffected.
   */
  unknownModelChatEvidence?: "unlikely";
};

export type BuildOpenAICompatibleProviderCatalogParams = {
  ctx: ProviderCatalogContext;
  providerId: string;
  providerAliases?: readonly string[];
  buildProvider: () => ModelProviderConfig | Promise<ModelProviderConfig>;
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

// The id selector decides which rows are models and what they are called; the
// shared classifier then records chat support and enriches catalogued ids.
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
          ...liveModelCatalogTransportCacheKeyParts(params),
        ]
      : params.cacheKeyParts;
  try {
    // The authenticated listing owns model existence; static rows only enrich
    // listed ids, so unfamiliar chat models appear without a release.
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
    // Live model catalogs are advisory. Keep provider-owned static rows visible
    // when discovery is unavailable or the provider returns an unexpected body.
  }
  return fallback;
}

type UpstreamProviderCatalogRequest = Pick<
  FetchLiveProviderModelIdsParams,
  "apiKey" | "discoveryApiKey" | "fetchGuard" | "signal"
>;

/** Keeps one provider's public metadata snapshot separate from per-call discovery credentials. */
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
  /** Selects listed models from account rows. Defaults to active entries in the snapshot. */
  projectRows?: (
    rows: readonly unknown[],
    snapshot: ProviderCatalogSnapshot,
  ) => ProjectedUpstreamProviderCatalogModel[];
}) {
  let snapshot = params.seed;
  const projectRows = params.projectRows ?? projectProviderCatalogSnapshotRows;
  // Discovery identifies the client the same way inference does; the attribution
  // owner decides which providers and endpoints receive those headers.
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
      } catch {
        // Metadata failure retains the last snapshot; account discovery below
        // remains strict and must still report its own failure or empty result.
      }
      // Refresh lifecycle before deriving fallback rows, even when advertising fails.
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
  const requestPolicy = resolveProviderRequestPolicyConfig({
    provider: params.providerId,
    api: providerConfig.api,
    baseUrl: providerConfig.baseUrl,
    capability: "llm",
    transport: "http",
    request: sanitizeConfiguredModelProviderRequest(providerConfig.request),
  });
  const dispatcherPolicy = buildProviderRequestDispatcherPolicy(requestPolicy);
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
    ...(dispatcherPolicy ? { dispatcherPolicy } : {}),
    ...(requestPolicy.allowPrivateNetwork ? { allowPrivateNetwork: true } : {}),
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

/** Builds the shared authenticated live/static hooks for an ordered provider family. */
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
  return await buildOpenAICompatibleLiveProviderCatalog({
    providerId: params.providerId,
    providerConfig: result.provider,
    apiKey: auth.apiKey,
    discoveryApiKey: auth.discoveryApiKey,
    modelDiscovery: params.modelDiscovery,
    profileId: auth.profileId,
    signal: params.ctx.signal,
    discoveryMode: params.discoveryMode,
  });
}

/**
 * Picks a first-run default: the first hosted-catalog recommendation that the
 * key's own model list serves. Refreshes the hosted catalog first so a fresh
 * install can recommend. Returns undefined rather than a model the key cannot use.
 */
export async function resolveRecommendedStarterModel(params: {
  providerId: string;
  config: OpenClawConfig;
  endpoint: string;
  apiKey: string;
  auditContext: string;
  fetchGuard?: LiveModelCatalogFetchGuard;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const [{ refreshRemoteModelCatalog }, { readRemoteModelCatalogProviderRecommendations }] =
    await Promise.all([
      import("../model-catalog/remote-refresh.js"),
      import("../model-catalog/remote-overlay.js"),
    ]);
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
