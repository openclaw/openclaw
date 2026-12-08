import { isRecord } from "@openclaw/normalization-core/record-coerce";

/** How a started core agent run ended: `aborted` is a stop (`/stop`, native Stop), not a failure. */
export type AgentRunTerminalOutcome = "completed" | "failed" | "aborted";

const AGENT_RUN_TERMINAL_OUTCOME = Symbol.for("openclaw.agentRunTerminalOutcome");
// Keep the existing SDK outcome carrier unchanged; diagnostics must stay out of JSON.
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

/** One turn may observe several outcomes: a failure outranks a stop, a stop outranks completion. */
export function combineAgentRunTerminalOutcomes(
  current: AgentRunTerminalOutcome | undefined,
  incoming: AgentRunTerminalOutcome,
): AgentRunTerminalOutcome {
  const rank = { completed: 0, aborted: 1, failed: 2 } as const;
  return current !== undefined && rank[current] >= rank[incoming] ? current : incoming;
}

/** Carries the producer's final diagnostic without changing the JSON response. */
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
