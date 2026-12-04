import { releaseCompletionCustody } from "./native-subagent-admission-custody.js";
import {
  codexNativeSubagentRunId,
  sameNativeAssignment,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import type { CodexNativeSubagentDeliveryReceipts } from "./native-subagent-delivery-receipts.js";
import type {
  ChildState,
  KnownChild,
  NativeTurnObservation,
  ParentState,
} from "./native-subagent-monitor-types.js";
import { matchesNativeAssignmentLifecycle } from "./native-subagent-pending-assignments.js";

export type ObservedReceiver = { nativeTurnId: string; result: string; settled: boolean };

type ReceiverDependencies = {
  knownChildren: Map<string, KnownChild>;
  parentStates: ReadonlyMap<string, ParentState>;
  childStates: ReadonlyMap<string, ChildState>;
  retiredParentStates: WeakSet<ParentState>;
  isCurrentParent: (state: ParentState) => boolean;
  hasChildCustody: (state: ParentState, threadId: string) => boolean;
  registerAgentPath: (state: ParentState, threadId: string, agentPath: string) => void;
  refreshWaitDependency: (state: ParentState, threadId: string) => void;
};

export function createCodexNativeSubagentReceiver(deps: ReceiverDependencies) {
  function resolveChildReceiptOwner(
    state: ParentState,
    childThreadId: string,
  ): CodexNativeSubagentDeliveryReceipts {
    const known = deps.knownChildren.get(childThreadId);
    return known?.parent === state ? known.deliveryReceipts : state.deliveryReceipts;
  }

  /** Read-only eligibility; transferring observation still needs fresh native lineage. */
  function canPrepareReceiverChild(state: ParentState, threadId: string): boolean {
    const child = deps.knownChildren.get(threadId);
    const previous = child?.parent ?? deps.parentStates.get(threadId);
    if (previous === state) {
      return true;
    }
    if (
      !deps.isCurrentParent(state) ||
      (child &&
        (!child.assignment.terminal ||
          child.pendingTurns.length > 0 ||
          deps.hasChildCustody(child.parent, threadId)))
    ) {
      return false;
    }
    if (!previous) {
      return true;
    }
    if (
      deps.retiredParentStates.has(previous) ||
      !state.requesterSessionKey ||
      previous.requesterSessionKey !== state.requesterSessionKey ||
      !previous.historyOwner ||
      !state.historyOwner ||
      !matchesNativeAssignmentLifecycle(previous.historyOwner, state.historyOwner) ||
      ![...state.owners.values()].some((owner) => owner.completionCustody?.isCurrent())
    ) {
      return false;
    }
    try {
      state.assignmentStore?.assertCurrent();
      return true;
    } catch {
      return false;
    }
  }

  function prepareReceiverChild(
    state: ParentState,
    threadId: string,
    nativeParentThreadId?: string,
  ): boolean {
    if (!canPrepareReceiverChild(state, threadId)) {
      return false;
    }
    const known = deps.knownChildren.get(threadId);
    if (!known || known.parent === state) {
      return true;
    }
    if (nativeParentThreadId !== known.nativeParentThreadId) {
      return false;
    }
    // Only admitted input with freshly read lineage can transfer observation.
    // Earlier results retain their original child state, custody, and receipts.
    known.parent = state;
    for (const agentPath of known.agentPaths) {
      deps.registerAgentPath(state, threadId, agentPath);
    }
    return true;
  }

  function restoreKnownChild(
    state: ParentState,
    assignment: NativeSubagentAssignment,
    observedTurns: readonly NativeTurnObservation[] = [],
    terminal = false,
    preInputTurnId?: string | null,
  ): void {
    const currentIndex = observedTurns.findIndex((turn) => turn.turnId === assignment.nativeTurnId);
    const pendingTurns: KnownChild["pendingTurns"] = observedTurns
      .filter((turn, index) => index > currentIndex && turn.turnId !== assignment.nativeTurnId)
      .map((turn, index, turns) => ({
        turnId: turn.turnId,
        state: turn.state === "active" && index < turns.length - 1 ? undefined : turn.state,
      }));
    const previous = deps.knownChildren.get(assignment.childThreadId);
    const retainedPending = previous?.pendingTurns.filter((pending) => pending.modelSource) ?? [];
    for (const retained of retainedPending) {
      const recovered = pendingTurns.find((pending) => pending.turnId === retained.turnId);
      if (recovered) {
        recovered.modelSource = retained.modelSource;
        recovered.completionCustody = retained.completionCustody;
        retained.completionCustody = undefined;
      } else {
        pendingTurns.push(retained);
      }
    }
    for (const pending of previous?.pendingTurns ?? []) {
      if (!pendingTurns.includes(pending)) {
        releaseCompletionCustody(pending);
      }
    }
    deps.knownChildren.set(assignment.childThreadId, {
      preInputTurnId,
      configurationQualification: previous?.configurationQualification,
      parent: state,
      nativeParentThreadId:
        deps.childStates.get(assignment.runId)?.nativeParentThreadId ?? state.parentThreadId,
      deliveryReceipts: resolveChildReceiptOwner(state, assignment.childThreadId),
      assignment: { ...assignment, terminal },
      turnId: pendingTurns.at(-1)?.turnId ?? assignment.nativeTurnId,
      observedTurns: new Map(
        [
          ...new Set(
            [assignment.nativeTurnId, ...observedTurns.map((turn) => turn.turnId)].filter(
              (id): id is string => Boolean(id),
            ),
          ),
        ].map((turnId) => [
          turnId,
          {
            ...(pendingTurns.some((turn) => turn.turnId === turnId)
              ? { awaitingInteraction: true as const }
              : {}),
            state: observedTurns.find((turn) => turn.turnId === turnId)?.state,
          },
        ]),
      ),
      pendingTurns,
      agentPaths:
        deps.knownChildren.get(assignment.childThreadId)?.agentPaths ??
        new Set([assignment.childThreadId]),
    });
    if (!previous || !sameNativeAssignment(previous.assignment, assignment)) {
      deps.refreshWaitDependency(state, assignment.childThreadId);
    }
  }

  function restoreObservedReceiver(
    state: ParentState,
    childThreadId: string,
    predecessor: ObservedReceiver | null,
    agentPath?: string,
  ): void {
    const runId = codexNativeSubagentRunId(childThreadId);
    const settled = predecessor?.settled;
    const nativeTurnId = predecessor?.nativeTurnId;
    restoreKnownChild(
      state,
      { runId, childThreadId, nativeTurnId: settled ? nativeTurnId : undefined },
      [],
      settled,
      settled ? undefined : (nativeTurnId ?? null),
    );
    // Keep a delayed receipt for the previous result separate from the next assignment.
    if (predecessor) {
      state.deliveryReceipts.record(
        settled ? runId : codexNativeSubagentRunId(childThreadId, nativeTurnId),
        [childThreadId],
        predecessor.result,
      );
    }
    if (agentPath) {
      deps.registerAgentPath(state, childThreadId, agentPath);
    }
  }

  return {
    resolveChildReceiptOwner,
    canPrepareReceiverChild,
    prepareReceiverChild,
    restoreKnownChild,
    restoreObservedReceiver,
  };
}
