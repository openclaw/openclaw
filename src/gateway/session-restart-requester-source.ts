import type { ReplyOperation } from "../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../sessions/session-controller.identity.js";
import { readReplyOperationPermissionCeiling } from "../sessions/session-controller.message-injection.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureOrdinaryOperatorRecoverySource } from "./operator-run-recovery-source.js";

export function captureSessionWakeOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  const claim = operation && getSessionControllerEntryForOperation(operation).mailbox?.claim;
  if (claim?.operation !== operation) {
    return undefined;
  }
  const run = claim?.sources[0]?.run;
  const provenance = run?.inputProvenance;
  return !run?.scheduledAutomation &&
    provenance?.kind === "internal_system" &&
    (provenance.sourceTool === "exec" || provenance.sourceTool === "tool_handoff")
    ? captureSessionRestartOperatorSource(operation)
    : undefined;
}

export function captureSessionRestartOperatorSource(
  operation: ReplyOperation | undefined,
): QueuedOperatorRecoverySource | undefined {
  if (!operation) {
    return undefined;
  }
  try {
    // A run started by a restricted session resumes under that session's ceiling.
    const permissionCeiling = readReplyOperationPermissionCeiling(operation);
    const capture = (authority: Parameters<typeof captureOrdinaryOperatorRecoverySource>[0]) => {
      const source: QueuedOperatorRecoverySource = captureOrdinaryOperatorRecoverySource(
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
