import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  buildLiveModelProviderConfig,
  buildOpenAICompatibleLiveModels,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import { resolveDefaultModelMaxTokens } from "openclaw/plugin-sdk/provider-model-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-types";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const HUGGINGFACE_MANIFEST_CATALOG = manifest.modelCatalog.providers.huggingface;
export const HUGGINGFACE_BASE_URL = HUGGINGFACE_MANIFEST_CATALOG.baseUrl;
const HUGGINGFACE_DISCOVERY_TIMEOUT_MS = 30_000;

const HUGGINGFACE_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
};

const HUGGINGFACE_DEFAULT_CONTEXT_WINDOW = 131072;

type HFModelEntry = {
  id: string;
  owned_by?: string;
  name?: string;
  title?: string;
  display_name?: string;
  architecture?: {
    input_modalities?: string[];
  };
  reasoning?: unknown;
  providers?: Array<{
    status?: string;
    context_length?: number;
    max_completion_tokens?: number;
    supports_tools?: boolean;
  }>;
};

export const HUGGINGFACE_MODEL_CATALOG: ModelDefinitionConfig[] = buildManifestModelProviderConfig({
  providerId: "huggingface",
  catalog: HUGGINGFACE_MANIFEST_CATALOG,
}).models;

// The router can choose any available provider. A larger limit on a
// different route must not raise the budget for this model.
function routeLimit(routes: readonly unknown[], key: "context_length" | "max_completion_tokens") {
  let limit: number | undefined;
  for (const route of routes) {
    const value = readLiveModelCatalogPositiveSafeIntegerField(route, key);
    if (value !== undefined && (limit === undefined || value < limit)) {
      limit = value;
    }
  }
  return limit;
}

function displayNameFromApiEntry(entry: HFModelEntry): string {
  const fromApi = readLiveModelCatalogStringField(entry, ["name", "title", "display_name"]);
  if (fromApi) {
    return fromApi;
  }
  const base = entry.id.split("/").pop() ?? entry.id;
  const owner = readLiveModelCatalogStringField(entry, "owned_by");
  if (owner) {
    return `${owner}/${base}`;
  }
  return base.replace(/-/g, " ").replace(/\b(\w)/g, (c) => c.toUpperCase());
}

export async function discoverHuggingfaceModels(
  apiKey: string,
  timeoutMs = HUGGINGFACE_DISCOVERY_TIMEOUT_MS,
  options: { discoveryMode?: "strict" } = {},
): Promise<ModelDefinitionConfig[]> {
  const trimmedKey = apiKey?.trim();
  if (!trimmedKey) {
    return HUGGINGFACE_MODEL_CATALOG;
  }

  const requestTimeoutMs = resolveTimerTimeoutMs(timeoutMs, HUGGINGFACE_DISCOVERY_TIMEOUT_MS);
  const providerConfig = await buildLiveModelProviderConfig({
    ...options,
    providerId: "huggingface",
    endpoint: `${HUGGINGFACE_BASE_URL}/models`,
    providerConfig: { baseUrl: HUGGINGFACE_BASE_URL, api: "openai-completions" },
    models: HUGGINGFACE_MODEL_CATALOG,
    discoveryApiKey: trimmedKey,
    timeoutMs: requestTimeoutMs,
    ttlMs: 0,
    readRows(body): readonly unknown[] {
      const data = (body as { data?: unknown } | undefined)?.data;
      if (!Array.isArray(data)) {
        throw new Error("Hugging Face model discovery response must contain a data array");
      }
      return data;
    },
    buildRequestHeaders: () => ({
      Authorization: `Bearer ${trimmedKey}`,
      "Content-Type": "application/json",
    }),
    policy: ssrfPolicyFromHttpBaseUrlAllowedHostname(HUGGINGFACE_BASE_URL),
    auditContext: "huggingface-model-discovery",
    fetchGuard: (params) => fetchWithSsrFGuard(withTrustedEnvProxyGuardedFetchMode(params)),
    projectRows(rows, fallback): ModelDefinitionConfig[] {
      const catalogById = new Map(
        HUGGINGFACE_MODEL_CATALOG.map((model) => [model.id, model] as const),
      );
      const seen = new Set<string>();
      const models: ModelDefinitionConfig[] = [];
      for (const row of rows) {
        const entry = row as HFModelEntry | undefined;
        const id = typeof entry?.id === "string" ? entry.id.trim() : "";
        if (!entry || !id || seen.has(id)) {
          continue;
        }
        const modalities = entry?.architecture?.input_modalities;
        const providers = Array.isArray(entry?.providers)
          ? entry.providers.filter((provider) => provider?.status !== "error")
          : [];
        const servedContextWindow = routeLimit(providers, "context_length");
        const maxCompletionTokens = routeLimit(providers, "max_completion_tokens");
        const model: ModelDefinitionConfig = catalogById.get(id) ?? {
          id,
          name: displayNameFromApiEntry(entry),
          reasoning: entry.reasoning !== undefined && entry.reasoning !== null,
          input:
            Array.isArray(modalities) && modalities.includes("image")
              ? ["text", "image"]
              : ["text"],
          cost: HUGGINGFACE_DEFAULT_COST,
          contextWindow: HUGGINGFACE_DEFAULT_CONTEXT_WINDOW,
          maxTokens: resolveDefaultModelMaxTokens(
            servedContextWindow ?? HUGGINGFACE_DEFAULT_CONTEXT_WINDOW,
          ),
        };
        // Use this row's exact HF metadata as the seed. A non-text output
        // still rules out chat, even for a bundled model with text inputs.
        const [classified] = buildOpenAICompatibleLiveModels([entry], {
          ...fallback,
          models: [model],
        });
        if (!classified) {
          continue;
        }
        seen.add(id);
        const contextWindow =
          servedContextWindow ?? classified.contextWindow ?? HUGGINGFACE_DEFAULT_CONTEXT_WINDOW;
        models.push({
          ...classified,
          contextWindow,
          maxTokens: Math.min(
            classified.maxTokens,
            contextWindow,
            maxCompletionTokens ?? contextWindow,
          ),
          ...(providers.some((provider) => provider?.supports_tools === false)
            ? { compat: { ...classified.compat, supportsTools: false } }
            : {}),
        });
      }
      return models;
    },
  });
  return providerConfig.models;
}
