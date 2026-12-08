import { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import type { PrepareEmbeddedAttemptStreamInput } from "./attempt-stream-prepare.types.js";

const VERIFY_BEFORE_DONE_INSTRUCTION =
  "Before you finish, check your work yourself: run the relevant tests, build, or command, and re-read the files or output you produced against each part of the request. Fix anything wrong or missing, then give your final answer.";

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
    attempt.toolBindings?.knowledge_scribe === "conversations"
  ) {
    state.conversationScribe = ConversationScribeWork.fromPrompt(
      attempt.sessionKey,
      attempt.prompt,
      attempt.config?.agents?.defaults?.userTimezone,
    );
  }
  const scribe = state.conversationScribe;
  const onAgentToolResult: typeof attempt.onAgentToolResult = scribe
    ? (event) => {
        scribe.observe(event.toolName, event.result, event.isError);
        attempt.onAgentToolResult?.(event);
      }
    : attempt.onAgentToolResult;

  return {
    deferTerminalDelivery: Boolean(scribe),
    onAgentToolResult,
    next(finalText: string, hadSideEffect: boolean): CompletionAction | undefined {
      if (!scribe) {
        if (!hadSideEffect || state.verificationRequested) {
          return undefined;
        }
        state.verificationRequested = true;
        return {
          message: {
            customType: "openclaw.verify-before-done",
            display: false,
            content: VERIFY_BEFORE_DONE_INSTRUCTION,
          },
        };
      }
      const finalStatus = finalText.trim().split("\n").at(-1)?.replace(/[*`>]/g, "").trim();
      const remaining = /^Scribe status:\s*failed\b/i.test(finalStatus ?? "")
        ? undefined
        : scribe.check(/^Scribe status:\s*needs[ -]attention\b/i.test(finalStatus ?? ""));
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
