import type {
  ProviderModelProfileClassesContext,
  ProviderModelProfileExtraParamsContext,
} from "openclaw/plugin-sdk/provider-model-types";

const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";
const OPENAI_GPT5_CLASS = "openclaw:openai-gpt-5";

export function resolveModelProfileClasses(ctx: ProviderModelProfileClassesContext) {
  // Generation defaults have always used the bare, untrimmed selected id. The
  // shared prompt class also matches namespaced ids and must remain distinct.
  if (ctx.provider !== "openai" || !/^gpt-5(?:[.-]|$)/i.test(ctx.modelId)) {
    return undefined;
  }
  return [...ctx.classes.filter((value) => value !== GPT5_PROMPT_CLASS), OPENAI_GPT5_CLASS];
}

export function prepareModelProfileExtraParams(ctx: ProviderModelProfileExtraParamsContext) {
  const params = { ...ctx.extraParams };
  const entries = [
    ["parallel_tool_calls", "parallelToolCalls", ctx.defaults?.tools?.parallelCalls],
    ["text_verbosity", "textVerbosity", ctx.defaults?.generation?.verbosity],
  ] as const;
  for (const [canonical, alias, value] of entries) {
    if (value !== undefined && !Object.hasOwn(params, canonical) && !Object.hasOwn(params, alias)) {
      params[canonical] = value;
    }
  }
  return params;
}
