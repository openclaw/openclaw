import type { SessionControllerInput } from "../../sessions/session-controller.contracts.js";

export const replySource = Symbol.for("openclaw.replySourceInput");
export type ReplySourceBinding = { [replySource]?: SessionControllerInput };
