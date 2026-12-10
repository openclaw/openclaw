import { isGpt5ModelId } from "./gpt5-prompt-overlay.js";

export const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";

/** Project the selected model identity into host classes without resolving another model. */
export function resolveModelProfileClasses(
  modelId: string | undefined,
  classes: readonly string[] | undefined,
): readonly string[] | undefined {
  return isGpt5ModelId(modelId) ? [...(classes ?? []), GPT5_PROMPT_CLASS] : classes;
}
