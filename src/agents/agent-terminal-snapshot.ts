export type AgentTerminalSnapshot = {
  version: 1;
  agentSuccess: "true" | "false" | "unknown";
  lastMessageRole: "assistant" | "tool_result" | "other" | "absent" | "unknown";
  finalTextState:
    | "visible"
    | "empty"
    | "silent"
    | "reasoning_only"
    | "non_text"
    | "oversized"
    | "not_assistant"
    | "unavailable"
    | "unknown";
  errorSource: "agent_hook" | "final_assistant" | "absent" | "unknown";
  lastAssistantStopReason:
    | "stop"
    | "length"
    | "tool_use"
    | "error"
    | "aborted"
    | "other"
    | "unavailable"
    | "not_assistant";
  mediaObserved: "true" | "false" | "unknown";
};

const selectedAgentTerminal = Symbol("openclaw.selectedAgentTerminal");
type SelectedAgentTerminalError = Error & { [selectedAgentTerminal]?: AgentTerminalSnapshot };

export function withAgentTerminalSnapshot<T>(
  error: T,
  snapshot: AgentTerminalSnapshot | undefined,
): T {
  if (error instanceof Error && Object.isExtensible(error)) {
    Object.defineProperty(error, selectedAgentTerminal, { value: snapshot, configurable: true });
  }
  return error;
}

export function readAgentTerminalSnapshot(error: unknown): AgentTerminalSnapshot | undefined {
  if (!(error instanceof Error) || !Object.isExtensible(error)) {
    return undefined;
  }
  const selected: SelectedAgentTerminalError = error;
  return Object.hasOwn(selected, selectedAgentTerminal)
    ? selected[selectedAgentTerminal]
    : undefined;
}

const selectedPayloadTerminal = Symbol("openclaw.selectedPayloadTerminal");
type SelectedTerminalPayload = { [selectedPayloadTerminal]?: AgentTerminalSnapshot };

export function withAgentTerminalPayloadSnapshot<T extends object>(
  payload: T,
  snapshot: AgentTerminalSnapshot | undefined,
): T {
  if (Object.isExtensible(payload)) {
    Object.defineProperty(payload, selectedPayloadTerminal, {
      value: snapshot,
      configurable: true,
    });
  }
  return payload;
}

export function readAgentTerminalPayloadSnapshot(
  payload: unknown,
): AgentTerminalSnapshot | undefined {
  if (!payload || typeof payload !== "object" || !Object.isExtensible(payload)) {
    return undefined;
  }
  // SAFETY: Only the native producer writes this private symbol with AgentTerminalSnapshot values.
  const selected = payload as SelectedTerminalPayload;
  return Object.hasOwn(selected, selectedPayloadTerminal)
    ? selected[selectedPayloadTerminal]
    : undefined;
}
