import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import {
  buildAgentRunTerminalOutcomeFromAttempt,
  classifyAgentRunTerminalOutcome,
  projectAgentRunAttemptTerminal,
  type AgentRunTerminalOutcome,
} from "../../agent-run-terminal-outcome.js";
import { formatUserFacingAssistantErrorText } from "../../embedded-agent-helpers/error-text.js";
import type { EmbeddedRunAttemptResult } from "./types.js";

export type EmbeddedRunTerminalState = {
  outcome: AgentRunTerminalOutcome;
  signalOwnedInterruption: boolean;
};

export function resolveEmbeddedRunAttemptTerminalOutcome(params: {
  attempt: Pick<EmbeddedRunAttemptResult, "terminal" | "promptTimeoutOutcome">;
  assistant: EmbeddedRunAttemptResult["lastAssistant"];
  abortSignal?: AbortSignal;
}): AgentRunTerminalOutcome {
  return buildAgentRunTerminalOutcomeFromAttempt({
    terminal: params.attempt.terminal,
    promptTimeoutOutcome: params.attempt.promptTimeoutOutcome,
    assistant:
      params.assistant && isProviderRefusalAssistantError(params.assistant)
        ? {
            ...params.assistant,
            errorMessage: formatUserFacingAssistantErrorText(params.assistant),
          }
        : params.assistant,
    abortSignal: params.abortSignal,
  });
}

export function isEmbeddedRunTimeoutFinal(
  attempt: Pick<
    EmbeddedRunAttemptResult,
    "terminal" | "promptTimeoutOutcome" | "codexAppServerFailure"
  >,
): boolean {
  return (
    projectAgentRunAttemptTerminal(attempt.terminal).timedOut &&
    (attempt.promptTimeoutOutcome?.replayInvalid === true ||
      attempt.codexAppServerFailure?.kind === "turn_completion_idle_timeout")
  );
}

export function isEmbeddedRunTerminalTimeout(outcome: AgentRunTerminalOutcome): boolean {
  return classifyAgentRunTerminalOutcome(outcome) === "timeout";
}

export function isEmbeddedRunTerminalAbort(outcome: AgentRunTerminalOutcome): boolean {
  return classifyAgentRunTerminalOutcome(outcome) === "cancellation";
}

export function isEmbeddedRunTerminalInterrupted(outcome: AgentRunTerminalOutcome): boolean {
  return isEmbeddedRunTerminalTimeout(outcome) || isEmbeddedRunTerminalAbort(outcome);
}

export function isEmbeddedRunRevisedDraftRejected(
  attempt: Pick<EmbeddedRunAttemptResult, "beforeAgentFinalizeRevisionReason" | "terminal">,
  outcome: AgentRunTerminalOutcome,
): boolean {
  return (
    Boolean(attempt.beforeAgentFinalizeRevisionReason) &&
    (isEmbeddedRunTerminalInterrupted(outcome) ||
      Boolean(projectAgentRunAttemptTerminal(attempt.terminal).promptError))
  );
}

export function resolveEmbeddedRunAttemptTerminalState(
  params: Parameters<typeof resolveEmbeddedRunAttemptTerminalOutcome>[0],
): EmbeddedRunTerminalState {
  const outcome = resolveEmbeddedRunAttemptTerminalOutcome(params);
  return {
    outcome,
    signalOwnedInterruption:
      isEmbeddedRunTerminalInterrupted(outcome) && params.abortSignal?.aborted === true,
  };
}
