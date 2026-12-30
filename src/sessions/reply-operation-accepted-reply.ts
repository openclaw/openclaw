import type { ReplyExpectation } from "../agents/reply-completion.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type AcceptedUserReply = Exclude<ReplyExpectation, "optional">;

const acceptedUserReplyByOperation = resolveGlobalSingleton(
  Symbol.for("openclaw.replyOperationAcceptedUserReply"),
  () => new WeakMap<object, AcceptedUserReply>(),
);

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
