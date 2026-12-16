import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { TurnAdoptionLifecycle } from "../get-reply-options.types.js";
import type { ReplyInputLane } from "../reply-payload.js";

export const replySource = Symbol.for("openclaw.replySourceInput");
export type ReplySourceBinding = { [replySource]?: SessionControllerInput };

const inputLane = Symbol.for("openclaw.replyInputLane");

export function bindReplyInputLane(
  release: (() => void) | undefined,
  retainDelivery: ReplyInputLane["retainDelivery"],
) {
  const lane: ReplyInputLane | undefined = release && { release, retainDelivery };
  return { [inputLane]: lane };
}

export function readReplyInputLane(
  lifecycle?: TurnAdoptionLifecycle & Partial<ReturnType<typeof bindReplyInputLane>>,
) {
  return lifecycle?.[inputLane];
}
