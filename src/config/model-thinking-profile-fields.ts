import type { ModelCompatConfig } from "./zod-schema.model-compat.js";

/** Picker profile only; effort mappings and payload formats affect transport. */
export const THINKING_PROFILE_COMPAT_FIELDS = [
  "defaultThinkingLevel",
  "thinkingLevels",
  "adaptiveThinking",
  "thinkingRequired",
  "thinkingLevelLabels",
] as const satisfies readonly (keyof ModelCompatConfig)[];
