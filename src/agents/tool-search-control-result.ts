import { foldIssuedExternalContent, wrapExternalContent } from "../security/external-content.js";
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
  // web_fetch and web_search wrap their own fields; fold the envelopes this
  // process issued so this single wrap does not turn them into [[MARKER_SANITIZED]] text.
  const wrapped = wrapExternalContent(foldIssuedExternalContent(text, 200_000), { source: "api" });
  const budget = options.budget ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  return { text: wrapped, overBudget: !toolResultFitsBudget(wrapped, budget) };
}
