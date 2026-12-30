import { SILENT_REPLY_TOKEN } from "../../../auto-reply/tokens.js";
import { resolveImplicitMessageActionTarget } from "../../../infra/outbound/message-action-normalization.js";
import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import { isInternalMessageChannel } from "../../../utils/message-channel.js";

export const SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION =
  "This completion ends one child run, not necessarily the original user request. Compare the result with the requested outcome before deciding the task is done. Reviews, failed checks, and other in-scope fixable blockers require continued work or a follow-up in the kept child session; report a blocker only when progress needs new user authority or an unavailable external decision. A child that stopped with a question or a missing value is waiting: if you can supply the answer within scope and can still message that kept child session, answer it there instead of reporting it as a final result.";

export function buildSubagentPrivateCompletionInstruction(
  requesterOrigin: DeliveryContext | undefined,
): string {
  const hasDeliveryTarget =
    isInternalMessageChannel(requesterOrigin?.channel) ||
    Boolean(
      resolveImplicitMessageActionTarget({ currentMessagingTarget: requesterOrigin?.to }, "send"),
    );
  const replyInstruction = hasDeliveryTarget
    ? `Nobody sees your final reply, so never put a question or an update there. If the user needs an update, a decision, or an answer from you, send it through an available, permitted messaging tool. When the work is done, reply with exactly ${SILENT_REPLY_TOKEN}.`
    : `Nobody sees your final reply, so never put a question or an update there; no messaging send is needed. When the work is done, reply with exactly ${SILENT_REPLY_TOKEN}.`;
  return `Process this result privately. ${SUBAGENT_COMPLETION_OUTCOME_INSTRUCTION} ${replyInstruction} Avoid repeating an update that was already delivered.`;
}
