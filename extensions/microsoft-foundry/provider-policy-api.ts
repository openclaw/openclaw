import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";
import { isGpt5ModelId } from "openclaw/plugin-sdk/provider-model-metadata";
export { supportsAzureHostedWebSearch as resolveNativeWebSearch } from "openclaw/plugin-sdk/provider-model-metadata";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";

export function resolveFoundryBackingModel(id: string, name?: string): string | undefined {
  // A configured name can be a display label. Manual setup also uses bare gpt-5
  // for the combined GPT and o-series option. Neither identifies a backing model.
  const backing = name?.trim().toLowerCase();
  return backing &&
    backing !== id &&
    backing !== "gpt-5" &&
    /^(?:gpt-\d|o[134](?=-|$)|claude-|deepseek-v4(?=-|$))[a-z0-9.-]*$/.test(backing)
    ? backing
    : undefined;
}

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
