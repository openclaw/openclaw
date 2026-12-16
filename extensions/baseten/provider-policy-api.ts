import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";

export const BASETEN_FLASH_MODEL_ID = "deepseek-ai/DeepSeek-V4.1-Flash";
export const BASETEN_GLM_52_MODEL_IDS = ["zai-org/GLM-5.2", "zai-org/GLM-5.2-Fast"];
export const BASETEN_NEMOTRON_ID = "nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B";
const profileClasses = new Map<string, string>([
  [BASETEN_NEMOTRON_ID, "openclaw:baseten-binary-template"],
  [BASETEN_FLASH_MODEL_ID, "openclaw:baseten-deepseek-v4-1-flash"],
  ...BASETEN_GLM_52_MODEL_IDS.map((id) => [id, "openclaw:baseten-glm-5-2"] as const),
]);

// Transport accepts normalized names. Profile ownership requires the exact
// requested ID and cannot cross from a deployment or its sibling model.
export function basetenProfileClass(provider: string, modelId: string, backing: unknown) {
  return provider === "baseten" && (backing === undefined || backing === modelId)
    ? profileClasses.get(modelId)
    : undefined;
}

export function resolveModelProfileClasses(
  ctx: ProviderModelProfileClassesContext,
): readonly string[] | undefined {
  if (ctx.task !== "chat" || ctx.runtime !== "embedded") {
    return undefined;
  }
  const id = basetenProfileClass(ctx.provider, ctx.modelId, ctx.catalogCanonicalModelId);
  if (!id) {
    return undefined;
  }
  return ctx.classes.includes(id) ? ctx.classes : [...ctx.classes, id];
}
