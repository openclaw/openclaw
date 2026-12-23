import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  isGpt5ModelId,
  resolveFoundryBackingModel,
} from "openclaw/plugin-sdk/provider-model-metadata";
export {
  resolveFoundryBackingModel,
  supportsAzureHostedWebSearch as resolveNativeWebSearch,
} from "openclaw/plugin-sdk/provider-model-metadata";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";

export function resolveModelProfileClasses(ctx: ProviderModelProfileClassesContext) {
  if (ctx.provider !== "microsoft-foundry" || ctx.runtime !== "embedded") {
    return undefined;
  }
  const backing = resolveFoundryBackingModel(ctx.modelId, ctx.catalogCanonicalModelId);
  if (!backing) {
    return undefined;
  }
  const gpt5 = isGpt5ModelId(backing);
  if (gpt5 === ctx.classes.includes(GPT5_PROMPT_CLASS)) {
    return undefined;
  }
  return gpt5
    ? [...ctx.classes, GPT5_PROMPT_CLASS]
    : ctx.classes.filter((name) => name !== GPT5_PROMPT_CLASS);
}
