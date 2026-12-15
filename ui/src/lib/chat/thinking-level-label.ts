import { ALL_THINKING_LEVELS } from "../../../../src/auto-reply/thinking.shared.js";
import { formatThinkingOverrideLabel, normalizeThinkingOptionValue } from "./thinking.ts";

const STANDARD_THINKING_LEVELS = new Set<string>(ALL_THINKING_LEVELS);

export function thinkingLevelLabel(
  translate: (key: string) => string,
  value: string,
  label?: string,
): string {
  const level = normalizeThinkingOptionValue(value);
  return STANDARD_THINKING_LEVELS.has(level)
    ? translate(`quickSettings.model.thinkingLevels.${level}`)
    : formatThinkingOverrideLabel(value, label);
}
