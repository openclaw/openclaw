import {
  attachInternalToolResultContentSource,
  copyInternalToolResultState,
} from "../../packages/agent-core/src/internal-hooks.js";
import { TOOL_IMAGE_CHARS } from "./embedded-agent-runner/tool-result-char-estimator.js";
import type { AgentToolResult } from "./runtime/index.js";
import {
  renderToolSearchControlText,
  serializeToolSearchControlResult,
} from "./tool-search-control-result.js";
import type { ToolSearchRuntime } from "./tool-search-runtime.js";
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
