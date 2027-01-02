import { isProviderRefusalAssistantError } from "@openclaw/llm-core/diagnostics";
import { isOneShotRunSessionKey } from "../../../sessions/session-key-utils.js";
import { hasCompletionMessageSessionSpawn } from "../../accepted-session-spawn.js";
import {
  buildAgentRunTerminalOutcomeFromAttempt,
  classifyAgentRunTerminalOutcome,
  projectAgentRunAttemptTerminal,
  type AgentRunTerminalOutcome,
} from "../../agent-run-terminal-outcome.js";
import { hasAwaitedExecResultFromRun } from "../../bash-process-registry.js";
import { formatUserFacingAssistantErrorText } from "../../embedded-agent-helpers/error-text.js";
import { hasPendingMediaGenerationFromRun } from "../../media-generation-activity.js";
import { copyCoreTtsAttemptResultProvenance } from "../../tools/tts-tool-result-provenance.js";
import { log } from "../logger.js";
import type { RunEmbeddedAgentParams } from "./params.js";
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

export function canYieldSilentTurn(
  terminal: EmbeddedRunAttemptResult["terminal"],
  run: Pick<RunEmbeddedAgentParams, "jobId" | "oneShotCliRun" | "sessionKey">,
): boolean {
  return (
    terminal.kind === "timeout" &&
    terminal.phase === "prompt" &&
    terminal.source === "idle" &&
    run.oneShotCliRun !== true &&
    !run.jobId &&
    !isOneShotRunSessionKey(run.sessionKey)
  );
}

export function yieldSilentTurnToOwedResult(
  attempt: EmbeddedRunAttemptResult,
  terminalState: EmbeddedRunTerminalState,
  run: Pick<RunEmbeddedAgentParams, "runId" | "oneShotCliRun" | "jobId" | "sessionKey">,
): { attempt: EmbeddedRunAttemptResult; terminalState: EmbeddedRunTerminalState } {
  if (
    !canYieldSilentTurn(attempt.terminal, run) ||
    terminalState.signalOwnedInterruption ||
    !(
      hasCompletionMessageSessionSpawn(attempt.acceptedSessionSpawns) ||
      hasPendingMediaGenerationFromRun(run.runId) ||
      hasAwaitedExecResultFromRun(run.runId)
    )
  ) {
    return { attempt, terminalState };
  }
  log.warn(`model went silent; background work will finish the reply: runId=${run.runId}`);
  const yielded = copyCoreTtsAttemptResultProvenance<EmbeddedRunAttemptResult>(attempt, {
    ...attempt,
    terminal: { kind: "ok" },
    promptTimeoutOutcome: undefined,
    yieldDetected: true,
  });
  return {
    attempt: yielded,
    terminalState: resolveEmbeddedRunAttemptTerminalState({
      attempt: yielded,
      assistant: undefined,
    }),
  };
}
