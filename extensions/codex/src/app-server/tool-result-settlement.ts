import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

export const MISSING_TOOL_RESULT_ERROR =
  "OpenClaw recorded a native Codex tool.call without a matching tool.result before the turn completed.";

export function formatMissingToolResultError(params: { id: string; name: string }): string {
  return `${MISSING_TOOL_RESULT_ERROR} toolCallId=${params.id}; toolName=${params.name}`;
}

export function isSettledToolResult(message: Extract<AgentMessage, { role: "toolResult" }>) {
  const details = asOptionalRecord(message.details);
  const metadata = asOptionalRecord(Reflect.get(message, "__openclaw"));
  if (
    details?.openclawSyntheticMissingToolResult === true ||
    details?.reason === "missing_tool_result" ||
    asOptionalRecord(metadata?.toolOutput)?.outcome === "unknown"
  ) {
    return false;
  }
  // Bounded history removes details. Older Codex placeholders still carry the native diagnostic.
  if (
    message.isError &&
    message.content.some(
      (part) => part.type === "text" && part.text.startsWith(MISSING_TOOL_RESULT_ERROR),
    )
  ) {
    return false;
  }
  // Plain results have no status. A process handle or other interim receipt is not a final result.
  const status = details?.status;
  return (
    status === undefined ||
    status === "completed" ||
    status === "success" ||
    status === "ok" ||
    status === "failed" ||
    status === "error"
  );
}
