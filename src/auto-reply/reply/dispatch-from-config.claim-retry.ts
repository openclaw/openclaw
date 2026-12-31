import {
  ReplyRunLifecycleAdmissionBlockedError,
  type SessionControllerMailboxClaim,
} from "../../sessions/session-controller.contracts.js";
import { deferSessionControllerClaimBeforeExecution } from "../../sessions/session-controller.mailbox-claim.js";
import { releaseSessionControllerClaim } from "../../sessions/session-controller.mailbox.js";

export async function deferLifecycleBlockedDispatchClaim(
  error: unknown,
  claim: SessionControllerMailboxClaim | undefined,
): Promise<ReplyRunLifecycleAdmissionBlockedError | undefined> {
  if (
    !(error instanceof ReplyRunLifecycleAdmissionBlockedError) ||
    !claim ||
    claim.operation ||
    !deferSessionControllerClaimBeforeExecution(claim)
  ) {
    return undefined;
  }
  releaseSessionControllerClaim(claim);
  await claim.settlement.promise;
  return error;
}
