import { CodexNativeSubagentAdmissionCustody } from "./native-subagent-admission-custody.js";
import type {
  NativeDescendantCancellation,
  ParentOwner,
  ParentState,
} from "./native-subagent-monitor-types.js";
export type CancellationReservation = {
  params: NativeDescendantCancellation;
  accepted: boolean;
  lateAdmission: boolean;
};

export function markLateAdmission(
  reservation: CancellationReservation | undefined,
  owner: ParentOwner | undefined,
  matchesReservation: boolean,
): boolean {
  if (owner?.descendantsCancelled || (reservation?.accepted && matchesReservation)) {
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
