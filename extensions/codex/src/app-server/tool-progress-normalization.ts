import type {
  EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
  ToolProgressDetailMode,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { isJsonObject, type JsonValue } from "./protocol.js";

export function resolveCodexToolProgressDetailMode(
  value: EmbeddedRunAttemptParams["toolProgressDetail"],
): ToolProgressDetailMode {
  return value === "raw" ? "raw" : "explain";
}

export function isCodexCommandBearingToolCall(
  name: string | undefined,
  args: Record<string, unknown> | undefined,
): boolean {
  const normalizedName = name?.trim().toLowerCase();
  return (
    normalizedName === "exec" ||
    normalizedName === "bash" ||
    normalizedName === "shell" ||
    (typeof args?.command === "string" && args.command.trim().length > 0)
  );
}

export function asCodexToolArguments(
  value: JsonValue | undefined,
): Record<string, unknown> | undefined {
  return isJsonObject(value) ? value : undefined;
}

type ToolSummaryOptions = Pick<EmbeddedRunAttemptParams, "shouldEmitToolResult" | "verboseLevel">;

export function shouldEmitCodexToolSummary(params: ToolSummaryOptions): boolean {
  return (
    params.shouldEmitToolResult?.() ??
    (params.verboseLevel === "on" || params.verboseLevel === "full")
  );
}

type AgentEvent = Parameters<NonNullable<EmbeddedRunAttemptParams["onAgentEvent"]>>[0];

export function projectCodexChannelToolPreview(
  params: ToolSummaryOptions &
    Pick<EmbeddedRunAttemptParams, "groupedToolProgress" | "onToolResult">,
  event: AgentEvent,
): AgentEvent {
  const { data } = event;
  if (
    !params.groupedToolProgress ||
    !params.onToolResult ||
    event.stream !== "item" ||
    data.kind !== "tool" ||
    typeof data.toolCallId !== "string" ||
    data.itemId !== `tool:${data.toolCallId}` ||
    data.status === "blocked" ||
    data.approvalId ||
    data.approvalSlug ||
    !shouldEmitCodexToolSummary(params)
  ) {
    return event;
  }
  return { ...event, data: { ...data, suppressChannelProgress: true } };
}
