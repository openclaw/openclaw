import {
  replyMessageInjectionTargetOwner,
  type ReplyMessageInjectionTarget,
} from "../../sessions/session-controller.contracts.js";
import { AGENT_INPUT_UNCONFIRMED_MESSAGE } from "../../talk/agent-run-control-shared.js";
import type { ReplyPayload } from "../reply-payload.js";

// Keyed by the target's backend attachment, so each run sends at most one notice.
const notifiedAttachments = new WeakSet<object>();

/**
 * Claims the single unconfirmed-input notice for the target run. A run that
 * leaves several steered messages unread tells the sender once, not per message.
 */
export function claimUnconfirmedInputNotice(target: ReplyMessageInjectionTarget): boolean {
  const attachment = target[replyMessageInjectionTargetOwner]?.admissionIdentity;
  if (!attachment) {
    return true;
  }
  if (notifiedAttachments.has(attachment)) {
    return false;
  }
  notifiedAttachments.add(attachment);
  return true;
}

export function buildUnconfirmedInputNotice(): ReplyPayload {
  return { text: AGENT_INPUT_UNCONFIRMED_MESSAGE, isError: true, isInputUnconfirmedNotice: true };
}
