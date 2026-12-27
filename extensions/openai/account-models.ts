import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { isOpenAISubscriptionOnlyRouteModelId } from "./model-route-contract.js";

export const OPENAI_UNKNOWN_MODEL_COST = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
} satisfies ModelDefinitionConfig["cost"];

const OPENAI_RESPONSES_UNSUPPORTED_MODEL_ID_PATTERN = /(?:^|-)search(?:-|$)/;
const OPENAI_UNLIKELY_ACCOUNT_MODEL_ID_PATTERN = /(?:^|-)(?:live|cyber|exp|alpha)(?:-|$)/;
export const OPENAI_PRE_GPT5_MODEL_ID_PATTERN = /^(?:ft:)?(?:gpt-3\.5|gpt-4|o[134])/;

export function hideUnlikelyOpenAIModel(model: ModelDefinitionConfig): ModelDefinitionConfig {
  return OPENAI_UNLIKELY_ACCOUNT_MODEL_ID_PATTERN.test(model.id)
    ? { ...model, inference: { chat: true, chatEvidence: "unlikely" } }
    : model;
}

export function buildOpenAIUncataloguedModel(id: string, baseUrl: string) {
  return {
    id,
    name: id,
    api: "openai-responses",
    baseUrl,
    reasoning: /^(?:gpt-(?:[5-9]|\d{2})|o\d)/.test(id),
    input: ["text"],
    cost: OPENAI_UNKNOWN_MODEL_COST,
    contextWindow: 128_000,
    maxTokens: 16_384,
  } satisfies ModelDefinitionConfig;
}

export function projectOpenAIAccountModels(params: {
  listedModels: readonly ModelDefinitionConfig[];
  catalogModels: readonly ModelDefinitionConfig[];
  baseUrl: string;
}): ModelDefinitionConfig[] {
  const catalogIds = new Set(params.catalogModels.map((model) => model.id));
  return params.listedModels.flatMap((model): ModelDefinitionConfig[] => {
    if (model.inference?.chat === false) {
      return [model];
    }
    if (OPENAI_PRE_GPT5_MODEL_ID_PATTERN.test(model.id)) {
      return [];
    }
    if (catalogIds.has(model.id)) {
      if (model.compat?.supportedReasoningEfforts !== undefined) {
        const { supportedReasoningEfforts: _catalogEfforts, ...compat } = model.compat;
        return [{ ...model, compat }];
      }
      return [model];
    }
    if (
      OPENAI_RESPONSES_UNSUPPORTED_MODEL_ID_PATTERN.test(model.id) ||
      isOpenAISubscriptionOnlyRouteModelId(model.id)
    ) {
      return [];
    }
    const uncatalogued = buildOpenAIUncataloguedModel(model.id, params.baseUrl);
    return [
      model.inference?.chatEvidence === "unlikely"
        ? { ...uncatalogued, inference: { chat: true, chatEvidence: "unlikely" } }
        : hideUnlikelyOpenAIModel(uncatalogued),
    ];
  });
}
