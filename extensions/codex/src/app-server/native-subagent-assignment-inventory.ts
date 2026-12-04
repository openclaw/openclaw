import { isDeepStrictEqual } from "node:util";
import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { defineCodexBuildState } from "../build-state.js";
import {
  codexNativeSubagentRunId,
  matchesNativeAssignment,
  sameNativeAssignment,
} from "./native-subagent-assignment.js";
import { assertHistoryOwnerMatchesRegistration } from "./native-subagent-history-owner.js";
import type { CodexNativeSubagentHistoryRecovery } from "./native-subagent-history-recovery.js";
import type {
  ChildState,
  NativeSubagentsReadRequest,
  NativeSubagentsSnapshot,
  ParentOwner,
  ParentState,
  ThreadRecovery,
} from "./native-subagent-monitor-types.js";
import {
  matchesNativeAssignmentLifecycle,
  type CodexNativeSubagentPendingAssignment,
} from "./native-subagent-pending-assignments.js";
import type { CodexNativeSubagentSubmission } from "./native-subagent-submission.js";
import type { CodexTurn } from "./protocol.js";

export const MAX_NATIVE_SUBAGENT_OBSERVATIONS = 128;

type DetachedRead = {
  state: ParentState;
  receipt: CodexNativeSubagentSubmission;
  clientId: string;
  assertRunning?: () => void;
};

// Only the read can be cancelled across monitors. Each keeps its own completion authority.
const detachedReads = defineCodexBuildState(
  "openclaw.codexNativeSubagentDetachedReads",
  () => new Map<AbortController, DetachedRead>(),
)();

export function watchDetachedSubmission(
  state: ParentState,
  receipt: CodexNativeSubagentSubmission,
  clientId: string,
) {
  const controller = new AbortController();
  const read: DetachedRead = { state, receipt, clientId };
  detachedReads.set(controller, read);
  return {
    signal: controller.signal,
    setRunning(assertRunning?: () => void) {
      read.assertRunning = assertRunning;
    },
    [Symbol.dispose]: () => detachedReads.delete(controller),
  };
}

export async function readDetachedNativeSubagents(
  request: NativeSubagentsReadRequest,
  clientId: string,
): Promise<NativeSubagentsSnapshot> {
  const watchers = [...detachedReads].filter(
    ([controller, read]) =>
      read.assertRunning &&
      !controller.signal.aborted &&
      read.clientId === clientId &&
      read.state.agentId === request.agentId &&
      read.state.requesterSessionKey === request.sessionKey &&
      read.state.requesterStorePath === request.storePath &&
      isDeepStrictEqual(read.state.historyOwner, request.historyOwner),
  );
  const first = watchers[0];
  if (!first) {
    return undefined;
  }
  const pending = await first[1].state.assignmentStore?.read();
  request.assertCurrent();
  const children: NonNullable<NativeSubagentsSnapshot>["children"] = [];
  for (const [controller, read] of watchers) {
    if (
      !read.assertRunning ||
      controller.signal.aborted ||
      !detachedReads.has(controller) ||
      !pending?.some(
        (entry) =>
          !entry.recordedCompletion &&
          entry.nativeParentThreadId === request.parentThreadId &&
          isDeepStrictEqual(entry.owner, request.historyOwner) &&
          isDeepStrictEqual(entry.submission, read.receipt),
      )
    ) {
      continue;
    }
    try {
      read.assertRunning();
    } catch {
      continue;
    }
    const id = read.receipt.childThreadId;
    if (children.some((child) => child.id === id)) {
      continue;
    }
    if (children.length === MAX_NATIVE_SUBAGENT_OBSERVATIONS) {
      return { coverage: "live", children, truncated: true };
    }
    children.push({ id, label: id.slice(0, 256), status: "running" });
  }
  return children.length ? { coverage: "live", children, truncated: false } : undefined;
}

function stopDetachedReads(
  state: ParentState,
  child: ChildState,
  receipt: CodexNativeSubagentSubmission,
) {
  if (
    !state.requesterSessionKey ||
    child.nativeParentThreadId !== state.parentThreadId ||
    child.parentThreadId !== state.parentThreadId ||
    child.nativeTurnId !== receipt.submissionId ||
    child.nativeTurnState !== "active" ||
    child.terminal ||
    child.subscriptionClosed ||
    child.cancellationRequested ||
    child.cancelledModelTurnId === receipt.submissionId ||
    !child.completionCustody?.isCurrent() ||
    !isDeepStrictEqual(child.historyOwner, state.historyOwner)
  ) {
    return;
  }
  for (const [controller, reader] of detachedReads) {
    if (
      reader.state.requesterSessionKey === state.requesterSessionKey &&
      reader.state.requesterStorePath === state.requesterStorePath &&
      isDeepStrictEqual(reader.state.historyOwner, child.historyOwner) &&
      isDeepStrictEqual(reader.receipt, receipt)
    ) {
      controller.abort();
    }
  }
}

/** Pending locators live with the existing binding, not in a parallel task ledger. */
export class CodexNativeSubagentAssignmentInventory {
  private readonly writes = new Map<ParentState, Promise<void>>();
  private readonly snapshots = new WeakMap<ChildState, string>();
  private readonly acknowledged = new WeakSet<ChildState>();

  constructor(
    private readonly dependencies: {
      assertCurrent: (state: ParentState) => void;
      isCurrent: (state: ParentState) => boolean;
      history: Pick<
        CodexNativeSubagentHistoryRecovery,
        "isNativeChildThread" | "readLatestTurn" | "read"
      >;
      restore: (
        state: ParentState,
        assignment: CodexNativeSubagentPendingAssignment,
        recovery: ThreadRecovery,
        custody: AgentHarnessCompletionCustody,
      ) => Promise<ChildState | undefined>;
      onSettled: (state: ParentState) => void;
    },
  ) {}

  hasWrites(state: ParentState): boolean {
    return this.writes.has(state);
  }

  async drain(state: ParentState): Promise<void> {
    while (this.writes.has(state)) {
      await this.writes.get(state);
    }
  }

  /** New inference authority may escape only after its exact locator commits. */
  recordExecution(
    state: ParentState,
    assignment: CodexNativeSubagentPendingAssignment,
    assertCurrent: () => void,
  ): Promise<void> {
    const store = state.assignmentStore;
    if (!store) {
      throw new Error("Native model execution has no assignment persistence owner.");
    }
    return this.enqueue(state, async () => {
      const assertAdmission = () => {
        this.dependencies.assertCurrent(state);
        assertCurrent();
      };
      assertAdmission();
      if (!(await store.record(assignment, assertAdmission))) {
        throw new Error("Native model execution assignment was not persisted.");
      }
      assertAdmission();
    });
  }

  recordSubmission(
    state: ParentState,
    submission: CodexNativeSubagentSubmission,
    nativeParentThreadId: string,
  ): void {
    if (!state.historyOwner || !state.assignmentStore) {
      return;
    }
    const assignment: CodexNativeSubagentPendingAssignment = {
      runId: codexNativeSubagentRunId(submission.childThreadId, submission.submissionId),
      childThreadId: submission.childThreadId,
      nativeTurnId: submission.submissionId,
      nativeParentThreadId,
      owner: state.historyOwner,
      submission,
    };
    void this.enqueue(state, async () => {
      if (
        !(await state.assignmentStore?.record(assignment, () =>
          this.dependencies.assertCurrent(state),
        ))
      ) {
        throw new Error("Native submission inventory binding changed before persistence.");
      }
    });
  }

  record(state: ParentState, child: ChildState): void {
    const assignment = this.fact(child);
    if (
      !assignment ||
      !state.assignmentStore ||
      child.completionDelivery?.isConsumed() ||
      child.completionDelivery?.isRetiring() ||
      child.subscriptionClosed
    ) {
      return;
    }
    const snapshot = JSON.stringify(assignment);
    if (this.snapshots.get(child) === snapshot) {
      return;
    }
    this.snapshots.set(child, snapshot);
    void this.enqueue(state, async () => {
      try {
        const applied = await state.assignmentStore?.record(assignment, () =>
          this.dependencies.assertCurrent(state),
        );
        if (!applied) {
          throw new Error("Native assignment binding changed before persistence.");
        }
      } catch (error) {
        this.snapshots.delete(child);
        throw error;
      }
    });
  }

  settle(state: ParentState, child: ChildState): void {
    const assignment = this.fact(child);
    // Disconnection and interrupted execution leave locators for registration.
    if (
      !assignment ||
      !state.assignmentStore ||
      this.acknowledged.has(child) ||
      (!child.completionDelivery?.isConsumed() &&
        (!child.subscriptionClosed || child.pendingCompletion))
    ) {
      return;
    }
    void this.enqueue(state, async () => {
      await state.assignmentStore?.consume(assignment, () =>
        this.dependencies.assertCurrent(state),
      );
    });
  }

  abandon(state: ParentState, child: ChildState, assertCurrent: () => void): Promise<void> {
    return this.enqueue(state, async () => {
      const assignment = this.fact(child);
      if (!assignment || !state.assignmentStore || !child.pendingCompletion) {
        return;
      }
      if (
        !(await state.assignmentStore.consume(
          assignment,
          () => {
            this.dependencies.assertCurrent(state);
            assertCurrent();
          },
          { status: child.pendingCompletion.status },
        ))
      ) {
        throw new Error("Undeliverable native assignment was not retired.");
      }
    });
  }

  async settleNestedCompletion(
    state: ParentState,
    child: ChildState,
    assertCurrent: () => void,
  ): Promise<boolean> {
    const owner = child.historyOwner;
    if (
      !owner ||
      owner.parentThreadId === child.nativeParentThreadId ||
      !(await this.dependencies.history.isNativeChildThread(child.nativeParentThreadId))
    ) {
      return false;
    }
    // Codex delivers to the immediate native parent. The root still owns the
    // saved locator, but must not receive a second copy of a grandchild's result.
    await this.acknowledge(state, child, () => {
      assertCurrent();
      assertHistoryOwnerMatchesRegistration(owner, state.historyOwner, owner.parentThreadId, true);
    });
    child.completionDelivery?.consume();
    child.pendingCompletion = undefined;
    return true;
  }

  acknowledge(state: ParentState, child: ChildState, assertCurrent: () => void): Promise<void> {
    return this.enqueue(state, async () => {
      const assertAdmission = () => {
        this.dependencies.assertCurrent(state);
        assertCurrent();
      };
      assertAdmission();
      const assignment = this.fact(child);
      if (!assignment || !state.assignmentStore || this.acknowledged.has(child)) {
        return;
      }
      if (!(await state.assignmentStore.consume(assignment, assertAdmission))) {
        throw new Error("Native assignment was not acknowledged.");
      }
      // Remember a committed acknowledgement even if the following authority read fails.
      this.acknowledged.add(child);
      assertAdmission();
    });
  }

  async restore(state: ParentState, owner: ParentOwner): Promise<void> {
    const store = state.assignmentStore;
    const current = state.historyOwner;
    // Matching IDs identify history, not permission to resume delivery. Capture
    // a fresh host-issued capability at registration before any asynchronous read.
    if (!store || !current || !owner.completionCustody?.isCurrent()) {
      return;
    }
    const custody = owner.completionCustody.retain();
    try {
      await this.drain(state);
      const assignments = await store.read();
      if (!this.dependencies.isCurrent(state) || !custody.isCurrent()) {
        return;
      }
      let latest: Promise<CodexTurn | undefined> | undefined;
      const canReadParent = () =>
        this.dependencies.isCurrent(state) &&
        state.assignmentStore === store &&
        custody.isCurrent() &&
        !owner.descendantsCancelled &&
        [...state.owners.values()].includes(owner);
      const readParentTurn = async () => {
        if (!canReadParent()) {
          return undefined;
        }
        store.assertCurrent();
        return (latest ??= this.dependencies.history.readLatestTurn(state.parentThreadId));
      };
      for (const assignment of assignments) {
        if (!matchesNativeAssignmentLifecycle(assignment.owner, current)) {
          continue;
        }
        const initialAssignment = matchesNativeAssignment(assignment, assignment.childThreadId);
        const canRecoverWait =
          initialAssignment &&
          assignment.nativeParentThreadId === state.parentThreadId &&
          assignment.owner.parentThreadId === state.parentThreadId;
        const recovery = await this.dependencies.history.read(
          { ...assignment, nativeTurnId: assignment.nativeTurnId },
          {
            resumeInterrupted: assignment.recordedCompletion === undefined,
            predecessorNativeTurnId: assignment.submission?.predecessorNativeTurnId,
            recordedCompletion: assignment.recordedCompletion,
            initialAssignment,
            readParentTurn: canRecoverWait ? readParentTurn : undefined,
          },
        );
        const pending = await store.read();
        if (!this.dependencies.isCurrent(state) || !custody.isCurrent()) {
          return;
        }
        if (!recovery || recovery.parentThreadId !== assignment.nativeParentThreadId) {
          continue;
        }
        const surviving = pending.find(
          (entry) =>
            entry.childThreadId === assignment.childThreadId &&
            entry.nativeParentThreadId === assignment.nativeParentThreadId &&
            matchesNativeAssignmentLifecycle(entry.owner, assignment.owner) &&
            ((entry.nativeTurnId === assignment.nativeTurnId &&
              (entry.nativeTurnId !== undefined || sameNativeAssignment(entry, assignment))) ||
              (recovery.nativeTurnId !== undefined &&
                entry.nativeTurnId === recovery.nativeTurnId &&
                (assignment.nativeTurnId === undefined ||
                  sameNativeAssignment(entry, assignment)))),
        );
        if (surviving) {
          if (
            recovery.waitReceipt &&
            (!canReadParent() ||
              !sameNativeAssignment(surviving, assignment) ||
              surviving.owner.parentThreadId !== state.parentThreadId ||
              surviving.recordedCompletion ||
              pending.some(
                (other) => other !== surviving && other.childThreadId === assignment.childThreadId,
              ))
          ) {
            recovery.waitReceipt = undefined;
          }
          const child = await this.dependencies.restore(state, surviving, recovery, custody);
          const receipt = surviving.submission;
          if (
            detachedReads.size &&
            receipt &&
            recovery.nativeTurnState === "active" &&
            recovery.nativeTurnId === receipt.submissionId &&
            child &&
            sameNativeAssignment(child, surviving) &&
            isDeepStrictEqual(surviving.owner, current) &&
            canReadParent()
          ) {
            store.assertCurrent();
            stopDetachedReads(state, child, receipt);
          }
          // Restoring one child can queue binding writes needed by the next read's authority.
          await this.drain(state);
        }
      }
    } catch (error) {
      embeddedAgentLog.warn("Native pending assignments remain for reconciliation", {
        error: formatErrorMessage(error),
      });
    } finally {
      custody.release();
    }
  }

  private fact(child: ChildState): CodexNativeSubagentPendingAssignment | undefined {
    return child.historyOwner
      ? {
          runId: child.runId,
          childThreadId: child.childThreadId,
          ...(child.nativeTurnId ? { nativeTurnId: child.nativeTurnId } : {}),
          nativeParentThreadId: child.nativeParentThreadId,
          owner: child.historyOwner,
        }
      : undefined;
  }

  private enqueue(state: ParentState, operation: () => Promise<void>): Promise<void> {
    const recorded = (this.writes.get(state) ?? Promise.resolve()).then(operation);
    const pending = recorded.catch((error: unknown) => {
      embeddedAgentLog.warn("Native assignment durability could not be updated", {
        error: formatErrorMessage(error),
      });
    });
    this.writes.set(state, pending);
    void pending.then(() => {
      if (this.writes.get(state) === pending) {
        this.writes.delete(state);
      }
      this.dependencies.onSettled(state);
    });
    // Observation keeps its warning/settlement path; execution admission awaits
    // the original acknowledgment, so the queue's catch cannot grant authority.
    return recorded;
  }
}
