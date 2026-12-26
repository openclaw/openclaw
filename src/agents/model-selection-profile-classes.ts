import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

const GPT5_MODEL_ID_PATTERN = /(?:^|[/:])gpt-5(?:[.-]|$)/i;

export const GPT5_PROMPT_CLASS = "openclaw:gpt-5-prompt";

/** @deprecated OpenAI/Codex provider-owned prompt overlay helper; do not use from third-party plugins. */
export function isGpt5ModelId(modelId?: string): boolean {
  const normalized = normalizeOptionalLowercaseString(modelId);
  return normalized ? GPT5_MODEL_ID_PATTERN.test(normalized) : false;
}

export function resolveModelProfileClasses(
  modelId: string | undefined,
  classes: readonly string[] | undefined,
): readonly string[] | undefined {
  return isGpt5ModelId(modelId) ? [...(classes ?? []), GPT5_PROMPT_CLASS] : classes;
}
