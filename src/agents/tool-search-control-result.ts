import { wrapExternalContent } from "../security/external-content.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "./tool-result-limits.js";

/** Shared by budget fitting and delivery so formatting cannot consume unreserved context. */
export function serializeToolSearchControlResult(payload: unknown): string {
  return JSON.stringify(payload);
}

/**
 * Shared by the source projector and final formatter; no terminal receipts are consumed here.
 * Network text stays whole. `overBudget` lets producers and projectors shrink to fit; a result
 * that still does not fit is cut once by `boundToolResult`, which keeps the framed start and end
 * and spills the full text to a file the model can read.
 */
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
