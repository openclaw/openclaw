import { classifyOpenAIBaseUrl } from "./base-url.js";
import { OPENAI_DAYBREAK_MODEL_IDS } from "./model-route-contract.js";

export function resolveOpenAIServiceTierPolicy(params: {
  modelId: string;
  api?: string;
  baseUrl?: string;
}): { tiers: string[]; rejectUltrafast: boolean } | undefined {
  if (params.api !== "openai-responses" || classifyOpenAIBaseUrl(params.baseUrl) !== "platform") {
    return undefined;
  }
  if (params.modelId === "gpt-6.3-astra") {
    return { tiers: ["default", "priority"], rejectUltrafast: true };
  }
  const [blue, red] = OPENAI_DAYBREAK_MODEL_IDS;
  return params.modelId === blue
    ? { tiers: ["default", "priority"], rejectUltrafast: false }
    : params.modelId === red
      ? { tiers: ["default"], rejectUltrafast: false }
      : undefined;
}
