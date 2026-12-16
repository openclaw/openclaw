import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";

export const BASETEN_FLASH_MODEL_ID = "deepseek-ai/DeepSeek-V4.1-Flash";
const FLASH_CLASS = "openclaw:baseten-deepseek-v4-1-flash";

export function matchesBasetenFlashProfile(provider: string, modelId: string, backing: unknown) {
  return (
    provider === "baseten" &&
    modelId === BASETEN_FLASH_MODEL_ID &&
    (backing === undefined || backing === BASETEN_FLASH_MODEL_ID)
  );
}

export function resolveModelProfileClasses(
  ctx: ProviderModelProfileClassesContext,
): readonly string[] | undefined {
  if (
    ctx.task !== "chat" ||
    ctx.runtime !== "embedded" ||
    !matchesBasetenFlashProfile(ctx.provider, ctx.modelId, ctx.catalogCanonicalModelId)
  ) {
    return undefined;
  }
  return ctx.classes.includes(FLASH_CLASS) ? ctx.classes : [...ctx.classes, FLASH_CLASS];
}
