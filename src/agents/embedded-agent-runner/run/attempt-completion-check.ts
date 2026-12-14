import { ConversationScribeWork } from "../../knowledge-conversation-scribe.js";
import { resolveReplyExpectation } from "../../reply-completion.js";
import { resolveModelCallUrgency } from "../../run-trigger.js";
import type { PrepareEmbeddedAttemptStreamInput } from "./attempt-stream-prepare.types.js";
import type { EmbeddedRunCompletionCheck } from "./terminal-retry-state.js";

type CompletionAction =
  | { failure: string }
  | { message: { customType: string; display: false; content: string } };

export function resolveUncheckedFileChanges(
  attempt: Parameters<typeof resolveModelCallUrgency>[0] & {
    oneShotCliRun?: boolean;
    completionCheck?: EmbeddedRunCompletionCheck;
  },
) {
  return attempt.oneShotCliRun || resolveModelCallUrgency(attempt) !== "foreground"
    ? attempt.completionCheck?.uncheckedFileChanges
    : undefined;
}

export function prepareAttemptCompletionCheck(
  attempt: PrepareEmbeddedAttemptStreamInput["attempt"],
  canRevise: boolean,
) {
  const state = canRevise && !attempt.silentExpected ? attempt.completionCheck : undefined;
  if (!state) {
    return undefined;
  }
  const scribeCheck = resolveReplyExpectation(attempt) !== "optional";
  if (
    scribeCheck &&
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
  const scribe = scribeCheck ? state.conversationScribe : undefined;
  const memory = scribeCheck ? state.memoryScribe : undefined;
  const fileChanges = resolveUncheckedFileChanges(attempt);
  if (!scribe && !memory?.sources && !fileChanges) {
    return undefined;
  }
  const onAgentToolResult: typeof attempt.onAgentToolResult = (event) => {
    scribe?.observe(event.toolName, event.result, event.isError);
    attempt.onAgentToolResult?.(event);
  };

  return {
    deferTerminalDelivery: Boolean(scribe || memory?.sources),
    onAgentToolResult,
    next(finalText: string): CompletionAction | undefined {
      const finalStatus = finalText.trim().split("\n").at(-1)?.replace(/[*`>]/g, "").trim();
      const remaining = memory
        ? memory.continueIncomplete(finalText)
        : /^Scribe status:\s*failed\b/i.test(finalStatus ?? "")
          ? undefined
          : scribe?.check(/^Scribe status:\s*needs[ -]attention\b/i.test(finalStatus ?? ""));
      if (!remaining) {
        const notice = fileChanges?.takeNotice();
        return notice
          ? {
              message: {
                customType: "openclaw.unchecked-file-changes",
                display: false,
                content: notice,
              },
            }
          : undefined;
      }
      if (scribe?.failure) {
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
