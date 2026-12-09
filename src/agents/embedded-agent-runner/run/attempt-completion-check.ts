import { readScheduledToolTargets } from "../../../cron/execution-context-registry.js";
import {
  ConversationScribeWork,
  isKnowledgeConversationScribe,
} from "../../knowledge-conversation-scribe.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import type { PrepareEmbeddedAttemptStreamInput } from "./attempt-stream-prepare.types.js";

type CompletionAction =
  | { failure: string }
  | { message: { customType: string; display: false; content: string } };

/**
 * Scribe's remainder check continues the same turn: its interim status is not an answer.
 * An unfinished saved plan does not continue here; the run reports it and the reply owner
 * queues the follow-up after the answer is delivered.
 */
export function prepareAttemptCompletionCheck(
  attempt: PrepareEmbeddedAttemptStreamInput["attempt"],
  canRevise: boolean,
) {
  const state =
    canRevise && !attempt.silentExpected && resolveReplyExpectation(attempt) !== "optional"
      ? attempt.completionCheck
      : undefined;
  if (!state) {
    return undefined;
  }
  if (
    !state.conversationScribe &&
    attempt.sessionKey &&
    attempt.prompt?.includes("knowledge_plan_conversations") &&
    isKnowledgeConversationScribe(
      attempt.runId,
      attempt.sessionKey,
      attempt.jobId
        ? readScheduledToolTargets(attempt.admittedRunContext)?.sessionReadAgentOnly === true
        : false,
    )
  ) {
    state.conversationScribe = ConversationScribeWork.fromPrompt(
      attempt.sessionKey,
      attempt.prompt,
      attempt.config?.agents?.defaults?.userTimezone,
    );
  }
  const scribe = state.conversationScribe;
  if (!scribe) {
    return undefined;
  }
  const onAgentToolResult: typeof attempt.onAgentToolResult = (event) => {
    scribe.observe(event.toolName, event.result, event.isError);
    attempt.onAgentToolResult?.(event);
  };

  return {
    deferTerminalDelivery: true,
    onAgentToolResult,
    next(finalText: string): CompletionAction | undefined {
      const finalStatus = finalText.trim().split("\n").at(-1)?.replace(/[*`>]/g, "").trim();
      const remaining = /^Scribe status:\s*(?:failed|needs[ -]attention)\b/i.test(finalStatus ?? "")
        ? undefined
        : scribe.check();
      if (!remaining) {
        return undefined;
      }
      if (scribe.failure) {
        return { failure: scribe.failure };
      }
      return {
        message: {
          customType: "openclaw.scribe-remainder-check",
          display: false,
          content: remaining,
        },
      };
    },
  };
}
