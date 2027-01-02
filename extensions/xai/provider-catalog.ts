import { isNonSecretApiKeyMarker } from "openclaw/plugin-sdk/provider-auth-markers";
import {
  buildLiveModelProviderConfig,
  readLiveModelCatalogBooleanField,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  buildXaiCatalogModels,
  resolveXaiCatalogEntry,
  XAI_BASE_URL,
  XAI_DEFAULT_CONTEXT_WINDOW,
  XAI_GROK_5_DEFINITION,
  XAI_IMAGE_MODELS,
  XAI_DEFAULT_MAX_TOKENS,
  XAI_UNKNOWN_MODEL_COST,
} from "./model-definitions.js";
import {
  isXaiDiscoveryOnlyModel,
  normalizeXaiReasoningEfforts,
  resolveXaiReasoningEfforts,
  XAI_GROK_5_BETA,
} from "./model-id.js";
import { resolveXaiBundledModelForRoute, XAI_GROK_OAUTH_BASE_URL } from "./provider-routing.js";

const PROVIDER_ID = "xai";
const XAI_MODELS_ENDPOINT = `${XAI_BASE_URL}/models`;
const XAI_GROK_OAUTH_MODELS_ENDPOINT = `${XAI_GROK_OAUTH_BASE_URL}/models`;
export const XAI_MODELS_CACHE_TTL_MS = 60_000;
const XAI_GROK_OAUTH_REASONING_MODEL_IDS = new Set(["grok-composer-2.5-fast"]);

function canCacheXaiModels(models: readonly ModelDefinitionConfig[]): boolean {
  return !models.some(({ id }) => isXaiDiscoveryOnlyModel(id));
}

function canListXaiModel(id: string, credential: string | undefined): boolean {
  return (
    !isXaiDiscoveryOnlyModel(id) ||
    Boolean(credential?.trim() && !isNonSecretApiKeyMarker(credential))
  );
}

export { isXaiGrokProxyBaseUrl } from "./provider-routing.js";

export function buildXaiProvider(
  api: ModelProviderConfig["api"] = "openai-responses",
  authMode?: "oauth" | "token",
): ModelProviderConfig {
  const baseUrl = authMode ? XAI_GROK_OAUTH_BASE_URL : XAI_BASE_URL;
  return {
    baseUrl,
    api: authMode ? "openai-responses" : api,
    ...(authMode ? { auth: authMode } : {}),
    models: buildXaiCatalogModels(),
  };
}

export async function buildLiveXaiProvider(params: {
  apiKey?: string;
  discoveryApiKey?: string;
  fetchGuard?: LiveModelCatalogFetchGuard;
  signal?: AbortSignal;
}): Promise<ModelProviderConfig> {
  const provider = await buildLiveModelProviderConfig({
    discoveryMode: "strict",
    providerId: PROVIDER_ID,
    endpoint: XAI_MODELS_ENDPOINT,
    providerConfig: {
      baseUrl: XAI_BASE_URL,
      api: "openai-responses",
    },
    models: [...buildXaiCatalogModels(), XAI_GROK_5_DEFINITION],
    shouldCacheModels: canCacheXaiModels,
    apiKey: params.apiKey,
    discoveryApiKey: params.discoveryApiKey,
    fetchGuard: params.fetchGuard,
    signal: params.signal,
    ttlMs: XAI_MODELS_CACHE_TTL_MS,
    auditContext: "xai-model-discovery",
  });
  return {
    ...provider,
    models: provider.models.filter(
      ({ id }) =>
        !id.toLowerCase().includes("multi-agent") &&
        canListXaiModel(id, params.discoveryApiKey?.trim() || params.apiKey),
    ),
  };
}

function buildXaiOauthModelFromLiveRow(row: unknown): ModelDefinitionConfig | undefined {
  const modelId =
    readLiveModelCatalogStringField(row, "id") ?? readLiveModelCatalogStringField(row, "model");
  if (!modelId) {
    return undefined;
  }
  const bundled = resolveXaiCatalogEntry(modelId === "grok-build" ? "grok-build-0.1" : modelId);
  const fallback = bundled && resolveXaiBundledModelForRoute(bundled, XAI_GROK_OAUTH_BASE_URL);
  if ((XAI_IMAGE_MODELS as readonly string[]).includes(modelId)) {
    return undefined;
  }
  const backend =
    readLiveModelCatalogStringField(row, "api_backend") ??
    readLiveModelCatalogStringField(row, "apiBackend") ??
    readLiveModelCatalogStringField(row, "backend");
  const normalizedBackend = backend?.toLowerCase();
  if (
    backend
      ? normalizedBackend !== "responses" &&
        normalizedBackend !== "chat" &&
        normalizedBackend !== "language"
      : !fallback
  ) {
    return undefined;
  }
  const beta = fallback?.id === XAI_GROK_5_BETA;
  const contextWindow =
    readLiveModelCatalogPositiveSafeIntegerField(row, ["context_window", "contextWindow"]) ??
    fallback?.contextWindow ??
    XAI_DEFAULT_CONTEXT_WINDOW;
  const maxTokens =
    readLiveModelCatalogPositiveSafeIntegerField(row, [
      "max_completion_tokens",
      "maxCompletionTokens",
    ]) ??
    fallback?.maxTokens ??
    XAI_DEFAULT_MAX_TOKENS;
  const supportsReasoningEffort =
    readLiveModelCatalogBooleanField(row, "supports_reasoning_effort") ??
    readLiveModelCatalogBooleanField(row, "supportsReasoningEffort");
  const reasoning =
    supportsReasoningEffort === true ||
    fallback?.reasoning === true ||
    XAI_GROK_OAUTH_REASONING_MODEL_IDS.has(modelId);
  const listedEfforts =
    row && typeof row === "object" && "reasoning_efforts" in row
      ? row.reasoning_efforts
      : undefined;
  const listed = Array.isArray(listedEfforts)
    ? normalizeXaiReasoningEfforts(
        listedEfforts.map((entry) =>
          entry && typeof entry === "object" && "value" in entry ? entry.value : entry,
        ),
      )
    : undefined;
  const supportedReasoningEfforts = beta
    ? resolveXaiReasoningEfforts(
        XAI_GROK_5_BETA,
        {
          supportsReasoningEffort,
          supportedReasoningEfforts: listed,
        },
        contextWindow,
      )
    : supportsReasoningEffort === true
      ? listed
      : undefined;
  const {
    thinkingLevels: _levels,
    defaultThinkingLevel: _default,
    ...bundledCompat
  } = fallback?.compat ?? {};
  const compat =
    supportedReasoningEfforts && (beta || supportedReasoningEfforts.length > 0)
      ? {
          ...bundledCompat,
          supportedReasoningEfforts,
          supportsReasoningEffort: supportedReasoningEfforts.length > 0,
        }
      : fallback?.compat;

  return {
    id: modelId,
    name: readLiveModelCatalogStringField(row, "name") ?? fallback?.name ?? modelId,
    api: "openai-responses",
    baseUrl: XAI_GROK_OAUTH_BASE_URL,
    reasoning,
    input: fallback?.input ?? ["text"],
    cost: fallback?.cost ?? XAI_UNKNOWN_MODEL_COST,
    contextWindow,
    maxTokens,
    ...(compat ? { compat } : {}),
    ...(fallback?.thinkingLevelMap ? { thinkingLevelMap: fallback.thinkingLevelMap } : {}),
  };
}

export async function buildLiveXaiOAuthProvider(params: {
  discoveryApiKey: string;
  authMode?: "oauth" | "token";
  fetchGuard?: LiveModelCatalogFetchGuard;
  signal?: AbortSignal;
}): Promise<ModelProviderConfig> {
  const { models, ...providerConfig } = buildXaiProvider(
    "openai-responses",
    params.authMode ?? "oauth",
  );
  return await buildLiveModelProviderConfig({
    discoveryMode: "strict",
    providerId: PROVIDER_ID,
    endpoint: XAI_GROK_OAUTH_MODELS_ENDPOINT,
    shouldCacheModels: canCacheXaiModels,
    providerConfig,
    models,
    discoveryApiKey: params.discoveryApiKey,
    fetchGuard: params.fetchGuard,
    signal: params.signal,
    ttlMs: XAI_MODELS_CACHE_TTL_MS,
    auditContext: "xai-grok-oauth-model-discovery",
    cacheKeyParts: [
      PROVIDER_ID,
      "grok-oauth-model-rows",
      XAI_GROK_OAUTH_MODELS_ENDPOINT,
      params.discoveryApiKey,
    ],
    projectRows: (rows) =>
      rows
        .map(buildXaiOauthModelFromLiveRow)
        .filter((model): model is ModelDefinitionConfig =>
          Boolean(model && canListXaiModel(model.id, params.discoveryApiKey)),
        ),
  });
}
