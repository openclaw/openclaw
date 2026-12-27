import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type AgentRunTerminalOutcome = "completed" | "failed" | "aborted";

const AGENT_RUN_TERMINAL_OUTCOME = Symbol.for("openclaw.agentRunTerminalOutcome");
const AGENT_RUN_TERMINAL_ERROR = Symbol.for("openclaw.agentRunTerminalError");

export function recordAgentRunTerminalOutcome<T extends object>(
  result: T,
  outcome: AgentRunTerminalOutcome,
  error?: string,
): T {
  return Object.assign(result, {
    [AGENT_RUN_TERMINAL_OUTCOME]: outcome,
    [AGENT_RUN_TERMINAL_ERROR]: outcome === "failed" ? error : undefined,
  });
}

export function readAgentRunTerminalOutcome(result: unknown): AgentRunTerminalOutcome | undefined {
  const outcome =
    isRecord(result) && Object.hasOwn(result, AGENT_RUN_TERMINAL_OUTCOME)
      ? Reflect.get(result, AGENT_RUN_TERMINAL_OUTCOME)
      : undefined;
  return outcome === "completed" || outcome === "failed" || outcome === "aborted"
    ? outcome
    : undefined;
}

export function combineAgentRunTerminalOutcomes(
  current: AgentRunTerminalOutcome | undefined,
  incoming: AgentRunTerminalOutcome,
): AgentRunTerminalOutcome {
  const rank = { completed: 0, aborted: 1, failed: 2 } as const;
  return current !== undefined && rank[current] >= rank[incoming] ? current : incoming;
}

export function readAgentRunTerminalError(result: unknown): string | undefined {
  if (
    !isRecord(result) ||
    readAgentRunTerminalOutcome(result) !== "failed" ||
    !Object.hasOwn(result, AGENT_RUN_TERMINAL_ERROR)
  ) {
    return undefined;
  }
  const error = Reflect.get(result, AGENT_RUN_TERMINAL_ERROR);
  return typeof error === "string" ? error : undefined;
}
