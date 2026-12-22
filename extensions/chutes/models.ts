import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import {
  buildLiveModelProviderConfig,
  readEligibleOpenAICompatibleLiveModelId,
  readLiveModelAudioInputDecision,
  readLiveModelChatCapability,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { buildManifestModelProviderConfig } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import {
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
      const byId = new Map<string, ModelDefinitionConfig>();
      for (const row of rows) {
        if (!row || typeof row !== "object" || Array.isArray(row)) {
          continue;
        }
        const entry = row as ChutesModelEntry;
        const id = normalizeOptionalString(entry.id) ?? "";
        if (!id) {
          continue;
        }
        const eligible = readEligibleOpenAICompatibleLiveModelId(entry) !== undefined;
        const chat = readLiveModelChatCapability(entry);
        const audioDecision = eligible ? readLiveModelAudioInputDecision(entry) : undefined;
        const existing = byId.get(id);
        if (existing) {
          if (existing.inference?.chat !== false && chat !== false && eligible) {
            if (audioDecision === false && existing.inference?.audioInput !== false) {
              const input = existing.input.filter((modality) => modality !== "audio");
              byId.set(id, {
                ...existing,
                input: input.length > 0 ? input : ["text"],
                inference: { ...existing.inference, chat: true, audioInput: false },
              });
            } else if (
              audioDecision === true &&
              existing.inference?.audioInput !== false &&
              !existing.input.includes("audio")
            ) {
              byId.set(id, { ...existing, input: [...existing.input, "audio"] });
            }
          }
          continue;
        }
        const inference =
          chat === false
            ? { chat: false }
            : audioDecision === false
              ? { chat: true, audioInput: false }
              : undefined;
        byId.set(id, {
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
      return [...byId.values()];
    },
  });
  return provider.models;
}
