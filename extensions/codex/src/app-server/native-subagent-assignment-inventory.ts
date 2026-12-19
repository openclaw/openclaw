import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  codexNativeSubagentRunId,
  findCodexNativeSuccessorTurn,
} from "./native-subagent-assignment.js";
import { assertHistoryOwnerMatchesRegistration } from "./native-subagent-history-owner.js";
import type {
  ChildState,
  ParentOwner,
  ParentState,
  ThreadRecovery,
} from "./native-subagent-monitor-types.js";
import type { CodexNativeSubagentCompletion } from "./native-subagent-notification.js";
import {
  hasCanonicalRunId,
  hasGenericRunId,
  matchesNativeAssignmentLifecycle,
  type CodexNativeSubagentPendingAssignment,
} from "./native-subagent-pending-assignments.js";
import { DEFAULT_RECOVERY_POLL_DELAYS_MS } from "./native-subagent-recovery-coordinator.js";
import { delayForAttempt } from "./native-subagent-retry.js";
import type { CodexNativeSubagentSubmission } from "./native-subagent-submission.js";

type Pending = CodexNativeSubagentPendingAssignment;

type Restoration = {
  turnOrder: Map<string, readonly Pending[]>;
  workerPaths: Map<string, Map<string, string>>;
  retired: Map<string, Set<string>>;
  custody: AgentHarnessCompletionCustody;
  deliveryOnly: boolean;
  attempt: number;
  refresh: boolean;
  writeRevision: number;
  scan?: Promise<void>;
  failed?: Map<string, CodexNativeSubagentPendingAssignment[]>;
  detachedRetries?: Set<string>;
  awaitingInitial?: Set<string>;
  resumeExecution?: ReturnType<NonNullable<AgentHarnessCompletionCustody["pauseExecution"]>>;
  cancelRetry?: () => void;
};

function inTurnOrder(entries: readonly Pending[], batch: Restoration): Pending[] {
  const result = [...entries];
  const slots = new Map<string, number[]>();
  for (const [index, entry] of entries.entries()) {
    const indices = slots.get(entry.childThreadId) ?? [];
    indices.push(index);
    slots.set(entry.childThreadId, indices);
  }
  for (const [id, indices] of slots) {
    if (indices.length < 2) {
      continue;
    }
    const rows = indices.map((index) => entries[index]!);
    const byTurn = new Map(rows.map((row) => [row.nativeTurnId, row]));
    const initial = byTurn.get(undefined);
    const ordered: Pending[] = initial ? [initial] : [];
    const seen = new Set(ordered);
    for (const row of rows) {
      const chain: Pending[] = [];
      let current: Pending | undefined = row;
      while (current && !seen.has(current)) {
        seen.add(current);
        chain.push(current);
        const prior: Pending | undefined = current.submission
          ? byTurn.get(current.submission.predecessorNativeTurnId)
          : undefined;
        current = prior?.nativeParentThreadId === row.nativeParentThreadId ? prior : undefined;
      }
      for (const entry of chain.toReversed()) {
        ordered.push(entry);
      }
    }
    const confirmed = new Set<Pending>();
    for (const proof of batch.turnOrder.get(id) ?? []) {
      const row = findPendingAssignment(rows, proof);
      if (row) {
        confirmed.add(row);
      }
    }
    const turns = [...confirmed];
    let cursor = 0;
    for (const [i, index] of indices.entries()) {
      const row = ordered[i]!;
      result[index] = confirmed.has(row) ? turns[cursor++]! : row;
    }
  }
  return result;
}

function mergePositions(
  previous: readonly Pending[] | undefined,
  current: readonly Pending[],
): Pending[] {
  const combined: Pending[] = [];
  let cursor = 0;
  for (const row of previous ?? []) {
    const match = findPendingAssignment(current, row);
    if (!match) {
      combined.push(row);
      continue;
    }
    const index = current.indexOf(match);
    while (cursor <= index) {
      combined.push(current[cursor++]!);
    }
  }
  return combined.concat(current.slice(cursor));
}

function observedAssignments(rows: readonly Pending[], recovery: ThreadRecovery): Pending[] {
  const byTurn = new Map(rows.map((row) => [row.nativeTurnId, row]));
  const first = recovery.initialTurnId;
  const unbound = byTurn.get(undefined);
  if (first && unbound && !unbound.recordedCompletion && !byTurn.has(first)) {
    byTurn.set(first, { ...unbound, nativeTurnId: first });
  }
  const order = new Set([first, ...recovery.observedPendingTurns.map(({ turnId }) => turnId)]);
  const confirmed: Pending[] = [];
  for (const id of order) {
    const row = id && byTurn.get(id);
    if (row) {
      const { runId, childThreadId, nativeParentThreadId, nativeTurnId, owner } = row;
      confirmed.push({ runId, childThreadId, nativeParentThreadId, nativeTurnId, owner });
    }
  }
  return confirmed;
}

function sameWorker(entry: Pending, assignment: Pending): boolean {
  return (
    entry.childThreadId === assignment.childThreadId &&
    entry.nativeParentThreadId === assignment.nativeParentThreadId &&
    matchesNativeAssignmentLifecycle(entry.owner, assignment.owner)
  );
}

function sameRunId(entry: Pending, assignment: Pending): boolean {
  return entry.runId === assignment.runId;
}

function findAssignmentByRun(rows: readonly Pending[] | undefined, assignment: Pending) {
  return rows?.find((row) => sameRunId(row, assignment));
}

function savedSuccessor(
  assignment: Pending,
  recovery: ThreadRecovery | undefined,
  rows: readonly Pending[],
  acknowledged: readonly Pending[],
  cached: readonly Pending[] = [],
):
  | { supersededBy: Pending; retiredTurnId: string; consumedSuccessor?: true }
  | "defer"
  | undefined {
  if (
    assignment.recordedCompletion ||
    recovery?.parentThreadId !== assignment.nativeParentThreadId ||
    !recovery.nativeTurnId
  ) {
    return undefined;
  }
  const start = assignment.nativeTurnId ?? recovery.confirmedInitialTurnId;
  const chain = [
    ...(recovery.interruptedTurnIds ?? []),
    recovery.interruptedSuccessorId ?? recovery.nativeTurnId,
  ];
  const interrupted = start && recovery.interruptedTurnIds?.has(start) ? start : undefined;
  const later = interrupted ? chain.slice(chain.indexOf(interrupted) + 1) : [recovery.nativeTurnId];
  for (const id of later) {
    const matches = (row: Pending) =>
      row.nativeTurnId === id && !sameRunId(row, assignment) && sameWorker(row, assignment);
    const live = rows.find(matches);
    if (live) {
      return interrupted ? { supersededBy: live, retiredTurnId: interrupted } : undefined;
    }
    const delivered = acknowledged.find(matches);
    if (delivered) {
      // An intermediate interruption can lead to a different answer. The
      // delivered endpoint cannot be adopted, even if it still appears active.
      if (id !== recovery.nativeTurnId) {
        continue;
      }
      const initialAlias =
        !assignment.nativeTurnId && start === id && hasCanonicalRunId(delivered, id);
      const retiredTurnId = initialAlias ? id : interrupted;
      if (
        !retiredTurnId ||
        (recovery.nativeTurnState !== "completed" && recovery.nativeTurnState !== "failed")
      ) {
        return "defer";
      }
      return { supersededBy: delivered, retiredTurnId, consumedSuccessor: true };
    }
    if (!interrupted) {
      return undefined;
    }
    const next = cached.find(matches);
    if (next) {
      const current = findAssignmentByRun(rows, next);
      return {
        supersededBy:
          current?.nativeTurnId &&
          sameWorker(current, assignment) &&
          later.includes(current.nativeTurnId)
            ? current
            : next,
        retiredTurnId: interrupted,
      };
    }
  }
  return undefined;
}

function needsTurnOrder(entry: Pending, recovery: ThreadRecovery): boolean {
  if (!entry.nativeTurnId) {
    return false;
  }
  const prior = entry.submission?.predecessorNativeTurnId;
  if (!prior) {
    return true;
  }
  const turns = recovery.observedPendingTurns;
  return (
    turns.some(({ turnId }) => turnId === entry.nativeTurnId) ||
    !turns.some(
      ({ turnId, state }) => turnId === prior && (state === "completed" || state === "failed"),
    )
  );
}

function recoveryConflict(
  pending: readonly Pending[],
  waitPeers: readonly Pending[],
  row: Pending,
  recovery: ThreadRecovery,
  order: readonly Pending[] | undefined,
): "assignment" | "worker" | "order" | undefined {
  const first = recovery.initialTurnId;
  const peers = pending.filter((other) => other !== row && sameWorker(other, row));
  const unbound = (entry: Pending) => !entry.nativeTurnId && !entry.recordedCompletion;
  if (!first && !recovery.forkedFromId && !row.recordedCompletion && peers.some(unbound)) {
    return "assignment";
  }
  if (
    first &&
    (row.nativeTurnId === first
      ? peers.some(unbound)
      : unbound(row) && peers.some((other) => other.nativeTurnId === first))
  ) {
    const state = recovery.observedPendingTurns.find((turn) => turn.turnId === first)?.state;
    return state === "completed" || state === "failed" ? "assignment" : "worker";
  }

  if (!row.nativeTurnId || (row.nativeTurnId === first && hasGenericRunId(row))) {
    return undefined;
  }
  const confirmed = (entry: Pending) => order && findPendingAssignment(order, entry);
  const known = confirmed(row);
  for (const other of waitPeers) {
    if (sameWorker(other, row)) {
      peers.push(other);
    }
  }
  const unordered = peers.filter(
    (other) =>
      !sameRunId(other, row) &&
      other.nativeTurnId !== row.nativeTurnId &&
      needsTurnOrder(other, recovery) &&
      (!known || !confirmed(other)),
  );
  if (!unordered.length) {
    return undefined;
  }
  if (
    row.recordedCompletion ||
    (recovery.nativeTurnState === "active" &&
      (recovery.nativeTurnId === row.nativeTurnId ||
        recovery.interruptedTurnIds?.has(row.nativeTurnId))) ||
    (recovery.nativeTurnId && unordered.every((other) => other.recordedCompletion))
  ) {
    return "order";
  }
  return "assignment";
}

function findPendingAssignment(
  pending: readonly Pending[],
  assignment: Pending,
  recovery?: ThreadRecovery,
) {
  return pending.find(
    (entry) =>
      sameWorker(entry, assignment) &&
      ((assignment.nativeTurnId !== undefined && entry.nativeTurnId === assignment.nativeTurnId) ||
        (sameRunId(entry, assignment) &&
          (!recovery ||
            entry.nativeTurnId === assignment.nativeTurnId ||
            entry.nativeTurnId === recovery.nativeTurnId ||
            (entry.nativeTurnId && recovery.interruptedTurnIds?.has(entry.nativeTurnId))))),
  );
}

export class CodexNativeSubagentAssignmentInventory {
  private readonly restorations = new Map<ParentState, Restoration>();
  // A scan can hand a missing turn to ordinary polling. Keep its
  // observed order through that handoff while the parent remains live.
  private readonly verifiedTurns = new WeakMap<ParentState, Restoration["turnOrder"]>();
  private readonly writes = new Map<ParentState, Promise<void>>();
  private readonly snapshots = new WeakMap<
    ChildState | CodexNativeSubagentSubmission,
    { key: string; assignment: Pending }
  >();
  private readonly savedAdmissions = new WeakMap<CodexNativeSubagentSubmission, Pending>();
  private readonly acknowledged = new WeakSet<ChildState>();

  constructor(
    private readonly dependencies: {
      assertCurrent: (state: ParentState) => void;
      isCurrent: (state: ParentState) => boolean;
      hasObservationBacking?: (parentThreadId: string, childThreadId: string) => boolean;
      isNativeChildThread: (threadId: string) => Promise<boolean>;
      readHistory: (
        state: ParentState,
        assignment: Pending,
        savedAssignments: readonly Pending[],
      ) => Promise<ThreadRecovery | undefined>;
      pendingReceiptPeers: (
        state: ParentState,
        childThreadId: string,
        runId: string,
        recovery: ThreadRecovery,
      ) => ReadonlySet<string>;
      order: (
        state: ParentState,
        pending: readonly Pending[],
        verified?: readonly Pending[],
        observed?: {
          childThreadId: string;
          turns: ThreadRecovery["observedPendingTurns"];
          resumed?: ReadonlySet<string>;
          awaitingSubmission?: string;
        },
      ) => ReadonlyMap<string, ChildState>;
      restore: (
        state: ParentState,
        assignment: CodexNativeSubagentPendingAssignment,
        recovery: ThreadRecovery,
        batch: Pick<Restoration, "custody" | "deliveryOnly">,
        worker: readonly Pending[],
        delivered: readonly Pending[],
        existing?: ChildState,
      ) => Promise<void>;
      dropInterrupted: (
        state: ParentState,
        assignment: Pending,
        successor: Pending,
        acknowledged?: ThreadRecovery,
      ) => void;
      resumeWaiting: (state: ParentState) => void;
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
    const batch = this.restorations.get(state);
    if (batch?.cancelRetry && !this.canRetry(state, batch)) {
      this.retire(state);
    }
  }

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

  private rememberAssignment(
    target: ChildState | CodexNativeSubagentSubmission,
    assignment: Pending,
  ): boolean {
    const key = JSON.stringify(assignment);
    if (this.snapshots.get(target)?.key === key) {
      return false;
    }
    this.snapshots.set(target, { key, assignment });
    return true;
  }

  recordSubmission(
    state: ParentState,
    submission: CodexNativeSubagentSubmission,
    nativeParentThreadId: string,
    answer?: { completion: CodexNativeSubagentCompletion; custody?: AgentHarnessCompletionCustody },
  ): Promise<void> | undefined {
    if (!state.historyOwner || !state.assignmentStore || answer?.custody?.isCurrent() === false) {
      return undefined;
    }
    const admitted = answer && this.savedAdmissions.get(submission);
    const assignment: CodexNativeSubagentPendingAssignment = {
      runId: codexNativeSubagentRunId(submission.childThreadId, submission.submissionId),
      childThreadId: submission.childThreadId,
      nativeTurnId: submission.submissionId,
      nativeParentThreadId: admitted?.nativeParentThreadId ?? nativeParentThreadId,
      owner: admitted?.owner ?? state.historyOwner,
      submission,
      ...(answer && {
        recordedCompletion: {
          childThreadId: submission.childThreadId,
          status: answer.completion.status,
          statusLabel: "recorded_task_result" as const,
          result: answer.completion.result,
        },
      }),
    };
    const pending = answer?.custody?.retain();
    if (answer && !this.rememberAssignment(submission, assignment)) {
      pending?.release();
      return undefined;
    }
    return this.enqueue(state, async () => {
      try {
        const assertCurrent = () => {
          this.dependencies.assertCurrent(state);
          if (pending && !pending.isCurrent()) {
            throw new Error("Native submission is no longer current.");
          }
        };
        const saved = answer
          ? await state.assignmentStore?.record(assignment, assertCurrent, {
              mode: "complete",
              ...(!this.savedAdmissions.has(submission) && { recoverAdmission: true as const }),
            })
          : await state.assignmentStore?.record(assignment, assertCurrent);
        if (!saved) {
          throw new Error("Native submission inventory binding changed before persistence.");
        }
        this.savedAdmissions.set(submission, assignment);
      } catch (error) {
        if (this.snapshots.get(submission)?.assignment === assignment) {
          this.snapshots.delete(submission);
        }
        throw error;
      } finally {
        pending?.release();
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
    if (!this.rememberAssignment(child, assignment)) {
      return;
    }
    void this.enqueue(state, async () => {
      try {
        const applied = await state.assignmentStore?.record(assignment, () =>
          this.dependencies.assertCurrent(state),
        );
        if (!applied) {
          throw new Error("Native assignment binding changed before persistence.");
        }
      } catch (error) {
        if (this.snapshots.get(child)?.assignment === assignment) {
          this.snapshots.delete(child);
        }
        throw error;
      }
    });
  }

  settle(state: ParentState, child: ChildState): void {
    const assignment = this.snapshots.get(child)?.assignment ?? this.fact(child);
    const store = state.assignmentStore;
    const consumed = child.completionDelivery?.isConsumed();
    if (
      !assignment ||
      !store ||
      this.acknowledged.has(child) ||
      (!consumed && (!child.subscriptionClosed || child.pendingCompletion))
    ) {
      return;
    }
    const observedTurnId = consumed && !assignment.nativeTurnId ? child.nativeTurnId : undefined;
    void this.enqueue(state, async () => {
      const assertCurrent = () => this.dependencies.assertCurrent(state);
      const reason = consumed ? ({ acknowledge: true } as const) : undefined;
      if (!(await store.consume(assignment, assertCurrent, reason)) && observedTurnId) {
        await store.consume({ ...assignment, nativeTurnId: observedTurnId }, assertCurrent, reason);
      }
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
      !(await this.dependencies.isNativeChildThread(child.nativeParentThreadId))
    ) {
      return false;
    }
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
      if (
        !(await state.assignmentStore.consume(assignment, assertAdmission, { acknowledge: true }))
      ) {
        throw new Error("Native assignment was not acknowledged.");
      }
      this.acknowledged.add(child);
      assertAdmission();
    });
  }

  // A completion can arrive before the next poll and just before detach.
  // Request a new read under the original custody, never bind from the event.
  async observeUnboundCompletion(childThreadId: string): Promise<void> {
    for (const [state, batch] of this.restorations) {
      if (
        !batch.awaitingInitial?.delete(childThreadId) ||
        !this.canRetryWorker(state, batch, childThreadId)
      ) {
        continue;
      }
      batch.cancelRetry?.();
      batch.cancelRetry = undefined;
      if (batch.scan) {
        // The event source can be waiting on the read that triggered it.
        // Invalidate stale active history without joining that read here.
        if (state.owners.size) {
          batch.refresh = true;
        }
        continue;
      }
      await this.scan(state, batch);
    }
  }

  hasRestoration(state: ParentState, childThreadId?: string): boolean {
    const batch = this.restorations.get(state);
    return Boolean(
      batch &&
      (!childThreadId || batch.refresh || !batch.failed || batch.failed.has(childThreadId)),
    );
  }

  observeWorkerPath(
    state: ParentState,
    childThreadId: string,
    nativeParentThreadId: string,
    agentPath: string,
  ): void {
    const paths = this.restorations.get(state)?.workerPaths;
    if (paths) {
      const children = paths.get(nativeParentThreadId) ?? new Map<string, string>();
      children.set(childThreadId, agentPath);
      paths.set(nativeParentThreadId, children);
    }
  }

  retire(state: ParentState): void {
    const batch = this.restorations.get(state);
    if (batch) {
      this.restorations.delete(state);
      // Ending a scan does not prove that its pending rows were removed.
      // Only a fresh store snapshot can release a successor during shutdown.
      this.dependencies.resumeWaiting(state);
      batch.cancelRetry?.();
      batch.custody.release();
    }
  }

  async reconcileInterruption(
    state: ParentState,
    child: ChildState,
    recovery: ThreadRecovery,
    submissionCustody: AgentHarnessCompletionCustody | undefined,
  ): Promise<boolean> {
    const assignment = this.fact(child);
    if (!assignment || !state.assignmentStore) {
      return false;
    }
    await this.drain(state);
    const acknowledged: Pending[] = [];
    const rows = await state.assignmentStore.read(child.childThreadId, (row) =>
      acknowledged.push(row),
    );
    if (
      !this.dependencies.isCurrent(state) ||
      child.nativeTurnId !== assignment.nativeTurnId ||
      this.hasWrites(state)
    ) {
      return true;
    }
    if (!savedSuccessor(assignment, recovery, rows, acknowledged)) {
      return false;
    }
    void this.restore(state, child, submissionCustody);
    return true;
  }

  async restore(
    state: ParentState,
    owner: Pick<ParentOwner, "completionCustody">,
    deliveryCustody?: AgentHarnessCompletionCustody,
  ): Promise<void> {
    const source = owner.completionCustody ?? deliveryCustody;
    if (
      !this.dependencies.isCurrent(state) ||
      !state.assignmentStore ||
      !state.historyOwner ||
      !source?.isCurrent()
    ) {
      return;
    }
    let batch = this.restorations.get(state);
    if (!batch?.custody.isCurrent()) {
      this.retire(state);
      batch = {
        custody: source.retain(),
        deliveryOnly: !owner.completionCustody,
        attempt: 0,
        refresh: true,
        turnOrder: this.verifiedTurns.get(state) ?? new Map(),
        workerPaths: new Map(),
        retired: new Map(),
        writeRevision: 0,
      };
      this.verifiedTurns.set(state, batch.turnOrder);
      this.restorations.set(state, batch);
    } else if (batch.deliveryOnly && owner.completionCustody) {
      const delivery = batch.custody;
      batch.custody = source.retain();
      batch.deliveryOnly = false;
      batch.resumeExecution = undefined;
      delivery.release();
    }
    batch.refresh = true;
    batch.cancelRetry?.();
    batch.cancelRetry = undefined;
    await this.scan(state, batch);
  }

  private scan(state: ParentState, batch: Restoration): Promise<void> {
    // A closed admission gate can defer before the first read. Publish the scan
    // before its finally block can clear it, or a refresh could miss its retry.
    batch.scan ??= Promise.resolve().then(() => this.restorePending(state, batch));
    return batch.scan;
  }

  private scheduleRetry(
    state: ParentState,
    batch: Restoration,
    wait?: (signal: AbortSignal) => Promise<void>,
  ): void {
    const retry = () => {
      batch.cancelRetry = undefined;
      void this.scan(state, batch);
    };
    if (wait) {
      batch.awaitingInitial = undefined;
      // Unregister waits for the scan to finish. Keep admission outside it
      // and preserve the history backoff while the Gateway is suspended.
      const stop = new AbortController();
      void wait(stop.signal).then(
        () => {
          if (!stop.signal.aborted) {
            retry();
          }
        },
        () => {
          if (!stop.signal.aborted) {
            this.retire(state);
            this.dependencies.onSettled(state);
          }
        },
      );
      batch.cancelRetry = () => stop.abort();
    } else {
      const timer = setTimeout(
        () => {
          // Only a poll that actually fires spends a backoff step.
          batch.attempt++;
          retry();
        },
        delayForAttempt(DEFAULT_RECOVERY_POLL_DELAYS_MS, batch.attempt),
      ).unref();
      batch.cancelRetry = () => clearTimeout(timer);
    }
    this.dependencies.resumeWaiting(state);
  }

  private canObserve(state: ParentState, childThreadId: string): boolean {
    return (
      state.owners.size > 0 ||
      Boolean(this.dependencies.hasObservationBacking?.(state.parentThreadId, childThreadId))
    );
  }

  private canRetryWorker(state: ParentState, batch: Restoration, id: string): boolean {
    return (
      state.owners.size > 0 || Boolean(batch.detachedRetries?.has(id) && this.canObserve(state, id))
    );
  }

  private canRetry(state: ParentState, batch: Restoration): boolean {
    return Boolean(
      batch.failed && [...batch.failed.keys()].some((id) => this.canRetryWorker(state, batch, id)),
    );
  }

  private async restorePending(state: ParentState, batch: Restoration): Promise<void> {
    const store = state.assignmentStore;
    const current = state.historyOwner;
    const active = () =>
      this.restorations.get(state) === batch &&
      this.dependencies.isCurrent(state) &&
      batch.custody.isCurrent() &&
      store === state.assignmentStore;
    try {
      if (batch.resumeExecution) {
        if (!active() || (!batch.refresh && !this.canRetry(state, batch))) {
          return;
        }
        const result = batch.resumeExecution();
        if (typeof result === "function") {
          this.scheduleRetry(state, batch, result);
          return;
        }
        if (!result) {
          return;
        }
        batch.resumeExecution = undefined;
      }
      do {
        const priorFailures = batch.failed;
        const retries = batch.refresh ? undefined : priorFailures;
        batch.failed = retries;
        batch.refresh = false;
        batch.awaitingInitial = undefined;
        if (!store || !current || !active() || (retries && !this.canRetry(state, batch))) {
          return;
        }
        await this.drain(state);
        if (!active()) {
          return;
        }
        const claims: Pending[] = [];
        const assignments = await store.read(undefined, (row) => claims.push(row));
        if (!active()) {
          return;
        }
        const ordered = (entries: readonly Pending[]) =>
          inTurnOrder(
            entries.filter((entry) => matchesNativeAssignmentLifecycle(entry.owner, current)),
            batch,
          );
        const savedRows = ordered(assignments);
        if (!priorFailures) {
          for (const [id, proof] of batch.turnOrder) {
            const remaining = proof.filter((entry) => findPendingAssignment(savedRows, entry));
            if (remaining.length > 1) {
              batch.turnOrder.set(id, remaining);
            } else {
              batch.turnOrder.delete(id);
            }
          }
        }
        const queue = savedRows.filter(
          ({ childThreadId }) =>
            !retries ||
            (retries.has(childThreadId) && this.canRetryWorker(state, batch, childThreadId)),
        );
        this.dependencies.order(state, savedRows);
        const failed = new Map<string, CodexNativeSubagentPendingAssignment[]>();
        const blocked = new Set<string>();
        const detachedRetries = new Set<string>();
        const defer = (
          assignment: CodexNativeSubagentPendingAssignment,
          reason: "worker" | "row" | "fork" = "worker",
        ) => {
          const { childThreadId } = assignment;
          const entries = failed.get(childThreadId) ?? [];
          entries.push(assignment);
          failed.set(childThreadId, entries);
          if (reason !== "fork") {
            detachedRetries.add(childThreadId);
          }
          if (reason === "worker") {
            blocked.add(childThreadId);
          }
        };
        const scanned = new Map<Pending, ThreadRecovery>();
        for (let i = 0; i < queue.length; i++) {
          const saved = queue[i]!;
          if (!active()) {
            return;
          }
          const { childThreadId } = saved;
          const previousRows = priorFailures?.get(childThreadId);
          const retry = findAssignmentByRun(previousRows, saved);
          // Retries read the whole worker history. A reused run ID alone
          // cannot tell a resumed turn from an independent follow-up.
          const assignment =
            retry?.nativeTurnId && retry.nativeTurnId !== saved.nativeTurnId ? retry : saved;
          if (blocked.has(childThreadId) && !assignment.recordedCompletion) {
            defer(assignment);
            continue;
          }
          const worker = mergePositions(
            previousRows,
            savedRows.filter((row) => row.childThreadId === childThreadId),
          ).filter((row) => row.nativeParentThreadId === assignment.nativeParentThreadId);
          const unbound = !assignment.nativeTurnId && !assignment.recordedCompletion;
          if (unbound && !scanned.has(saved)) {
            (batch.awaitingInitial ??= new Set()).add(childThreadId);
          }
          let recovery: ThreadRecovery | undefined;
          try {
            recovery =
              scanned.get(saved) ??
              (await this.dependencies.readHistory(
                state,
                assignment,
                worker.concat(claims.filter((row) => sameWorker(row, assignment))),
              ));
          } catch (error) {
            if (unbound) {
              batch.awaitingInitial?.delete(childThreadId);
            }
            defer(assignment);
            embeddedAgentLog.warn("Native assignment history unavailable", {
              error: formatErrorMessage(error),
            });
            continue;
          }
          if (!active()) {
            return;
          }
          if (
            worker.length > 1 &&
            recovery?.parentThreadId === assignment.nativeParentThreadId &&
            !scanned.has(saved)
          ) {
            const confirmed = observedAssignments(worker, recovery);
            const previous = batch.turnOrder.get(childThreadId);
            if (
              confirmed.length > 1 &&
              !confirmed.every((row) => previous && findPendingAssignment(previous, row))
            ) {
              batch.turnOrder.set(childThreadId, confirmed);
            }
            const remaining = inTurnOrder(queue.slice(i), batch);
            for (const [offset, row] of remaining.entries()) {
              queue[i + offset] = row;
            }
            if (queue[i] !== saved) {
              scanned.set(saved, recovery);
              i--;
              continue;
            }
          }
          const revision = batch.writeRevision;
          const acknowledged: Pending[] = [];
          const pending = await store.read(undefined, (row) => acknowledged.push(row));
          if (!active()) {
            return;
          }
          if (batch.refresh || this.hasWrites(state) || revision !== batch.writeRevision) {
            batch.refresh = true;
            break;
          }
          if (
            unbound &&
            (recovery?.parentThreadId !== assignment.nativeParentThreadId ||
              recovery.awaitingTurn !== "history")
          ) {
            batch.awaitingInitial?.delete(childThreadId);
          }
          // Collapse two names for the interrupted turn before retiring it.
          // A third, independently saved successor cannot retire both aliases.
          const first = recovery?.confirmedInitialTurnId;
          const alias =
            first && !saved.nativeTurnId && recovery?.parentThreadId === saved.nativeParentThreadId
              ? pending.find(
                  (row) => sameWorker(row, saved) && row.nativeTurnId === first && !row.submission,
                )
              : undefined;
          const retirement = alias
            ? undefined
            : savedSuccessor(saved, recovery, pending, acknowledged, worker);
          if (retirement === "defer") {
            defer(saved, "row");
            continue;
          }
          const successor = alias ?? retirement?.supersededBy;
          if (successor) {
            if (
              successor.submission &&
              !findCodexNativeSuccessorTurn(
                recovery?.observedPendingTurns.map(({ turnId: id, state: status }) => ({
                  id,
                  status,
                })) ?? [],
                successor.submission.predecessorNativeTurnId,
                successor.nativeTurnId,
              )
            ) {
              defer(saved);
              continue;
            }
            let applied = false;
            const assertCurrent = () => {
              this.dependencies.assertCurrent(state);
              if (
                !active() ||
                revision !== batch.writeRevision ||
                !this.canObserve(state, childThreadId)
              ) {
                throw new Error("Native assignment recovery changed during retirement.");
              }
            };
            // enqueue reports the error. Defer only this worker so another
            // child's saved answer can still settle in this scan.
            await this.enqueue(state, async () => {
              applied = retirement
                ? await store.consume(saved, assertCurrent, retirement)
                : await store.record(saved, assertCurrent, { firstTurn: successor });
            }).catch(() => undefined);
            if (!active()) {
              return;
            }
            if (!applied) {
              defer(saved, findAssignmentByRun(pending, successor) ? "worker" : "row");
              continue;
            }
            if (!retirement) {
              batch.refresh = true;
              break;
            }
            const retiredTurns = new Set(batch.retired.get(saved.runId));
            for (const id of recovery?.interruptedTurnIds ?? []) {
              if (id === successor.nativeTurnId) {
                break;
              }
              retiredTurns.add(id);
            }
            batch.retired.set(successor.runId, retiredTurns);
            this.dependencies.dropInterrupted(
              state,
              saved,
              successor,
              retirement.consumedSuccessor ? recovery : undefined,
            );
            batch.refresh = true;
            break;
          }
          const registered = this.dependencies.order(
            state,
            ordered(pending),
            batch.turnOrder.get(childThreadId),
            recovery?.parentThreadId === assignment.nativeParentThreadId
              ? {
                  childThreadId,
                  turns: recovery.observedPendingTurns,
                  awaitingSubmission:
                    recovery.awaitingTurn === "submission" ? saved.runId : undefined,
                  resumed:
                    recovery.nativeTurnState === "active" ? recovery.interruptedTurnIds : undefined,
                }
              : undefined,
          );
          if (retries && !this.canObserve(state, childThreadId)) {
            continue;
          }
          if (!recovery || recovery.parentThreadId !== assignment.nativeParentThreadId) {
            continue;
          }
          if (recovery.awaitingTurn) {
            defer(assignment, recovery.awaitingTurn === "fork" ? "fork" : "row");
            continue;
          }
          const surviving = findPendingAssignment(pending, assignment, recovery);
          const peers =
            surviving &&
            this.dependencies.pendingReceiptPeers(
              state,
              childThreadId,
              registered.get(surviving.runId)?.runId ?? surviving.runId,
              recovery,
            );
          const conflict =
            surviving &&
            recoveryConflict(
              pending,
              peers?.size ? worker.filter((entry) => peers.has(entry.runId)) : [],
              surviving,
              recovery,
              batch.turnOrder.get(childThreadId),
            );
          if (conflict) {
            defer(assignment, conflict === "worker" ? "worker" : "row");
            if (conflict !== "order") {
              continue;
            }
          }
          if (
            !assignment.nativeTurnId &&
            recovery.nativeTurnId &&
            pending.some(
              (entry) =>
                entry.childThreadId === childThreadId &&
                !sameRunId(entry, assignment) &&
                (entry.submission || !surviving) &&
                entry.nativeTurnId === recovery.nativeTurnId,
            )
          ) {
            if (surviving) {
              defer(assignment);
            } else if (
              !assignments.some(
                (entry) =>
                  entry.childThreadId === childThreadId &&
                  entry.nativeTurnId === recovery.nativeTurnId,
              )
            ) {
              batch.refresh = true;
            }
            continue;
          }
          if (surviving) {
            if (surviving.submission) {
              this.savedAdmissions.set(surviving.submission, surviving);
            }
            const agentPath = batch.workerPaths
              .get(surviving.nativeParentThreadId)
              ?.get(childThreadId);
            const retired = batch.retired.get(surviving.runId);
            await this.dependencies.restore(
              state,
              surviving,
              {
                ...recovery,
                agentPath: recovery.agentPath ?? agentPath,
                priorInterruptions: retired
                  ? [...retired, ...(recovery.priorInterruptions ?? [])]
                  : recovery.priorInterruptions,
              },
              batch,
              worker,
              acknowledged.filter((row) => sameWorker(row, surviving)),
              registered.get(surviving.runId),
            );
            await this.drain(state);
          } else if (
            recovery.nativeTurnState !== "completed" &&
            recovery.nativeTurnState !== "failed" &&
            findPendingAssignment(pending, assignment)
          ) {
            defer(assignment);
          }
        }
        for (const [id, rows] of failed) {
          const reserved = savedRows.filter((row) => row.childThreadId === id);
          failed.set(id, mergePositions(mergePositions(priorFailures?.get(id), reserved), rows));
        }
        batch.failed = failed;
        batch.detachedRetries = detachedRetries;
      } while (batch.refresh && active());
      if (!batch.deliveryOnly && active() && this.canRetry(state, batch)) {
        batch.resumeExecution = batch.custody.pauseExecution?.();
        if (!active()) {
          return;
        }
        this.scheduleRetry(state, batch);
      }
    } catch (error) {
      embeddedAgentLog.warn("Native pending assignments remain for reconciliation", {
        error: formatErrorMessage(error),
      });
    } finally {
      batch.scan = undefined;
      if (!batch.cancelRetry && this.restorations.get(state) === batch) {
        this.retire(state);
        this.dependencies.onSettled(state);
      }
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
        const batch = this.restorations.get(state);
        if (batch) {
          batch.writeRevision++;
        }
      }
      this.dependencies.onSettled(state);
    });
    return recorded;
  }
}
