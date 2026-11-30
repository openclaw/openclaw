import { SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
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

export function prepareAttemptCompletionCheck(
  attempt: PrepareEmbeddedAttemptStreamInput["attempt"],
  canRevise: boolean,
) {
  const settlingChildren =
    attempt.inputProvenance?.kind === "inter_session" &&
    attempt.inputProvenance.sourceTool === "subagent_settle";
  const state =
    canRevise &&
    (settlingChildren ||
      (!attempt.silentExpected && resolveReplyExpectation(attempt) !== "optional"))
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
  const onAgentToolResult: typeof attempt.onAgentToolResult = scribe
    ? (event) => {
        scribe.observe(event.toolName, event.result, event.isError);
        attempt.onAgentToolResult?.(event);
      }
    : attempt.onAgentToolResult;

  return {
    deferTerminalDelivery: scribe !== undefined,
    onAgentToolResult,
    next(finalText: string): CompletionAction | undefined {
      const finalStatus =
        scribe && finalText.trim().split("\n").at(-1)?.replace(/[*`>]/g, "").trim();
      const remaining =
        scribe && !/^Scribe status:\s*(?:failed|needs[ -]attention)\b/i.test(finalStatus ?? "")
          ? scribe.check()
          : undefined;
      if (remaining && scribe?.failure) {
        return { failure: scribe.failure };
      }
      if (!remaining) {
        if (state.checked || (!state.unfinishedPlan && !settlingChildren)) {
          return undefined;
        }
        state.checked = true;
      }
      return {
        message: {
          customType: remaining
            ? "openclaw.scribe-remainder-check"
            : "openclaw.plan-completion-check",
          display: false,
          content:
            remaining ??
            (state.unfinishedPlan
              ? `This run’s latest successfully saved plan still has unfinished steps. Before ending, check whether those steps remain required and authorized under the latest user instructions. Continue feasible work from the current transcript; do not repeat completed actions, and reconcile uncertain effects before retrying. If work is complete, reconcile the plan. If user input, approval, an external dependency, or an explicit pause prevents further work, report that concrete limitation; if your previous reply already reported it, end with only ${SILENT_REPLY_TOKEN}. Do not invent completion or new authority.`
              : "Continue unfinished work from the current results. If nothing can advance, don’t repeat the status."),
        },
      };
    },
  };
}
