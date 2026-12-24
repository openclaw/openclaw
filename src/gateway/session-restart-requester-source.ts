import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import {
  readReplyOperationAdmittedTurn,
  readReplyOperationPermissionCeiling,
} from "../sessions/session-controller.message-injection.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import {
  captureOrdinaryOperatorRecoverySource,
  captureRunToolLimits,
} from "./operator-run-recovery-source.js";

export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    // A run started by a restricted session resumes under that session's ceiling.
    const permissionCeiling = readReplyOperationPermissionCeiling(operation);
    const turn = readReplyOperationAdmittedTurn(operation);
    const toolLimits = captureRunToolLimits(turn?.run, turn?.toolsAllow);
    const capture = (authority: Parameters<typeof captureOrdinaryOperatorRecoverySource>[0]) => {
      const source: QueuedOperatorRecoverySource = captureOrdinaryOperatorRecoverySource(
        authority,
      ) ?? { kind: "unavailable", reason: "no-source" };
      return {
        ...source,
        ...(permissionCeiling && { permissionCeiling }),
        ...(toolLimits && { toolLimits }),
      };
    };
    const requester = operation.personalToolParticipants?.resolve(undefined, {
      allowTurnOwner: () => true,
    });
    if (requester) {
      return capture(requester.operatorAuthority);
    }
    const claim = getSessionControllerEntryForOperation(operation).mailbox?.claim;
    if (claim?.operation !== operation || claim.released || claim.releaseRequested) {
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
