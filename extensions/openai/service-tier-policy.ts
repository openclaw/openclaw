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
  if (params.supportedServiceTiers !== undefined) {
    return { tiers: params.supportedServiceTiers, enforceDeclaredTiers: true };
  }
  const [blue, red] = OPENAI_DAYBREAK_MODEL_IDS;
  return params.modelId === blue
    ? { tiers: ["default", "priority"], enforceDeclaredTiers: false }
    : params.modelId === red
      ? { tiers: ["default"], enforceDeclaredTiers: false }
      : undefined;
}
