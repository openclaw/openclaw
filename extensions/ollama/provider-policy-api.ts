import {
  findNormalizedProviderValue,
  isCloudModelRef,
  normalizeProviderId,
} from "openclaw/plugin-sdk/model-ref-parse";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderNormalizeResolvedModelContext,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import type {
  ModelProviderConfig,
  ProviderToolSearchPolicyContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { OLLAMA_CLOUD_THINKING_DEFAULT_THINKING_LEVELS } from "./model-profiles/cloud-thinking.generated.js";
import {
  OLLAMA_CLOUD_PROVIDER_ID,
  OLLAMA_CLOUD_BASE_URL,
  isOllamaCloudOrigin,
  isHostedOllamaCloud,
  OLLAMA_DEFAULT_BASE_URL,
  resolveOllamaCloudDefaultModel,
  resolveOllamaOutputBudget,
} from "./src/defaults.js";
import { supportsOllamaCloudFullThinkingEffort } from "./src/model-reasoning.js";
import { readProviderBaseUrl, resolveOllamaBaseUrlForRun } from "./src/provider-base-url.js";

export { getOllamaLatestDedupeKey } from "./src/model-id.js";

type OllamaProviderConfigDraft = Partial<ModelProviderConfig>;

function isHostedRoute({
  provider,
  modelId,
  baseUrl,
}: {
  provider: string;
  modelId: string;
  baseUrl?: string;
}): boolean {
  return (
    normalizeProviderId(provider) === OLLAMA_CLOUD_PROVIDER_ID ||
    isCloudModelRef(modelId) ||
    isOllamaCloudOrigin(baseUrl)
  );
}

export function normalizeResolvedModel({
  provider,
  model,
  config,
}: ProviderNormalizeResolvedModelContext) {
  const baseUrl = resolveOllamaBaseUrlForRun({
    modelBaseUrl: model.baseUrl,
    providerBaseUrl: readProviderBaseUrl(
      findNormalizedProviderValue(config?.models?.providers, provider),
    ),
  });
  if (model.api === "openai-completions") {
    // The compatible transport sends to the resolved model URL, even when
    // the provider's native endpoint points elsewhere.
    if (
      normalizeProviderId(provider) !== "ollama" ||
      isCloudModelRef(model.id) ||
      isHostedOllamaCloud(model.baseUrl?.trim() || baseUrl)
    ) {
      return undefined;
    }
    // Ollama's chat endpoint reads max_tokens. Omitting reasoning_effort
    // leaves thinking enabled on models that default to it.
    const { compat } = model;
    const mapOff =
      model.reasoning &&
      model.thinkingLevelMap?.off === undefined &&
      compat?.supportsReasoningEffort !== false &&
      compat?.supportedReasoningEfforts === undefined &&
      compat?.reasoningEffortMap === undefined &&
      (compat?.thinkingFormat ?? "openai") === "openai";
    return {
      ...model,
      compat: {
        ...compat,
        maxTokensField: compat?.maxTokensField ?? ("max_tokens" as const),
        ...(mapOff ? { reasoningEffortMap: { off: "none", none: "none" } } : {}),
      },
    };
  }
  if (model.api !== "ollama" || isHostedRoute({ provider, modelId: model.id, baseUrl })) {
    return undefined;
  }
  return { ...model, compactionThinkingDefault: "off" as const };
}

export function resolveToolSearchMode({
  provider,
  modelId,
  baseUrl,
}: ProviderToolSearchPolicyContext): "tools" | false {
  return isHostedRoute({ provider, modelId, baseUrl }) ? false : "tools";
}

const OLLAMA_REASONING_THINKING_PROFILE = {
  levels: [{ id: "off" }, { id: "low" }, { id: "medium" }, { id: "high" }, { id: "max" }],
  defaultLevel: "off",
} satisfies ProviderThinkingProfile;

const OLLAMA_NON_REASONING_THINKING_PROFILE = {
  levels: [{ id: "off" }],
  defaultLevel: "off",
} satisfies ProviderThinkingProfile;

export function normalizeConfig({
  provider,
  providerConfig,
}: {
  provider: string;
  providerConfig: OllamaProviderConfigDraft;
}): OllamaProviderConfigDraft {
  const normalizedProviderId = provider.trim().toLowerCase();
  if (normalizedProviderId !== "ollama" && normalizedProviderId !== OLLAMA_CLOUD_PROVIDER_ID) {
    return providerConfig;
  }
  const baseUrl = providerConfig.baseUrl?.trim()
    ? providerConfig.baseUrl
    : normalizedProviderId === OLLAMA_CLOUD_PROVIDER_ID
      ? OLLAMA_CLOUD_BASE_URL
      : OLLAMA_DEFAULT_BASE_URL;
  const models: ModelProviderConfig["models"] = [];
  for (const model of providerConfig.models ?? []) {
    const cloudModel = resolveOllamaCloudDefaultModel(model.id);
    const remote =
      isHostedOllamaCloud(baseUrl) || normalizedProviderId === OLLAMA_CLOUD_PROVIDER_ID;
    if (
      model.maxTokens !== undefined ||
      (model.contextWindow === undefined && !cloudModel) ||
      (!remote && !isCloudModelRef(model.id) && !cloudModel)
    ) {
      models.push(model);
      continue;
    }
    const maxTokens =
      providerConfig.maxTokens ?? resolveOllamaOutputBudget({ modelId: model.id, remote });
    models.push(maxTokens === undefined ? model : { ...model, maxTokens });
  }
  return { ...providerConfig, baseUrl, models };
}

export function resolveThinkingProfile({
  modelId,
  provider,
  reasoning,
  api,
  thinkingLevelMap,
  agentRuntime,
  modelProfileDefaultThinkingLevel,
  params,
}: ProviderDefaultThinkingPolicyContext): ProviderThinkingProfile {
  const isCloudRoute =
    normalizeProviderId(provider) === OLLAMA_CLOUD_PROVIDER_ID || isCloudModelRef(modelId);
  const supportsThinking =
    reasoning === true ||
    (reasoning === undefined && isCloudRoute && supportsOllamaCloudFullThinkingEffort(modelId));
  if (!supportsThinking) {
    return OLLAMA_NON_REASONING_THINKING_PROFILE;
  }
  // Only the declared Cloud models own these defaults. Local discovery can
  // expose the same names with a different engine or backing model.
  const bound =
    provider === OLLAMA_CLOUD_PROVIDER_ID &&
    reasoning === true &&
    (!api || api === "ollama") &&
    (!agentRuntime || agentRuntime === "openclaw") &&
    (params?.canonicalModelId === undefined || params.canonicalModelId === modelId)
      ? OLLAMA_CLOUD_THINKING_DEFAULT_THINKING_LEVELS.get(modelId)
      : undefined;
  const requested =
    bound &&
    OLLAMA_REASONING_THINKING_PROFILE.levels.find(
      ({ id }) => id === modelProfileDefaultThinkingLevel,
    )?.id;
  const profile =
    bound === undefined
      ? OLLAMA_REASONING_THINKING_PROFILE
      : {
          ...OLLAMA_REASONING_THINKING_PROFILE,
          defaultLevel: bound,
          ...(requested && thinkingLevelMap?.[requested] !== null
            ? { requestedDefaultLevel: requested }
            : {}),
        };
  if ((!api || api === "ollama") && thinkingLevelMap) {
    return {
      ...profile,
      levels: [
        { id: "off" },
        ...(thinkingLevelMap.minimal === "minimal" ? [{ id: "minimal" as const }] : []),
        { id: "low" },
        { id: "medium" },
        { id: "high" },
        ...(thinkingLevelMap.xhigh === "xhigh" ? [{ id: "xhigh" as const }] : []),
        { id: "max" },
      ],
    };
  }
  return profile;
}
