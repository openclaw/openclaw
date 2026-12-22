import { CodexNativeSubagentAdmissionCustody } from "./native-subagent-admission-custody.js";
import type {
  NativeDescendantCancellation,
  ParentOwner,
  ParentState,
} from "./native-subagent-monitor-types.js";
export function childAdmissionCancelled(
  reservation:
    | { params: NativeDescendantCancellation; accepted: boolean; lateAdmission: boolean }
    | undefined,
  state: ParentState,
  owner?: ParentOwner,
  history = state.historyOwner,
): boolean {
  const requestMatches = reservation?.params.acceptsRequest(owner?.requestCustody) === true;
  const generationMatches =
    (owner ? owner.requesterSessionId : history?.sessionId) === reservation?.params.sessionId &&
    (owner ? owner.requesterLifecycleRevision : history?.lifecycleRevision) ===
      reservation?.params.lifecycleRevision;
  if (
    owner?.descendantsCancelled ||
    (reservation?.accepted && generationMatches && requestMatches)
  ) {
    if (reservation) {
      reservation.lateAdmission = true;
    }
    return true;
  }
  return false;
}

export function rejectPendingDirectChild(
  admissionCustody: CodexNativeSubagentAdmissionCustody,
  state: ParentState,
  childThreadId: string,
  reason: string,
): void {
  if (
    [...admissionCustody.entries.values()]
      .flat()
      .some(
        (evidence) =>
          evidence.kind === "interaction" &&
          evidence.parentThreadId === state.parentThreadId &&
          evidence.childThreadId === childThreadId,
      )
  ) {
    // The ended turn cannot reject hooks waiting for an accepted follow-up.
    return;
  }
  for (const owner of state.owners.values()) {
    owner.rejectPendingDirectChild?.(childThreadId, reason);
  }
}
