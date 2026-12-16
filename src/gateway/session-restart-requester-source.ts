import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";

export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    const claim = readActiveClaim(operation);
    // A run started by a restricted session resumes under that session's ceiling.
    const permissionCeiling = claim?.inputs.find((input) => input.sourceAdapter?.permissionCeiling)
      ?.sourceAdapter?.permissionCeiling;
    const capture = (authority: Parameters<typeof captureQueuedOperatorRecoverySource>[0]) => {
      const source: QueuedOperatorRecoverySource = captureQueuedOperatorRecoverySource(
        authority,
      ) ?? { kind: "unavailable", reason: "no-source" };
      return permissionCeiling ? { ...source, permissionCeiling } : source;
    };
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return capture(requester.operatorAuthority);
    }
    if (!claim) {
      return { kind: "unavailable", reason: "no-source" };
    }
    const sources = claim.sources;
    return capture(
      sources.length === 1
        ? sources[0]?.operatorAuthority
        : sources.length === 0 && claim.inputs.length === 1
          ? claim.inputs[0]?.sourceAdapter?.admittedOperatorAuthority
          : undefined,
    );
  } catch {
    return { kind: "unavailable", reason: "no-source" };
  }
}

function readActiveClaim(operation: ReplyOperation) {
  try {
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    return claim?.operation === operation && !claim.released && !claim.releaseRequested
      ? claim
      : undefined;
  } catch {
    return undefined;
  }
}
