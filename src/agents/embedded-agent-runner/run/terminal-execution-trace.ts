import type { AssistantMessage } from "../../../llm/types.js";
import type { EmbeddedAgentRunResult, TraceAttempt } from "../types.js";

export function buildEmbeddedTerminalExecutionTrace(
  winner: { provider: string; model: string },
  traceAttempts: readonly TraceAttempt[],
  assistant: Pick<AssistantMessage, "provider" | "model"> | undefined,
): NonNullable<EmbeddedAgentRunResult["meta"]["executionTrace"]> {
  return {
    winnerProvider: winner.provider,
    winnerModel: winner.model,
    attempts:
      traceAttempts.length > 0 || assistant?.provider || assistant?.model
        ? [
            ...traceAttempts,
            {
              provider: winner.provider,
              model: winner.model,
              result: "success",
              stage: "assistant",
            },
          ]
        : undefined,
    fallbackUsed: traceAttempts.some(
      (attempt) => attempt.result === "rotate_profile" || attempt.result === "fallback_model",
    ),
    runner: "embedded",
  };
}
