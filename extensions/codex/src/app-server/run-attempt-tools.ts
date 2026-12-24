import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import type { CodexRunAttemptParams } from "./attempt-params.js";
import { isSystemAgentOnlyCodexDynamicToolAllowlist } from "./dynamic-tool-profile.js";
import type {
  CodexDynamicToolCallResponse,
  CodexDynamicToolCallOutputContentItem,
} from "./protocol.js";

export function toTranscriptToolResult(
  response: CodexDynamicToolCallResponse,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    ...response,
    content: response.contentItems.map(toTranscriptToolResultContentItem),
  };
  delete result.contentItems;
  delete result.success;
  return result;
}

function toTranscriptToolResultContentItem(
  record: CodexDynamicToolCallOutputContentItem,
): Record<string, unknown> {
  if (record.type === "inputText") {
    return { type: "text", text: typeof record.text === "string" ? record.text : "" };
  }
  if (record.type === "inputImage" && typeof record.imageUrl === "string") {
    return { type: "image", url: record.imageUrl };
  }
  const rawType = typeof record.type === "string" ? record.type.replace(/\s+/g, " ").trim() : "";
  const label = rawType ? truncateUtf16Safe(rawType, 80) : "unknown";
  const suffix = rawType.length > 80 ? "..." : "";
  return { type: "text", text: `[Unsupported Codex dynamic tool output: ${label}${suffix}]` };
}

export function resolveCodexDynamicToolDirectNames(
  params: CodexRunAttemptParams,
  registeredTools: readonly { name: string }[],
  hostSystemAgentActive = false,
): string[] {
  return [
    ...(hostSystemAgentActive && isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow)
      ? ["openclaw"]
      : []),
    ...(registeredTools.some((tool) => tool.name === "message") ? ["message"] : []),
  ];
}
