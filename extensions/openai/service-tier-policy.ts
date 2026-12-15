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
  const aliasTiers =
    params.modelId === blue
      ? ["default", "priority"]
      : params.modelId === red
        ? ["default"]
        : undefined;
  const declared = params.supportedServiceTiers;
  if (declared !== undefined) {
    return {
      tiers: aliasTiers ? declared.filter((tier) => aliasTiers.includes(tier)) : declared,
      enforceDeclaredTiers: true,
    };
  }
  return aliasTiers ? { tiers: aliasTiers, enforceDeclaredTiers: false } : undefined;
}
