import type { AcpRuntimeEvent } from "@openclaw/acp-core/runtime/types";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";

const ACP_TOOL_TERMINAL_OUTCOMES = {
  completed: "completed",
  done: "completed",
  failed: "failed",
  error: "failed",
  cancelled: "cancelled",
} as const;

type AcpToolTerminalOutcome =
  (typeof ACP_TOOL_TERMINAL_OUTCOMES)[keyof typeof ACP_TOOL_TERMINAL_OUTCOMES];

export function resolveAcpToolTerminalOutcome(status: unknown): AcpToolTerminalOutcome | undefined {
  const normalized = normalizeOptionalLowercaseString(status);
  if (!normalized || !Object.hasOwn(ACP_TOOL_TERMINAL_OUTCOMES, normalized)) {
    return undefined;
  }
  return ACP_TOOL_TERMINAL_OUTCOMES[normalized as keyof typeof ACP_TOOL_TERMINAL_OUTCOMES];
}

type AcpTrackedTool = { id: string; kind?: string; status?: string } & Partial<
  Record<"hasCommand" | "commandRunning" | "ended", boolean>
>;

export function createAcpToolTracker() {
  const tools = new Map<string, AcpTrackedTool>();
  return {
    running: () => [...tools.values()].some((tool) => !tool.ended),
    commandRunning: () => [...tools.values()].some((tool) => tool.commandRunning),
    retireCommands() {
      for (const tool of tools.values()) {
        tool.hasCommand = false;
        tool.commandRunning = false;
      }
    },
    observe(event: Extract<AcpRuntimeEvent, { type: "tool_call" }>) {
      const id = event.toolCallId?.trim();
      const tool = id ? (tools.get(id) ?? { id }) : undefined;
      if (!tool || tool.ended) {
        return undefined;
      }
      const { command, CommandLine } = asOptionalRecord(event.rawInput) ?? {};
      tool.hasCommand ||= typeof (command ?? CommandLine) === "string";
      tool.kind = event.kind ?? tool.kind;
      tool.status = event.status ?? tool.status;
      tool.commandRunning =
        tool.hasCommand && tool.kind === "execute" && tool.status === "in_progress";
      tool.ended = resolveAcpToolTerminalOutcome(event.status) !== undefined;
      tools.set(tool.id, tool);
      return tool;
    },
  };
}
