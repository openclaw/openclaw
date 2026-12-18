import type { ProviderWrapStreamFnContext } from "openclaw/plugin-sdk/plugin-entry";
import { createDeepSeekV4OpenAICompatibleThinkingWrapper } from "openclaw/plugin-sdk/provider-stream-shared";
import { isDeepSeekApiUrl } from "./model-credential.js";
import { DEEPSEEK_MODEL_CATALOG } from "./models.js";

const v4Pro = DEEPSEEK_MODEL_CATALOG.find(({ id }) => id === "deepseek-v4-pro");

function resolveDeepSeekEffort(level: string | undefined) {
  if (level === "minimal" || level === "low") {
    return "low";
  }
  return level === "max" ? "max" : "high";
}

export function createDeepSeekV4ThinkingWrapper(ctx: ProviderWrapStreamFnContext) {
  return createDeepSeekV4OpenAICompatibleThinkingWrapper({
    baseStreamFn: ctx.streamFn,
    thinkingLevel:
      ctx.thinkingLevel ??
      ((model) => {
        if (
          ctx.provider !== "deepseek" ||
          ctx.modelId !== v4Pro?.id ||
          model.id !== ctx.modelId ||
          (ctx.sourceApi !== undefined && ctx.sourceApi !== "openai-completions") ||
          model.api !== "openai-completions" ||
          !isDeepSeekApiUrl(model.baseUrl)
        ) {
          return undefined;
        }
        const level = v4Pro.compat?.defaultThinkingLevel;
        return level === "off" ? level : resolveDeepSeekEffort(level);
      }),
    shouldPatchModel: (model) => model.provider === "deepseek" && model.reasoning,
    resolveReasoningEffort: resolveDeepSeekEffort,
  });
}
