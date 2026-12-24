import { withTrustedEnvProxyGuardedFetchMode } from "openclaw/plugin-sdk/fetch-runtime";
import { resolveTimerTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  applySelectedLiveModelAudioDecision,
  buildLiveModelProviderConfig,
  buildOpenAICompatibleLiveModels,
  collectEligibleLiveModelCapabilities,
  readEligibleOpenAICompatibleLiveModelId,
  readLiveModelCatalogPositiveSafeIntegerField,
  readLiveModelCatalogStringField,
  resolveOpenAICompatibleModelDefaults,
} from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import {
  buildManifestModelProviderConfig,
  normalizeOpenRouterModelReasoning,
} from "openclaw/plugin-sdk/provider-catalog-shared";
import { resolveDefaultModelMaxTokens } from "openclaw/plugin-sdk/provider-model-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-types";
import { resolveEffortThinkingProfile } from "openclaw/plugin-sdk/provider-thinking-runtime";
import {
  fetchWithSsrFGuard,
  ssrfPolicyFromHttpBaseUrlAllowedHostname,
} from "openclaw/plugin-sdk/ssrf-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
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
  parameterCount?: unknown;
  owned_by?: string;
  name?: string;
  title?: string;
  display_name?: string;
  architecture?: {
    input_modalities?: string[];
  };
  inference?: {
    chat?: boolean;
    audioInput?: boolean;
  };
  reasoning?: unknown;
  supported_parameters?: string[];
  providers?: Array<{
    status?: string;
    context_length?: number;
    max_completion_tokens?: number;
    supports_tools?: boolean;
    supported_parameters?: string[];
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

function listedThinking(
  entry: HFModelEntry,
  defaults: NonNullable<ReturnType<typeof resolveOpenAICompatibleModelDefaults>>,
) {
  const profile = normalizeOpenRouterModelReasoning(entry.reasoning);
  const efforts = profile?.compat?.supportedReasoningEfforts;
  if (!profile || !efforts) {
    return { compat: defaults.compat, thinkingLevelMap: defaults.thinkingLevelMap };
  }
  const accepted = resolveEffortThinkingProfile(efforts);
  const levels = accepted?.levels
    .map(({ id }) => id)
    .filter((id) => id !== "off" || profile.thinkingLevelMap?.off !== null);
  const preferred = readLiveModelCatalogStringField(entry.reasoning, "default_effort");
  return {
    thinkingLevelMap: profile.thinkingLevelMap,
    compat: {
      ...defaults.compat,
      ...profile.compat,
      thinkingLevels: levels,
      defaultThinkingLevel:
        levels?.find((level) => level === preferred) ?? accepted?.defaultLevel ?? undefined,
    },
  };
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
      const eligibleCapabilities = collectEligibleLiveModelCapabilities(rows, (row) =>
        readLiveModelCatalogStringField(row, "id"),
      );
      const ambiguousSizes = new Set<string>();
      for (const row of rows) {
        const id = readLiveModelCatalogStringField(row, "id");
        if (!id || !isRecord(row)) {
          continue;
        }
        const winner = eligibleCapabilities.get(id);
        if (
          !winner ||
          winner.representative === row ||
          !readEligibleOpenAICompatibleLiveModelId(row)
        ) {
          continue;
        }
        if (
          readLiveModelCatalogPositiveSafeIntegerField(winner.representative, "parameterCount") !==
          readLiveModelCatalogPositiveSafeIntegerField(row, "parameterCount")
        ) {
          ambiguousSizes.add(id);
        }
      }
      const selected = new Map<string, HFModelEntry>();
      for (const [id, { representative, audioDecision }] of eligibleCapabilities) {
        const entry = representative as HFModelEntry;
        selected.set(
          id,
          applySelectedLiveModelAudioDecision(
            ambiguousSizes.has(id) ? { ...entry, parameterCount: undefined } : entry,
            audioDecision,
          ),
        );
      }
      // Only bundled IDs have trusted defaults. Classify the selected listing
      // together so a named chat type is evidence for its siblings.
      const classified = buildOpenAICompatibleLiveModels([...selected.values()], fallback);
      const byId = new Map(classified.map((model) => [model.id, model]));
      const models: ModelDefinitionConfig[] = [];
      for (const [id, entry] of selected) {
        const evidence = byId.get(id);
        if (!evidence) {
          continue;
        }
        const modalities = entry?.architecture?.input_modalities;
        const providers = Array.isArray(entry?.providers)
          ? entry.providers.filter((provider) => provider?.status !== "error")
          : [];
        const servedContextWindow = routeLimit(providers, "context_length");
        const maxCompletionTokens = routeLimit(providers, "max_completion_tokens");
        const defaults =
          evidence.inference?.chat === false ? undefined : resolveOpenAICompatibleModelDefaults(id);
        const reasoning = defaults
          ? evidence.reasoning &&
            entry.reasoning !== null &&
            !providers.some(
              (provider) =>
                Array.isArray(provider?.supported_parameters) &&
                !provider.supported_parameters.includes("reasoning_effort"),
            )
          : entry.reasoning !== undefined && entry.reasoning !== null;
        const bundledModel = catalogById.get(id);
        // The listing can narrow bundled capabilities, never widen them.
        const listed =
          bundledModel &&
          buildOpenAICompatibleLiveModels([entry], fallback, undefined, undefined, "account")[0];
        const imageDenied =
          listed?.input.includes("image") === false ||
          (Array.isArray(modalities) && !modalities.includes("image"));
        const reasoningDenied =
          listed?.reasoning === false ||
          entry.reasoning === null ||
          (Array.isArray(entry.supported_parameters) &&
            !entry.supported_parameters.some((name) =>
              ["reasoning", "include_reasoning", "reasoning_effort"].includes(name),
            ));
        const staticModel = bundledModel && {
          ...bundledModel,
          reasoning: bundledModel.reasoning && !reasoningDenied,
          input: bundledModel.input.filter((input) => input !== "image" || !imageDenied),
        };
        const advertisedAudio = evidence.input.includes("audio");
        const model: ModelDefinitionConfig = staticModel
          ? advertisedAudio && !staticModel.input.includes("audio")
            ? { ...staticModel, input: [...staticModel.input, "audio"] }
            : staticModel
          : {
              id,
              name: displayNameFromApiEntry(entry),
              reasoning,
              ...(reasoning && defaults ? listedThinking(entry, defaults) : {}),
              input: defaults
                ? evidence.input
                : [
                    "text",
                    ...(Array.isArray(modalities) && modalities.includes("image")
                      ? (["image"] as const)
                      : []),
                    ...(advertisedAudio ? (["audio"] as const) : []),
                  ],
              cost: HUGGINGFACE_DEFAULT_COST,
              contextWindow: HUGGINGFACE_DEFAULT_CONTEXT_WINDOW,
              maxTokens: resolveDefaultModelMaxTokens(
                servedContextWindow ?? HUGGINGFACE_DEFAULT_CONTEXT_WINDOW,
              ),
            };
        const contextWindow =
          servedContextWindow ?? model.contextWindow ?? HUGGINGFACE_DEFAULT_CONTEXT_WINDOW;
        models.push({
          ...model,
          ...(evidence.inference ? { inference: evidence.inference } : {}),
          ...(evidence.parameterCount !== undefined
            ? { parameterCount: evidence.parameterCount }
            : {}),
          contextWindow,
          maxTokens: Math.min(model.maxTokens, contextWindow, maxCompletionTokens ?? contextWindow),
          ...(providers.some((provider) => provider?.supports_tools === false)
            ? { compat: { ...model.compat, supportsTools: false } }
            : {}),
        });
      }
      return models;
    },
  });
  return providerConfig.models;
}
