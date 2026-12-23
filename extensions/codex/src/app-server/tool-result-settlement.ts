import type { AgentMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import * as sessionRuntime from "openclaw/plugin-sdk/agent-harness-session-runtime";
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
    Reflect.get(message, "openclawUnsettledToolResult") === true ||
    details?.openclawSyntheticMissingToolResult === true ||
    asOptionalRecord(metadata?.toolOutput)?.outcome === "unknown"
  ) {
    return false;
  }
  if (
    message.isError &&
    message.content.some(
      (part) => part.type === "text" && part.text.startsWith(MISSING_TOOL_RESULT_ERROR),
    )
  ) {
    return false;
  }
  // Older hosts lack the receipt projection. Keep the original allowance error there.
  return (
    typeof sessionRuntime.isUnsettledToolReceipt === "function" &&
    !sessionRuntime.isUnsettledToolReceipt(details)
  );
}
