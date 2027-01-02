import { sanitizeAgentRunTerminalReply } from "../../agent-run-terminal-reply.js";
import { FailoverError, resolveFailoverStatus } from "../../failover-error.js";
import type { EmbeddedAgentMeta, EmbeddedAgentRunResult } from "../types.js";
import type { RetryLimitFailoverDecision } from "./failover-policy.js";

export const SILENT_MODEL_WAIT_TEXT = "The AI service isn't answering right now. I'm still trying.";
export const SILENT_MODEL_TEXT =
  "The AI service did not answer, so this reply is not finished. Ask again to continue.";

export function handleRetryLimitExhaustion(params: {
  message: string;
  decision: RetryLimitFailoverDecision;
  provider: string;
  model: string;
  profileId?: string;
  durationMs: number;
  agentMeta: EmbeddedAgentMeta;
  replayInvalid?: boolean;
}): EmbeddedAgentRunResult {
  if (params.decision.action === "fallback_model") {
    throw new FailoverError(params.message, {
      reason: params.decision.reason,
      provider: params.provider,
      model: params.model,
      profileId: params.profileId,
      status: resolveFailoverStatus(params.decision.reason),
    });
  }
  const text = "This reply could not be finished after many tries. Ask again to continue.";

  return {
    payloads: [
      {
        text,
        isError: true,
      },
    ],
    meta: {
      durationMs: params.durationMs,
      agentMeta: params.agentMeta,
      terminalReply: sanitizeAgentRunTerminalReply(text),
      finalAssistantVisibleText: text,
      ...(params.replayInvalid ? { replayInvalid: true } : {}),
      livenessState: "blocked",
      error: { kind: "retry_limit", message: params.message },
    },
  };
}
