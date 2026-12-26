import { isDeepStrictEqual } from "node:util";
import type { CodexNativeSubagentHistoryOwner } from "./native-subagent-history-owner.js";
import {
  matchesNativeAssignmentReceipt,
  mutateNativePendingAssignments,
  type CodexNativeSubagentPendingAssignment,
} from "./native-subagent-pending-assignments.js";
import {
  mutateCodexNativeSubagentSubmissions,
  readCodexNativeSubagentSubmissions,
  matchesCodexNativeSubagentSubmissionOwner,
  type CodexNativeSubagentSubmission,
  type CodexNativeSubagentSubmissions,
} from "./native-subagent-submission.js";
import {
  matchesCodexNativeSubagentSubmissionBinding,
  ownsStoredSessionGeneration,
  type CodexAppServerBindingIdentity,
  type StoredCodexAppServerBinding,
} from "./session-binding-record.js";

export type CodexNativeSubagentBindingMutation =
  | {
      kind: "record-native-subagent-assignment";
      firstTurn?: CodexNativeSubagentPendingAssignment;
      mode?: "complete";
      recoverAdmission?: true;
      owner: CodexNativeSubagentHistoryOwner;
      assignment: CodexNativeSubagentPendingAssignment;
    }
  | {
      kind: "consume-native-subagent-assignment";
      owner: CodexNativeSubagentHistoryOwner;
      assignment: CodexNativeSubagentPendingAssignment;
      undelivered?: true;
      acknowledge?: true;
      supersededBy?: CodexNativeSubagentPendingAssignment;
      retiredTurnId?: string;
      consumedSuccessor?: true;
    }
  | {
      kind: "record-native-subagent-submission";
      owner: CodexNativeSubagentHistoryOwner;
      receipt: CodexNativeSubagentSubmission;
    }
  | {
      kind: "consume-native-subagent-submission";
      owner: CodexNativeSubagentHistoryOwner;
      receipt: CodexNativeSubagentSubmission;
    };

export function mutateNativeSubagentBinding({
  identity,
  current,
  mutation,
  assertCurrent,
}: {
  identity: CodexAppServerBindingIdentity;
  current: StoredCodexAppServerBinding | undefined;
  mutation: CodexNativeSubagentBindingMutation;
  assertCurrent: (() => void) | undefined;
}): { result: boolean; next?: StoredCodexAppServerBinding } {
  const isAssignment =
    mutation.kind === "record-native-subagent-assignment" ||
    mutation.kind === "consume-native-subagent-assignment";
  if (!assertCurrent) {
    const operation = isAssignment ? "assignment" : "subagent submission";
    throw new Error(`Codex native ${operation} mutation requires current authority.`);
  }
  assertCurrent();
  if (
    current?.state !== "active" ||
    !ownsStoredSessionGeneration(identity, current) ||
    (identity.kind === "session" && mutation.owner.sessionId !== identity.sessionId) ||
    !matchesCodexNativeSubagentSubmissionBinding(current.binding, mutation.owner)
  ) {
    return { result: false };
  }
  if (isAssignment) {
    const { supersededBy, retiredTurnId, consumedSuccessor, acknowledge } =
      mutation.kind === "consume-native-subagent-assignment" ? mutation : {};
    const recovery =
      mutation.kind === "record-native-subagent-assignment" &&
      mutation.mode === "complete" &&
      mutation.recoverAdmission
        ? readCodexNativeSubagentSubmissions(current.nativeSubagentSubmissions)
        : undefined;
    const changed = mutateNativePendingAssignments({
      recoverAdmission: Boolean(
        recovery &&
        matchesCodexNativeSubagentSubmissionOwner(recovery.owner, mutation.owner) &&
        recovery.receipts.some((row) => isDeepStrictEqual(row, mutation.assignment.submission)),
      ),
      firstTurn:
        mutation.kind === "record-native-subagent-assignment" ? mutation.firstTurn : undefined,
      supersededBy,
      retiredTurnId,
      consumedSuccessor,
      acknowledge,
      acknowledgements: current.nativeSubagentAcknowledgements,
      current: current.nativeSubagentAssignments,
      owner: mutation.owner,
      assignment: mutation.assignment,
      consume: mutation.kind === "consume-native-subagent-assignment",
      mode: mutation.kind === "record-native-subagent-assignment" ? mutation.mode : undefined,
    });
    if (!changed.applied) {
      return {
        result:
          mutation.kind === "consume-native-subagent-assignment" &&
          mutation.undelivered === true &&
          changed.absent === true,
      };
    }
    const {
      nativeSubagentAssignments: _previous,
      nativeSubagentAcknowledgements: _acknowledgements,
      ...bindingOwner
    } = current;
    const retired = changed.consumed;
    if (retired && supersededBy) {
      if (retired.submission && bindingOwner.nativeSubagentSubmissions !== undefined) {
        const consumed = mutateCodexNativeSubagentSubmissions({
          current: bindingOwner.nativeSubagentSubmissions,
          owner: mutation.owner,
          receipt: retired.submission,
          consume: true,
        });
        if (!consumed.applied) {
          return { result: false };
        }
        delete bindingOwner.nativeSubagentSubmissions;
        if (consumed.next) {
          bindingOwner.nativeSubagentSubmissions = consumed.next;
        }
      }
      const submissions = readCodexNativeSubagentSubmissions(
        bindingOwner.nativeSubagentSubmissions,
      );
      if (
        submissions &&
        (!matchesCodexNativeSubagentSubmissionOwner(submissions.owner, mutation.owner) ||
          submissions.receipts.some(
            (entry) =>
              entry.childThreadId === retired.childThreadId &&
              (entry.submissionId === retiredTurnId ||
                (entry.submissionId === supersededBy.nativeTurnId &&
                  !isDeepStrictEqual(entry, supersededBy.submission))),
          ))
      ) {
        return { result: false };
      }
    } else if (
      retired &&
      mutation.kind === "consume-native-subagent-assignment" &&
      (mutation.undelivered || retired.recordedCompletion)
    ) {
      let submissions: CodexNativeSubagentSubmissions | undefined;
      try {
        submissions = readCodexNativeSubagentSubmissions(bindingOwner.nativeSubagentSubmissions);
      } catch {}
      if (
        submissions &&
        matchesCodexNativeSubagentSubmissionOwner(submissions.owner, mutation.owner)
      ) {
        // Once the saved result is consumed, its receipt must not revive the
        // same turn on restart. Retire both in this binding write.
        const receipts = submissions.receipts.filter(
          (receipt) => !matchesNativeAssignmentReceipt(retired, receipt),
        );
        delete bindingOwner.nativeSubagentSubmissions;
        if (receipts.length) {
          bindingOwner.nativeSubagentSubmissions = { ...submissions, receipts };
        }
      }
    }
    return {
      result: true,
      next: {
        ...bindingOwner,
        ...(changed.next ? { nativeSubagentAssignments: changed.next } : {}),
        ...(changed.acknowledgements
          ? { nativeSubagentAcknowledgements: changed.acknowledgements }
          : {}),
      },
    };
  }
  const changed = mutateCodexNativeSubagentSubmissions({
    current: current.nativeSubagentSubmissions,
    owner: mutation.owner,
    receipt: mutation.receipt,
    consume: mutation.kind === "consume-native-subagent-submission",
  });
  if (!changed.applied) {
    return { result: false };
  }
  const { nativeSubagentSubmissions: _previous, ...bindingOwner } = current;
  return {
    result: true,
    next: {
      ...bindingOwner,
      ...(changed.next ? { nativeSubagentSubmissions: changed.next } : {}),
    },
  };
}
