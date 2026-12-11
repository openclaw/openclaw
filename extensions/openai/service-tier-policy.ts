import { classifyOpenAIBaseUrl } from "./base-url.js";
import { OPENAI_DAYBREAK_MODEL_IDS } from "./model-route-contract.js";

export function resolveOpenAIServiceTierPolicy(params: {
  modelId: string;
  supportedServiceTiers?: readonly string[];
  api?: string;
  baseUrl?: string;
}): { tiers: readonly string[]; enforceDeclaredTiers: boolean } | undefined {
  if (params.api !== "openai-responses" || classifyOpenAIBaseUrl(params.baseUrl) !== "platform") {
    return undefined;
  }
  const [blue, red] = OPENAI_DAYBREAK_MODEL_IDS;
  if (params.modelId === blue || params.modelId === red) {
    return {
      tiers: params.modelId === blue ? ["default", "priority"] : ["default"],
      enforceDeclaredTiers: false,
    };
  }
  return params.supportedServiceTiers === undefined
    ? undefined
    : { tiers: params.supportedServiceTiers, enforceDeclaredTiers: true };
}
