import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import {
  buildLiveModelProviderConfig,
  collectEligibleLiveModelCapabilities,
  readEligibleOpenAICompatibleLiveModelId,
  readLiveModelChatCapability,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  asPositiveSafeInteger,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import manifest from "./openclaw.plugin.json" with { type: "json" };
import { normalizeChutesModelPricing } from "./pricing-api.js";

const CHUTES_MANIFEST_CATALOG = manifest.modelCatalog.providers.chutes;

export const CHUTES_BASE_URL = CHUTES_MANIFEST_CATALOG.baseUrl;

const CHUTES_DEFAULT_CONTEXT_WINDOW = 128000;
const CHUTES_DEFAULT_MAX_TOKENS = 4096;

function decorateChutesModelDefinition(model: ModelDefinitionConfig): ModelDefinitionConfig {
  return {
    ...model,
    compat: {
      ...model.compat,
      supportsUsageInStreaming: false,
    },
  };
}

export const CHUTES_MODEL_CATALOG: ModelDefinitionConfig[] = buildManifestModelProviderConfig({
  providerId: "chutes",
  catalog: CHUTES_MANIFEST_CATALOG,
}).models.map(decorateChutesModelDefinition);

interface ChutesModelEntry {
  id: string;
  name?: string;
  supported_features?: string[];
  input_modalities?: string[];
  context_length?: number;
  max_model_len?: number;
  max_output_length?: number;
  pricing?: unknown;
  [key: string]: unknown;
}

const CACHE_TTL = 5 * 60 * 1000;

export async function discoverChutesModels(
  accessToken?: string,
  options: { discoveryMode?: "strict" } = {},
): Promise<ModelDefinitionConfig[]> {
  const provider = await buildLiveModelProviderConfig({
    ...options,
    providerId: "chutes",
    endpoint: `${CHUTES_BASE_URL}/models`,
    providerConfig: { baseUrl: CHUTES_BASE_URL, api: "openai-completions" },
    models: CHUTES_MODEL_CATALOG,
    discoveryApiKey: normalizeOptionalString(accessToken),
    timeoutMs: 10_000,
    ttlMs: CACHE_TTL,
    policy: ssrfPolicyFromHttpBaseUrlAllowedHostname(CHUTES_BASE_URL),
    auditContext: "chutes-model-discovery",
    fetchGuard: (params) => fetchWithSsrFGuard(withTrustedEnvProxyGuardedFetchMode(params)),
    fallbackToAnonymousOnUnauthorized: true,
    projectRows: (rows): ModelDefinitionConfig[] => {
      const eligibleCapabilities = collectEligibleLiveModelCapabilities(rows, (row) => {
        const record = asOptionalRecord(row);
        return record ? readEligibleOpenAICompatibleLiveModelId(record) : undefined;
      });
      const seen = new Set<string>();
      const models: ModelDefinitionConfig[] = [];
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          continue;
        }
        const entry = row as ChutesModelEntry;
        const id = readEligibleOpenAICompatibleLiveModelId(entry);
        if (!id || seen.has(id)) {
          continue;
        }
        seen.add(id);
        const eligible = eligibleCapabilities.get(id);
        const chat = eligible ? eligible.chat : readLiveModelChatCapability(entry);
        const audioDecision = eligible?.audioDecision;
        const inference =
          chat === false
            ? { chat: false }
            : audioDecision === false
              ? { chat: true, audioInput: false }
              : undefined;
        models.push({
          id,
          name: id,
          ...(inference ? { inference } : {}),
          reasoning: entry.supported_features?.includes("reasoning") === true,
          input: [
            "text",
            ...(entry.input_modalities?.includes("image") ? (["image"] as const) : []),
            ...(chat !== false && audioDecision === true ? (["audio"] as const) : []),
          ],
          cost: normalizeChutesModelPricing(entry.pricing) ?? {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
          },
          contextWindow:
            asPositiveSafeInteger(entry.context_length) ??
            asPositiveSafeInteger(entry.max_model_len) ??
            CHUTES_DEFAULT_CONTEXT_WINDOW,
          maxTokens: asPositiveSafeInteger(entry.max_output_length) ?? CHUTES_DEFAULT_MAX_TOKENS,
          compat: { supportsUsageInStreaming: false },
        });
      }
      return models;
    },
  });
  return provider.models;
}
