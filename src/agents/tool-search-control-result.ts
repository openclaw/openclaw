import { wrapExternalContent } from "../security/external-content.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "./tool-result-limits.js";

export function serializeToolSearchControlResult(payload: unknown): string {
  return JSON.stringify(payload);
}

export function renderToolSearchControlText(
  text: string,
  networkContent: boolean,
  options: { budget?: ToolResultBudget } = {},
) {
  if (!networkContent) {
    return { text, overBudget: false };
  }
  const wrapped = wrapExternalContent(text, { source: "api" });
  const budget = options.budget ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  return { text: wrapped, overBudget: !toolResultFitsBudget(wrapped, budget) };
}
