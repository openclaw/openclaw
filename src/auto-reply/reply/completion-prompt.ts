import { SILENT_REPLY_TOKEN } from "../tokens.js";

export function buildCompletionPrompt(
  text: string,
  params: {
    execCompletion?: boolean;
    resultRequired: boolean;
    replyOnExit?: boolean;
    unansweredExecUserReply?: boolean;
  },
): string {
  return (
    `[OpenClaw ${params.execCompletion ? "exec completion" : "subagent result"}]\n${text}\n\n` +
    "Treat each completion result above as an internal continuation, not a new user request. " +
    "Reconcile the results with the conversation and continue any outstanding authorized work. " +
    (params.replyOnExit
      ? "The user is waiting for this command. Give the outcome in your final answer in your own words. Keep logs and internal notes private. "
      : "") +
    "Report requested results not yet delivered, meaningful outcome changes, or new unresolved failures, blockers, or decisions. " +
    (params.resultRequired
      ? "Do not recap routine output, duplicate or superseded results, or failures already recovered from. " +
        (params.unansweredExecUserReply
          ? "The user has not received a visible reply for this request yet. This turn must end with a visible reply or concise status update."
          : "This turn must end with a visible result: if nothing changed since your last report, say so in one short line.")
      : "Stay silent for routine output, duplicate or superseded results, and failures already recovered from; do not recap them or announce that nothing changed. " +
        `If no user-facing update is needed, reply ${SILENT_REPLY_TOKEN} only.`)
  );
}
