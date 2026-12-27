import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import { parseStrictFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import {
  buildLiveModelProviderConfig,
  type LiveModelCatalogFetchGuard,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { markProviderModelOutputLimitDefault } from "openclaw/plugin-sdk/provider-catalog-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { fetchWithSsrFGuard } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalObjectRecord,
  asPositiveSafeInteger,
  isRecord,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveVendorModelRow } from "openclaw/plugin-sdk/vendor-model-row-runtime";

export const VERCEL_AI_GATEWAY_PROVIDER_ID = "vercel-ai-gateway";
export const VERCEL_AI_GATEWAY_BASE_URL = "https://ai-gateway.vercel.sh";
export const VERCEL_AI_GATEWAY_DEFAULT_CONTEXT_WINDOW = 200_000;
export const VERCEL_AI_GATEWAY_DEFAULT_MAX_TOKENS = 128_000;
export const VERCEL_AI_GATEWAY_DEFAULT_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} as const;

export const vercelAiGatewayFetchGuard: LiveModelCatalogFetchGuard = (params) =>
  fetchWithSsrFGuard(withTrustedEnvProxyGuardedFetchMode(params));

const VERCEL_AI_GATEWAY_DISCOVERY_CACHE_TTL_MS = 60_000;
const VERCEL_AI_GATEWAY_DISCOVERY_TIMEOUT_MS = 5000;

type StaticVercelGatewayModel = Omit<ModelDefinitionConfig, "cost"> & {
  cost?: Partial<ModelDefinitionConfig["cost"]>;
};

const STATIC_VERCEL_AI_GATEWAY_MODEL_CATALOG: readonly StaticVercelGatewayModel[] = [
  {
    id: "anthropic/claude-opus-4.6",
    name: "Claude Opus 4.6",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    cost: {
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6.25,
    },
  },
  {
    id: "openai/gpt-5.4",
    name: "GPT 5.4",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200_000,
    maxTokens: 128_000,
    cost: {
      input: 2.5,
      output: 15,
      cacheRead: 0.25,
    },
  },
  {
    id: "openai/gpt-5.4-pro",
    name: "GPT 5.4 Pro",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200_000,
    maxTokens: 128_000,
    cost: {
      input: 30,
      output: 180,
      cacheRead: 0,
    },
  },
  {
    id: "moonshotai/kimi-k2.6",
    name: "Kimi K2.6",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 262_144,
    maxTokens: 262_144,
    cost: {
      input: 0.95,
      output: 4,
      cacheRead: 0.16,
    },
  },
] as const;

function toPerMillionCost(value: unknown): number {
  const price = (parseStrictFiniteNumber(value) ?? 0) * 1_000_000;
  return Number.isFinite(price) && price >= 0 ? price : 0;
}

function buildStaticModelDefinition(model: StaticVercelGatewayModel): ModelDefinitionConfig {
  return {
    ...model,
    cost: {
      ...VERCEL_AI_GATEWAY_DEFAULT_COST,
      ...model.cost,
    },
  };
}

function getStaticFallbackModel(id: string): ModelDefinitionConfig | undefined {
  const fallback = STATIC_VERCEL_AI_GATEWAY_MODEL_CATALOG.find((model) => model.id === id);
  return fallback ? buildStaticModelDefinition(fallback) : undefined;
}

export function resolveVercelAiGatewayDynamicModel(modelId: string) {
  const known = getStaticFallbackModel(modelId);
  return known
    ? { ...known, maxTokensSource: "discovered" as const }
    : {
        id: modelId,
        name: modelId,
        reasoning: false,
        input: ["text"],
        contextWindow: VERCEL_AI_GATEWAY_DEFAULT_CONTEXT_WINDOW,
        maxTokens: VERCEL_AI_GATEWAY_DEFAULT_MAX_TOKENS,
        cost: VERCEL_AI_GATEWAY_DEFAULT_COST,
      };
}

export function getStaticVercelAiGatewayModelCatalog(): ModelDefinitionConfig[] {
  return STATIC_VERCEL_AI_GATEWAY_MODEL_CATALOG.map(buildStaticModelDefinition);
}

function buildDiscoveredModelDefinition(value: unknown): ModelDefinitionConfig | null {
  if (!isRecord(value)) {
    throw new Error("Vercel AI Gateway model list: malformed JSON response");
  }
  const model = value;
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (!id || (model.type !== undefined && model.type !== "language")) {
    return null;
  }

  const fallback = getStaticFallbackModel(id);
  const contextWindow =
    asPositiveSafeInteger(model.context_window) ??
    fallback?.contextWindow ??
    VERCEL_AI_GATEWAY_DEFAULT_CONTEXT_WINDOW;
  const declaredMaxTokens = asPositiveSafeInteger(model.max_tokens) ?? fallback?.maxTokens;
  const maxTokens = declaredMaxTokens ?? VERCEL_AI_GATEWAY_DEFAULT_MAX_TOKENS;
  const pricing = asOptionalObjectRecord(model.pricing);
  const normalizedCost = {
    input: toPerMillionCost(pricing?.input),
    output: toPerMillionCost(pricing?.output),
    cacheRead: toPerMillionCost(pricing?.input_cache_read),
    cacheWrite: toPerMillionCost(pricing?.input_cache_write),
  };
  const tags = Array.isArray(model.tags) ? model.tags : undefined;
  const vendorRow = tags
    ? undefined
    : resolveVendorModelRow({ provider: VERCEL_AI_GATEWAY_PROVIDER_ID, modelId: id });

  const discovered: ModelDefinitionConfig = {
    id,
    name: (typeof model.name === "string" ? model.name.trim() : "") || fallback?.name || id,
    reasoning: tags?.includes("reasoning")
      ? true
      : (fallback?.reasoning ?? vendorRow?.reasoning ?? false),
    input: tags
      ? tags.includes("vision")
        ? ["text", "image"]
        : ["text"]
      : (fallback?.input ?? (vendorRow?.input.includes("image") ? ["text", "image"] : ["text"])),
    contextWindow,
    maxTokens,
    cost:
      normalizedCost.input > 0 ||
      normalizedCost.output > 0 ||
      normalizedCost.cacheRead > 0 ||
      normalizedCost.cacheWrite > 0
        ? normalizedCost
        : (fallback?.cost ?? VERCEL_AI_GATEWAY_DEFAULT_COST),
  };
  return declaredMaxTokens === undefined
    ? markProviderModelOutputLimitDefault(discovered)
    : discovered;
}

export async function discoverVercelAiGatewayModels(
  options: { discoveryMode?: "strict"; discoveryApiKey?: string } = {},
): Promise<ModelDefinitionConfig[]> {
  const provider = await buildLiveModelProviderConfig({
    ...options,
    providerId: VERCEL_AI_GATEWAY_PROVIDER_ID,
    endpoint: `${VERCEL_AI_GATEWAY_BASE_URL}/v1/models`,
    providerConfig: {
      baseUrl: VERCEL_AI_GATEWAY_BASE_URL,
      api: "anthropic-messages",
    },
    models: getStaticVercelAiGatewayModelCatalog(),
    timeoutMs: VERCEL_AI_GATEWAY_DISCOVERY_TIMEOUT_MS,
    ttlMs: VERCEL_AI_GATEWAY_DISCOVERY_CACHE_TTL_MS,
    auditContext: "vercel-ai-gateway.models",
    fetchGuard: vercelAiGatewayFetchGuard,
    projectRows: (rows) =>
      rows
        .map(buildDiscoveredModelDefinition)
        .filter((entry): entry is ModelDefinitionConfig => entry !== null),
  });
  return provider.models;
}
