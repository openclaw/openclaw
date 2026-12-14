import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";
import type { TurnAdoptionLifecycle } from "../get-reply-options.types.js";

export const replySource = Symbol.for("openclaw.replySourceInput");
export type ReplySourceBinding = { [replySource]?: SessionControllerInput };

const inputLane = Symbol.for("openclaw.replyInputLane");

export type ReplyInputLane = {
  release: () => void;
  isAdopted: () => boolean;
  releaseDedupe?: () => void;
  retry?: { error: unknown };
};

export function bindReplyInputLane(release: (() => void) | undefined, isAdopted: () => boolean) {
  const lane: ReplyInputLane | undefined = release && { release, isAdopted };
  return { [inputLane]: lane };
}

export function readReplyInputLane(
  lifecycle?: TurnAdoptionLifecycle & Partial<ReturnType<typeof bindReplyInputLane>>,
) {
  return lifecycle?.[inputLane];
}
