import { matchesNativeAssignment } from "./native-subagent-assignment.js";
import type {
  ChildState,
  ParentOwner,
  ParentState,
  SubmissionCustody,
} from "./native-subagent-monitor-types.js";
import type {
  NativeSubagentSubmissionCall,
  NativeSubmissionCallDependencies,
} from "./native-subagent-submission-call.js";

export function ownsSubmission(custody: SubmissionCustody, child: ChildState): boolean {
  return custody.promotedChild
    ? custody.promotedChild === child
    : matchesNativeAssignment(child, custody.receipt.childThreadId, custody.receipt.submissionId);
}

export function acknowledgedWaitChild(
  state: ParentState,
  owner: ParentOwner,
  id: string,
  lookup: Pick<NativeSubmissionCallDependencies, "knownChildren" | "currentChild">,
  pending: ReadonlyMap<string, SubmissionCustody> | undefined,
  calls: ReadonlyMap<string, NativeSubagentSubmissionCall> | undefined,
): ChildState | undefined {
  const known = lookup.knownChildren.get(id);
  const child = lookup.currentChild(id);
  if (
    known?.parent !== state ||
    known.pendingTurns.length ||
    !child?.terminal ||
    !child.nativeTurnId ||
    known.assignment.nativeTurnId !== child.nativeTurnId ||
    (known.turnId && known.turnId !== child.nativeTurnId) ||
    child.nativeParentThreadId !== state.parentThreadId ||
    child.pendingCompletion?.status !== "succeeded"
  ) {
    return undefined;
  }
  let acknowledged = false;
  for (const entry of pending?.values() ?? []) {
    if (entry.receipt.childThreadId !== id) {
      continue;
    }
    if (entry.phase === "captured" || entry.phase === "detached") {
      return undefined;
    }
    if (
      entry.phase === "promoting" &&
      entry.owner === owner &&
      entry.receipt.submissionId === child.nativeTurnId &&
      ownsSubmission(entry, child)
    ) {
      acknowledged = true;
    }
  }
  for (const call of calls?.values() ?? []) {
    if (!call.closed && call.targets.some((target) => target.childThreadId === id)) {
      return undefined;
    }
  }
  return acknowledged ? child : undefined;
}
