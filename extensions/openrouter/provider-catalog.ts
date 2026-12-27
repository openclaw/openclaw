import { normalizeOpenRouterModelPricing } from "openclaw/plugin-sdk/model-catalog-pricing";
import {
  buildLiveModelProviderConfig,
  resolveOpenAICompatibleModelDefaults,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { normalizeOpenRouterModelReasoning } from "openclaw/plugin-sdk/provider-catalog-shared";
import {
  normalizeBaseUrl,
  resolveProviderHttpRequestConfig,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import {
  resolveDefaultModelMaxTokens,
  type ModelDefinitionConfig,
  type ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  asPositiveSafeInteger,
  filterStringEntries,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { OPENROUTER_BASE_URL } from "./provider-defaults.js";

export { OPENROUTER_BASE_URL } from "./provider-defaults.js";
const OPENROUTER_LEGACY_BASE_URL = "https://openrouter.ai/v1";
const OPENROUTER_MODELS_CACHE_TTL_MS = 60_000;
const OPENROUTER_DEFAULT_MODEL_ID = "openrouter/auto";
const OPENROUTER_DEFAULT_CONTEXT_WINDOW = 200000;
const OPENROUTER_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};
const OPENROUTER_PROXY_REASONING_UNSUPPORTED_MODEL_IDS = new Set(["openrouter/hunter-alpha"]);
const OPENROUTER_KIMI_K2_6_COST = {
  input: 0.8,
  output: 3.5,
  cacheRead: 0.2,
  cacheWrite: 0,
};
const OPENROUTER_KIMI_K2_5_COST = {
  input: 0.44,
  output: 2,
  cacheRead: 0.22,
  cacheWrite: 0,
};

export function normalizeOpenRouterBaseUrl(baseUrl: string | undefined): string | undefined {
  const normalized = baseUrl?.trim().replace(/\/+$/, "");
  if (!normalized) {
    return undefined;
  }
  if (normalized === OPENROUTER_BASE_URL || normalized === OPENROUTER_LEGACY_BASE_URL) {
    return OPENROUTER_BASE_URL;
  }
  return undefined;
}

export function resolveOpenRouterApiBaseUrl(baseUrl: string | undefined): string {
  const normalized =
    normalizeOpenRouterBaseUrl(baseUrl) ?? normalizeBaseUrl(baseUrl, OPENROUTER_BASE_URL);
  const parsed = URL.parse(normalized);
  if (
    !parsed ||
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error("Invalid OpenRouter API base URL");
  }
  return normalized;
}

export function resolveOpenRouterSsrfPolicy(
  requestConfig: Pick<
    ReturnType<typeof resolveProviderHttpRequestConfig>,
    "baseUrl" | "allowPrivateNetwork"
  >,
  request?: ModelProviderConfig["request"],
) {
  return requestConfig.allowPrivateNetwork
    ? { allowPrivateNetwork: true }
    : request?.allowPrivateNetwork === false
      ? {}
      : ssrfPolicyFromHttpBaseUrlAllowedOrigin(requestConfig.baseUrl);
}

export function isOpenRouterProxyReasoningUnsupportedModel(modelId: string | undefined): boolean {
  const normalized = (modelId ?? "").trim().toLowerCase();
  return (
    OPENROUTER_PROXY_REASONING_UNSUPPORTED_MODEL_IDS.has(normalized) ||
    normalized.startsWith("openrouter/hunter-alpha:")
  );
}

export function buildOpenrouterProvider(): ModelProviderConfig {
  return {
    baseUrl: OPENROUTER_BASE_URL,
    api: "openai-completions",
    models: [
      {
        id: OPENROUTER_DEFAULT_MODEL_ID,
        name: "OpenRouter Auto",
        reasoning: true,
        input: ["text", "image"],
        cost: OPENROUTER_DEFAULT_COST,
        contextWindow: OPENROUTER_DEFAULT_CONTEXT_WINDOW,
        maxTokens: resolveDefaultModelMaxTokens(OPENROUTER_DEFAULT_CONTEXT_WINDOW),
      },
      {
        id: "moonshotai/kimi-k2.6",
        name: "MoonshotAI: Kimi K2.6",
        reasoning: true,
        input: ["text", "image"],
        cost: OPENROUTER_KIMI_K2_6_COST,
        contextWindow: 262144,
        maxTokens: 262144,
      },
      {
        id: "moonshotai/kimi-k2.5",
        name: "MoonshotAI: Kimi K2.5",
        reasoning: true,
        input: ["text", "image"],
        cost: OPENROUTER_KIMI_K2_5_COST,
        contextWindow: 262144,
        maxTokens: 262144,
      },
    ],
  };
}

function readOpenRouterModalities(
  architecture: Record<string, unknown> | undefined,
  direction: "input" | "output",
): string[] {
  const explicit = filterStringEntries(architecture?.[`${direction}_modalities`]);
  if (explicit.length > 0) {
    return explicit;
  }
  const modality = normalizeOptionalString(architecture?.modality);
  if (!modality) {
    return [];
  }
  const [input = "", output = ""] = modality.split("->", 2);
  return (direction === "input" ? input : output).split("+").filter(Boolean);
}

function buildOpenRouterLiveModel(
  row: unknown,
  officialCatalog: boolean,
): ModelDefinitionConfig | undefined {
  const record = asOptionalRecord(row);
  const id = normalizeOptionalString(record?.id);
  const architecture = asOptionalRecord(record?.architecture);
  const outputModalities = readOpenRouterModalities(architecture, "output");
  if (!id || (outputModalities.length > 0 && !outputModalities.includes("text"))) {
    return undefined;
  }
  const inputModalities = readOpenRouterModalities(architecture, "input");
  const supportedParameters = filterStringEntries(record?.supported_parameters);
  const topProvider = asOptionalRecord(record?.top_provider);
  const contextWindow =
    asPositiveSafeInteger(topProvider?.context_length) ??
    asPositiveSafeInteger(record?.context_length) ??
    OPENROUTER_DEFAULT_CONTEXT_WINDOW;
  const reasoning = normalizeOpenRouterModelReasoning(record?.reasoning);
  const defaults = resolveOpenAICompatibleModelDefaults(id);
  const hasParameters = Array.isArray(record?.supported_parameters);
  const supportsReasoning =
    supportedParameters.includes("reasoning") ||
    supportedParameters.includes("reasoning_effort") ||
    supportedParameters.includes("include_reasoning") ||
    (!hasParameters && defaults?.reasoning === true && record?.reasoning !== false);
  const profile = reasoning ?? (supportsReasoning ? defaults : undefined);
  return {
    id,
    name: normalizeOptionalString(record?.name) ?? id,
    reasoning: reasoning?.reasoning ?? supportsReasoning,
    ...(profile?.thinkingLevelMap ? { thinkingLevelMap: profile.thinkingLevelMap } : {}),
    input: inputModalities.length
      ? [
          "text",
          ...inputModalities.filter(
            (kind): kind is "image" | "audio" =>
              kind === "image" || (kind === "audio" && officialCatalog),
          ),
        ]
      : (defaults?.input ?? ["text"]),
    ...(hasParameters || profile?.compat
      ? {
          compat: {
            ...profile?.compat,
            ...(hasParameters && { supportsTools: supportedParameters.includes("tools") }),
          },
        }
      : {}),
    ...(officialCatalog && reasoning ? { catalogReasoningEfforts: true } : {}),
    cost: normalizeOpenRouterModelPricing(record?.pricing) ?? { ...OPENROUTER_DEFAULT_COST },
    contextWindow,
    maxTokens:
      asPositiveSafeInteger(topProvider?.max_completion_tokens) ??
      asPositiveSafeInteger(record?.max_completion_tokens) ??
      asPositiveSafeInteger(record?.max_output_tokens) ??
      resolveDefaultModelMaxTokens(contextWindow),
  };
}

export async function buildOpenrouterLiveProvider(params: {
  apiKey?: string;
  discoveryApiKey?: string;
  baseUrl?: string;
  providerHeaders?: ModelProviderConfig["headers"];
  request?: ModelProviderConfig["request"];
  signal?: AbortSignal;
}): Promise<ModelProviderConfig> {
  const fallback = buildOpenrouterProvider();
  const baseUrl = resolveOpenRouterApiBaseUrl(params.baseUrl);
  const request = sanitizeConfiguredModelProviderRequest(params.request);
  const resolveRequest = (apiKey?: string) =>
    resolveProviderHttpRequestConfig({
      provider: "openrouter",
      capability: "llm",
      baseUrl,
      defaultBaseUrl: OPENROUTER_BASE_URL,
      providerHeaders: params.providerHeaders,
      defaultHeaders: {
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      request,
    });
  const requestConfig = resolveRequest();
  const endpoint = `${requestConfig.baseUrl}/models`;
  return await buildLiveModelProviderConfig({
    discoveryMode: "strict",
    providerId: "openrouter",
    endpoint,
    providerConfig: {
      baseUrl: requestConfig.baseUrl,
      api: fallback.api,
      ...(params.request ? { request: params.request } : {}),
    },
    models: fallback.models,
    apiKey: params.apiKey,
    discoveryApiKey: params.discoveryApiKey,
    fetchGuard: async (fetchParams) =>
      await fetchWithSsrFGuard({
        ...fetchParams,
        ...(requestConfig.dispatcherPolicy
          ? { dispatcherPolicy: requestConfig.dispatcherPolicy }
          : {}),
      }),
    signal: params.signal,
    ttlMs: OPENROUTER_MODELS_CACHE_TTL_MS,
    auditContext: "openrouter-model-discovery",
    policy: resolveOpenRouterSsrfPolicy(requestConfig, params.request),
    cacheKeyParts: [
      "openrouter",
      "model-rows",
      endpoint,
      params.discoveryApiKey ?? params.apiKey,
      request ?? null,
    ],
    buildRequestHeaders: ({ apiKey, discoveryApiKey }) =>
      resolveRequest(discoveryApiKey ?? apiKey).headers,
    projectRows: (rows) =>
      rows
        .flatMap((row) => {
          const model = buildOpenRouterLiveModel(
            row,
            requestConfig.baseUrl === OPENROUTER_BASE_URL,
          );
          return model ? [model] : [];
        })
        .toSorted((a, b) => a.id.localeCompare(b.id)),
  });
}
