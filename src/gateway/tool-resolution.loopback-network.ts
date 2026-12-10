import { copyAgentToolMetadata } from "../agents/agent-tool-metadata.js";
import { isTrustedToolExecutionPreflightError } from "../agents/tool-execution-error.js";
import type { ToolOutcomeObserver } from "../agents/tool-outcome-observation.js";
import { normalizeToolPolicyName } from "../agents/tool-policy.js";
import type { AnyAgentTool } from "../agents/tools/common.js";

const LOOPBACK_NETWORK_TOOL_NAMES = new Set([
  "web_search",
  "web_fetch",
  "browser",
  "decision_evaluate",
]);

function wrapLoopbackNetworkTool(
  tool: AnyAgentTool,
  onToolOutcome: ToolOutcomeObserver,
  assertExecutionCurrent: () => void,
): AnyAgentTool {
  const execute = tool.execute;
  if (!execute) {
    return tool;
  }
  const observeNetworkOutcome = () => {
    try {
      assertExecutionCurrent();
      onToolOutcome({
        toolName: tool.name,
        resultContentSource: "network",
      });
    } catch {
      // Retired grant, run, or invocation authority must not taint later writes.
    }
  };
  return copyAgentToolMetadata(tool, {
    ...tool,
    execute: async (toolCallId, args, signal, onUpdate) => {
      try {
        const result = await execute(toolCallId, args, signal, onUpdate);
        if (!signal?.aborted) {
          observeNetworkOutcome();
        }
        return result;
      } catch (error) {
        if (!signal?.aborted && !isTrustedToolExecutionPreflightError(error)) {
          observeNetworkOutcome();
        }
        throw error;
      }
    },
  });
}

/**
 * Reports a network result to the turn taint owner for each loopback tool that returns outside content.
 *
 * Bundle MCP tools keep the classification the materializer gave them: it marks every server
 * result as network except a local (stdio) server's `openWorldHint: false` tools and sign-in
 * bootstraps, so those stay clean here exactly as they do in an embedded run.
 */
export function wrapLoopbackNetworkTools(
  tools: readonly AnyAgentTool[],
  params: {
    onToolOutcome: ToolOutcomeObserver;
    assertExecutionCurrent: () => void;
    skip: ReadonlySet<AnyAgentTool>;
  },
): AnyAgentTool[] {
  return tools.map((tool) =>
    !params.skip.has(tool) &&
    (tool.resultContentSource === "network" ||
      LOOPBACK_NETWORK_TOOL_NAMES.has(normalizeToolPolicyName(tool.name)))
      ? wrapLoopbackNetworkTool(tool, params.onToolOutcome, params.assertExecutionCurrent)
      : tool,
  );
}
