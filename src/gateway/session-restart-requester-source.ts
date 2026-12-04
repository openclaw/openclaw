import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";

/** Capture the interrupted execution's source, never a later steering participant. */
export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return (
        captureQueuedOperatorRecoverySource(requester.operatorAuthority) ?? {
          kind: "unavailable",
          reason: "no-source",
        }
      );
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    const sources =
      claim?.operation === operation && !claim.released && !claim.releaseRequested
        ? claim.sources
        : [];
    return sources.length === 1
      ? (captureQueuedOperatorRecoverySource(sources[0]?.operatorAuthority) ?? {
          kind: "unavailable",
          reason: "no-source",
        })
      : { kind: "unavailable", reason: "no-source" };
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}
