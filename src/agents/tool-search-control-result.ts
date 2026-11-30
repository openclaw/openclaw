import {
  attachInternalToolResultContentSource,
  copyInternalToolResultState,
} from "../../packages/agent-core/src/internal-hooks.js";
import {
  truncateSanitizedExternalContent,
  wrapExternalContent,
} from "../security/external-content.js";
import { TOOL_IMAGE_CHARS } from "./embedded-agent-runner/tool-result-char-estimator.js";
import type { AgentToolResult } from "./runtime/index.js";
import {
  DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
  toolResultFitsBudget,
  type ToolResultBudget,
} from "./tool-result-limits.js";
import type { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";
import { textResult } from "./tools/tool-results.js";

/** Preserve programmatic values while protecting the model-facing control output. */
export function formatToolSearchControlResult<T>(
  payload: T,
  runtime: ToolSearchRuntime | undefined,
  options: {
    parentToolCallId?: string;
    terminalBatchStatus?: "waiting" | "completed" | "failed";
    /** Model-facing projection of payload; details keep the full payload. */
    modelPayload?: unknown;
    /** Discovery metadata may retain a schema prefix; execution results must stay whole. */
    allowPartial?: boolean;
    images?: Extract<AgentToolResult<unknown>["content"][number], { type: "image" }>[];
  } = {},
): AgentToolResult<T> {
  const serialized = serializeToolSearchControlResult(
    "modelPayload" in options ? options.modelPayload : payload,
  );
  const source = runtime?.observedContentSource(options.parentToolCallId);
  const budget = runtime?.resultBudget;
  const textBudget =
    budget && options.images?.length
      ? {
          ...budget,
          maxContextChars: Math.max(
            0,
            budget.maxContextChars - options.images.length * TOOL_IMAGE_CHARS,
          ),
        }
      : budget;
  const { text } = renderToolSearchControlText(serialized, source === "network", {
    budget: textBudget,
    allowPartial: options.allowPartial,
  });
  const result = textResult(text, payload);
  if (source) {
    // The control tool has no static source; finalization reads this per-call fact.
    attachInternalToolResultContentSource(result, source);
  }
  if (options.images?.length) {
    result.content.push(...options.images);
  }
  const terminal =
    options.terminalBatchStatus !== "waiting" &&
    runtime?.takeTerminalTargetBatch(options.parentToolCallId) === true;
  // A failed guest cannot revoke an already completed tool's explicit terminal outcome.
  return terminal ? copyInternalToolResultState(result, { ...result, terminate: true }) : result;
}

export function toolSearchCallPayload<T>(
  { id, name, source }: Pick<ToolSearchCatalogEntry, "id" | "name" | "source">,
  result: T,
) {
  return { tool: { id, name, source }, result };
}

/** Shared by budget fitting and delivery so formatting cannot consume unreserved context. */
export function serializeToolSearchControlResult(payload: unknown): string {
  return JSON.stringify(payload);
}

/** Supply the same projection as dispatch_action, including any network frame the target needs. */
export function toolSearchDispatchDelivery(
  entry: ToolSearchCatalogEntry,
  budget: ToolResultBudget | undefined,
  hasNetworkContent: () => boolean,
) {
  return (text: string) => {
    const payload = toolSearchCallPayload(entry, { content: [{ type: "text", text }] });
    const rendered = renderToolSearchControlText(
      serializeToolSearchControlResult(payload),
      hasNetworkContent(),
      { budget },
    );
    return rendered.truncated ? undefined : rendered.text;
  };
}

/** Shared by the source projector and final formatter; no terminal receipts are consumed here. */
export function renderToolSearchControlText(
  text: string,
  networkContent: boolean,
  options: { budget?: ToolResultBudget; allowPartial?: boolean } = {},
) {
  if (!networkContent) {
    return { text, truncated: false };
  }
  const budget = options.budget ?? {
    maxChars: DEFAULT_MAX_LIVE_TOOL_RESULT_CHARS,
    maxContextChars: Infinity,
  };
  const { maxChars } = budget;
  const bounded =
    text.length <= maxChars ? truncateSanitizedExternalContent(text, maxChars) : undefined;
  if (bounded && !bounded.truncated) {
    const wrapped = wrapExternalContent(bounded.text, { source: "api" });
    if (toolResultFitsBudget(wrapped, budget)) {
      return { text: wrapped, truncated: false };
    }
  }
  // Discovery metadata has no execution cursor. Keep its useful schema prefix.
  if (options.allowPartial) {
    let low = 0;
    let high = maxChars;
    let best = "";
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const prefix = truncateSanitizedExternalContent(text, middle).text;
      const wrapped = wrapExternalContent(`${prefix}\n[truncated]`, { source: "api" });
      if (toolResultFitsBudget(wrapped, budget)) {
        best = wrapped;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best) {
      return { text: best, truncated: true };
    }
  }
  // A partial envelope can expose a valid next-page cursor before an incomplete
  // body. Never let that cursor silently skip the omitted part of this page.
  return {
    text: wrapExternalContent(
      "[truncated] The tool has already run, but its result exceeds the model output budget and was omitted in full. Do not advance a continuation cursor. For a read-only operation, request a smaller page from the same starting position; do not repeat a mutation just to recover its output.",
      { source: "api" },
    ),
    truncated: true,
  };
}
