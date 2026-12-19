import {
  MODEL_DATA_APIS,
  MODEL_DATA_THINKING_FORMATS,
} from "../../packages/llm-core/src/model-data.js";
import type { OpenAICompletionsCompat } from "../llm/types.js";
import { isStringOption } from "../utils/string-readers.js";

export const MODEL_APIS = [...MODEL_DATA_APIS] as const;

export type ModelApi = (typeof MODEL_APIS)[number];

export type SupportedThinkingFormat =
  | NonNullable<OpenAICompletionsCompat["thinkingFormat"]>
  | "deepseek"
  | "openrouter"
  | "together";

export const MODEL_THINKING_FORMATS = [
  ...MODEL_DATA_THINKING_FORMATS,
] as const satisfies readonly SupportedThinkingFormat[];

export function isModelThinkingFormat(value: string): value is SupportedThinkingFormat {
  return isStringOption(value, MODEL_THINKING_FORMATS);
}
