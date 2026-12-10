import type { ReplyExpectation } from "../agents/reply-completion.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type AcceptedUserReply = Exclude<ReplyExpectation, "optional">;

// Keyed by the reply operation. A leaf module, so reply policy can read it without the controller.
const acceptedUserReplyByOperation = resolveGlobalSingleton(
  Symbol.for("openclaw.replyOperationAcceptedUserReply"),
  () => new WeakMap<object, AcceptedUserReply>(),
);

/**
 * Sticky fact: a person's non-optional input joined this operation after admission. Delivery
 * and failure handling read it after the run that accepted the input has released its context.
 */
export function markReplyOperationUserReplyAccepted(
  operation: object,
  expectation: AcceptedUserReply,
) {
  if (acceptedUserReplyByOperation.get(operation) !== "result-required") {
    acceptedUserReplyByOperation.set(operation, expectation);
  }
}

export function readReplyOperationAcceptedUserReply(operation: object | undefined) {
  return operation ? acceptedUserReplyByOperation.get(operation) : undefined;
}
