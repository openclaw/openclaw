import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  codexNativeSubagentRunId,
  findCodexNativeSuccessorTurn,
  readThreadParentThreadId,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import { acknowledgedWaitChild, ownsSubmission } from "./native-subagent-delivery-receipts.js";
import { readNativeTurnEnd } from "./native-subagent-history-recovery.js";
import type {
  ParentOwner,
  ParentState,
  ChildState,
  KnownChild,
  NativeSubagentMonitorClient,
  SubmissionCustody,
} from "./native-subagent-monitor-types.js";
import {
  DEFAULT_RECOVERY_POLL_DELAYS_MS,
  logRecoveryFailure,
  type CodexNativeSubagentRecoveryCoordinator,
} from "./native-subagent-recovery-coordinator.js";
import { delayForAttempt } from "./native-subagent-retry.js";
import {
  createNativeSubagentSubmissionCalls,
  queueSubmissionTurn,
  type NativeSubmissionCallDependencies,
  type NativeSubagentSubmissionCall as SubmissionCall,
} from "./native-subagent-submission-call.js";
import type { CodexNativeSubagentSubmission } from "./native-subagent-submission.js";
import { isJsonObject, type JsonObject, type CodexServerNotification } from "./protocol.js";

type SubmissionDependencies = NativeSubmissionCallDependencies & {
  isCurrent: (state: ParentState) => boolean;
  assertPersistenceCurrent: (state: ParentState) => void;
  client: NativeSubagentMonitorClient;
  registeredChild: (runId: string) => ChildState | undefined;
  recovery: CodexNativeSubagentRecoveryCoordinator;
  restoreKnownChild: (state: ParentState, assignment: NativeSubagentAssignment) => void;
  registerChild: (
    state: ParentState,
    assignment: NativeSubagentAssignment,
    options: { admitAssignment?: true; completionCustody?: AgentHarnessCompletionCustody },
  ) => ChildState | undefined;
  admitFollowup: (known: KnownChild) => ChildState | undefined;
  resumeChild: (child: ChildState) => void;
  completeChild: (notification: CodexServerNotification, child: ChildState) => Promise<void>;
  retain: (state: ParentState, childThreadId: string) => () => void;
  recordPendingAssignment: (
    state: ParentState,
    receipt: CodexNativeSubagentSubmission,
    nativeParentThreadId: string,
  ) => void;
};

/** Captures successful native submissions before their turn notifications arrive. */
export class CodexNativeSubagentSubmissionOwner {
  private readonly calls = new Map<ParentState, Map<string, SubmissionCall>>();
  private readonly pending = new Map<ParentState, Map<string, SubmissionCustody>>();
  private readonly writes = new Map<ParentState, Set<Promise<void>>>();
  readonly modelInputs: ReturnType<typeof createNativeSubagentSubmissionCalls>;
  private disposed = false;

  constructor(private readonly dependencies: SubmissionDependencies) {
    this.modelInputs = createNativeSubagentSubmissionCalls(this.calls, dependencies, this);
  }

  isCurrent(state: ParentState): boolean {
    if (this.disposed) {
      return false;
    }
    if (this.dependencies.isCurrent(state)) {
      return true;
    }
    this.retire(state);
    this.dependencies.onSettled(state);
    return false;
  }

  private nativeParentThreadId(state: ParentState, childThreadId: string): string {
    const known = this.dependencies.knownChildren.get(childThreadId);
    return known?.parent === state ? known.nativeParentThreadId : state.parentThreadId;
  }

  private isObserving(state: ParentState, custody: SubmissionCustody): boolean {
    if (
      this.disposed ||
      custody.phase === "promoting" ||
      custody.phase === "settled" ||
      !this.isCurrent(state)
    ) {
      return false;
    }
    if (
      custody.phase === "detached" &&
      !this.dependencies.hasObservationBacking?.(
        state.parentThreadId,
        custody.receipt.childThreadId,
      )
    ) {
      this.finishCustody(state, custody);
      return false;
    }
    return true;
  }

  async restore(state: ParentState, owner: ParentOwner): Promise<void> {
    const custody = owner.completionCustody?.retain();
    try {
      const receipts = (await state.submissionStore?.read()) ?? [];
      await state.submissionStore?.assertCurrentAsync();
      if (this.disposed || !this.isCurrent(state) || (custody && !custody.isCurrent())) {
        return;
      }
      for (const receipt of receipts) {
        this.capture(state, receipt, undefined, false, custody);
      }
    } catch (error) {
      embeddedAgentLog.warn("Cannot recover native follow-up submission receipts", {
        error: formatErrorMessage(error),
      });
    } finally {
      custody?.release();
    }
  }

  observeTurn(threadId: string, turn: JsonObject): void {
    const turnId = readString(turn, "id");
    if (!turnId) {
      return;
    }
    this.observeKnownChild(threadId, turn);
    for (const [state, entries] of this.pending) {
      for (const custody of entries.values()) {
        if (custody.receipt.childThreadId === threadId && custody.receipt.submissionId === turnId) {
          this.promote(state, custody, turn);
        }
      }
    }
  }

  hasCustody(state: ParentState): boolean {
    return (
      Boolean(this.pending.get(state)?.size || this.writes.get(state)?.size) ||
      [...(this.calls.get(state)?.values() ?? [])].some((call) =>
        this.modelInputs.hasSubmissionCallCustody(state, call),
      )
    );
  }

  awaitingSubmissionCustody(state: ParentState, child: ChildState): boolean {
    return (
      [...(this.pending.get(state)?.values() ?? [])].some(
        (entry) =>
          entry.receipt.childThreadId === child.childThreadId &&
          entry.receipt.submissionId === child.nativeTurnId &&
          entry.completionCustody?.isCurrent(),
      ) || this.modelInputs.awaitingCallCustody(state, child)
    );
  }

  // A missing start leaves the position of an acknowledged completion unresolved
  // relative to other receipts. Only receiver history can order them.
  hasUnresolvedCompletion(
    state: ParentState,
    childThreadId: string,
    before?: SubmissionCustody,
  ): boolean {
    for (const entry of this.pending.get(state)?.values() ?? []) {
      if (entry === before) {
        break;
      }
      if (
        entry.receipt.childThreadId === childThreadId &&
        (entry.observedEnd || before?.observedEnd) &&
        (entry.phase === "captured" || entry.phase === "detached")
      ) {
        return true;
      }
    }
    return false;
  }

  acknowledgedWaitChild(
    state: ParentState,
    owner: ParentOwner,
    id: string,
  ): ChildState | undefined {
    return acknowledgedWaitChild(
      state,
      owner,
      id,
      this.dependencies,
      this.pending.get(state),
      this.calls.get(state),
    );
  }

  hasChildCustody(state: ParentState, childThreadId: string): boolean {
    return (
      [...(this.pending.get(state)?.values() ?? [])].some(
        (entry) => entry.receipt.childThreadId === childThreadId,
      ) ||
      [...(this.calls.get(state)?.values() ?? [])].some(
        (call) =>
          call.targets.some((target) => target.childThreadId === childThreadId) &&
          this.modelInputs.hasSubmissionCallCustody(state, call),
      )
    );
  }

  async settleWrites(state: ParentState): Promise<void> {
    while (this.writes.get(state)?.size) {
      await Promise.allSettled(this.writes.get(state)!);
    }
  }

  async drain(state: ParentState): Promise<void> {
    const calls = this.calls.get(state);
    this.modelInputs.pruneSubmissionCalls(state, calls);
    if (!calls?.size) {
      this.calls.delete(state);
    }
    await this.settleWrites(state);
    if (state.owners.size === 0) {
      for (const custody of this.pending.get(state)?.values() ?? []) {
        if (custody.phase === "captured") {
          // Accepted input is not an executing task. After its writes settle,
          // observation uses the existing warm-thread lifetime without pinning it.
          custody.phase = "detached";
          custody.owner = undefined;
          custody.release();
        }
        this.isObserving(state, custody);
      }
    }
  }

  retire(state: ParentState, held?: ReadonlySet<CodexNativeSubagentSubmission>): void {
    for (const call of this.calls.get(state)?.values() ?? []) {
      this.modelInputs.settleSubmissionModelInput(call, false);
      call.completionCustody?.release();
    }
    this.calls.delete(state);
    const entries = this.pending.get(state);
    for (const [key, custody] of entries ?? []) {
      clearTimeout(custody.timer);
      custody.release();
      custody.completionCustody?.release();
      if (held?.has(custody.receipt)) {
        // The promoted child owns delivery. Keep only the receipt for settleChild.
        custody.owner = undefined;
        custody.completionCustody = undefined;
        continue;
      }
      custody.phase = "settled";
      entries!.delete(key);
    }
    if (!entries?.size) {
      this.pending.delete(state);
    }
  }

  stopForDisconnect() {
    // Freeze observation before draining writes. A queued sibling must not retire
    // the whole parent's inventory while a promoted receipt still needs settlement.
    this.disposed = true;
    const held = new Map<ChildState, CodexNativeSubagentSubmission>();
    for (const [state, entries] of this.pending) {
      if (state.owners.size || state.pendingRegistrations?.size || !state.assignmentStore) {
        continue;
      }
      for (const custody of entries.values()) {
        const { phase, receipt } = custody;
        const child = this.dependencies.currentChild(receipt.childThreadId);
        if (
          phase === "promoting" &&
          child?.parentThreadId === state.parentThreadId &&
          child.nativeParentThreadId === state.parentThreadId &&
          child.nativeTurnId === receipt.submissionId &&
          ownsSubmission(custody, child) &&
          !child.terminal &&
          child.completionCustody
        ) {
          held.set(child, receipt);
        }
      }
    }
    return held;
  }

  dispose(held?: ReadonlySet<CodexNativeSubagentSubmission>): void {
    this.disposed = true;
    for (const state of new Set([...this.pending.keys(), ...this.calls.keys()])) {
      this.retire(state, held);
    }
  }

  observeKnownChild(threadId: string, turn?: JsonObject): void {
    for (const [state, calls] of this.calls) {
      if (!this.isCurrent(state)) {
        continue;
      }
      for (const call of calls.values()) {
        this.modelInputs.observeSubmissionPredecessor(state, call, threadId, turn);
      }
      this.dependencies.onSettled(state);
    }
  }

  capture(
    state: ParentState,
    receipt: CodexNativeSubagentSubmission,
    owner?: ParentOwner,
    persist = false,
    completionCustody = owner?.completionCustody,
    observedEnd?: "completed" | "failed",
  ): void {
    if (this.disposed || !this.isCurrent(state)) {
      return;
    }
    const entries = this.pending.get(state) ?? new Map<string, SubmissionCustody>();
    const key = `${receipt.parentTurnId}\0${receipt.callId}\0${receipt.childThreadId}`;
    if (entries.has(key)) {
      return;
    }
    // Late anchor resolution preserves the accepted write without repinning a detached parent.
    const foreground = state.owners.size > 0;
    const custody: SubmissionCustody = {
      completionCustody: completionCustody?.retain(),
      receipt,
      observedEnd,
      owner,
      release: foreground ? this.dependencies.retain(state, receipt.childThreadId) : () => {},
      recorded: Promise.resolve(),
      phase: foreground ? "captured" : "detached",
      attempt: 0,
    };
    entries.set(key, custody);
    this.pending.set(state, entries);
    if (persist) {
      this.dependencies.recordPendingAssignment(
        state,
        receipt,
        this.nativeParentThreadId(state, receipt.childThreadId),
      );
    }
    if (persist && state.submissionStore) {
      custody.recorded = this.track(
        state,
        (async () => {
          if (
            !(await state.submissionStore!.record(receipt, () =>
              this.dependencies.assertPersistenceCurrent(state),
            ))
          ) {
            throw new Error("Native submission binding changed before receipt persistence.");
          }
        })(),
      );
      void custody.recorded.catch((error: unknown) => {
        embeddedAgentLog.warn(
          "Accepted native follow-up lost restart protection; retaining local observation",
          { error: formatErrorMessage(error) },
        );
      });
    }
    const observed = observedEnd
      ? { id: receipt.submissionId, status: observedEnd }
      : this.modelInputs.readObservedSubmissionTurn(
          state,
          receipt.childThreadId,
          receipt.submissionId,
        );
    if (observed) {
      this.promote(state, custody, observed);
    }
    if (custody.phase !== "promoting") {
      void this.reconcile(state, custody);
    }
  }

  private promote(
    state: ParentState,
    custody: SubmissionCustody,
    turn: JsonObject,
    history?: readonly JsonObject[],
  ): void {
    if (!this.isObserving(state, custody) || !this.admitTurn(state, custody, turn, history)) {
      return;
    }
    custody.phase = "promoting";
    clearTimeout(custody.timer);
    // The monitor owns execution; retain receipt and completion custody until acknowledgment.
    custody.release();
  }

  settleChild(state: ParentState, child: ChildState): void {
    for (const custody of this.pending.get(state)?.values() ?? []) {
      if (custody.phase === "settled" || !ownsSubmission(custody, child)) {
        continue;
      }
      custody.phase = "settled";
      const settlement = (async () => {
        await custody.recorded.catch(() => {});
        try {
          if (
            (child.completionDelivery?.isConsumed() ||
              (child.subscriptionClosed && !child.pendingCompletion)) &&
            state.submissionStore
          ) {
            await state.submissionStore.consume(custody.receipt, () =>
              this.dependencies.assertPersistenceCurrent(state),
            );
          }
        } catch (error) {
          embeddedAgentLog.warn("Native follow-up receipt remains for reconciliation", {
            error: formatErrorMessage(error),
          });
        } finally {
          if ([...(this.pending.get(state)?.values() ?? [])].includes(custody)) {
            this.finishCustody(state, custody);
          }
        }
      })();
      void this.track(state, settlement);
    }
  }

  settleCancelled(state: ParentState, child: ChildState, assertCurrent: () => void): Promise<void> {
    const settlement = async () => {
      const assertAdmission = () => {
        this.dependencies.assertPersistenceCurrent(state);
        assertCurrent();
      };
      assertAdmission();
      for (const custody of this.pending.get(state)?.values() ?? []) {
        if (!ownsSubmission(custody, child)) {
          continue;
        }
        await custody.recorded;
        assertAdmission();
        if (
          state.submissionStore &&
          !(await state.submissionStore.consume(custody.receipt, assertAdmission))
        ) {
          throw new Error("Cancelled native follow-up receipt was not acknowledged.");
        }
        // The receipt is committed; a later assignment failure must not consume it again.
        this.finishCustody(state, custody);
        assertAdmission();
      }
    };
    return this.track(state, settlement());
  }

  private async readSubmissionTurn(
    state: ParentState,
    custody: SubmissionCustody,
  ): Promise<{ turn: JsonObject; turns: JsonObject[] } | undefined> {
    const receipt = custody.receipt;
    const childThreadId = receipt.childThreadId;
    if (!this.dependencies.prepareReceiver(state, childThreadId)) {
      return undefined;
    }
    const response = await this.dependencies.client.request(
      "thread/read",
      { threadId: receipt.childThreadId, includeTurns: true },
      { timeoutMs: 30_000 },
    );
    if (!this.isObserving(state, custody)) {
      return undefined;
    }
    const thread = isJsonObject(response.thread) ? response.thread : undefined;
    if (
      readString(thread, "id") !== receipt.childThreadId ||
      readThreadParentThreadId(thread) !== this.nativeParentThreadId(state, childThreadId)
    ) {
      return undefined;
    }
    const turns = (Array.isArray(thread?.turns) ? thread.turns : []).flatMap((turn) =>
      isJsonObject(turn) ? [turn] : [],
    );
    const turn = findCodexNativeSuccessorTurn(
      turns,
      receipt.predecessorNativeTurnId,
      receipt.submissionId,
    );
    if (!turn) {
      return undefined;
    }
    const known = this.dependencies.knownChildren.get(childThreadId);
    if (known?.parent === state && known.preInputTurnId !== undefined) {
      // Give concurrent acknowledgements one reconciliation pass to arrive. An unknown
      // send cannot veto a later, independently verified receipt indefinitely.
      const between = turns.slice(
        turns.findIndex((t) => t.id === receipt.predecessorNativeTurnId) + 1,
        turns.indexOf(turn),
      );
      if (
        custody.attempt === 0 &&
        between.length &&
        !known.assignment.nativeTurnId &&
        [...(this.calls.get(state)?.values() ?? [])].some(
          (call) =>
            !call.closed &&
            !call.toolCompleted &&
            call.targets.some((target) => target.childThreadId === childThreadId),
        )
      ) {
        return undefined;
      }
      // Only earlier *acknowledged* turns can order this receipt. Promote them in native order.
      for (const earlier of between) {
        const other = [...(this.pending.get(state)?.values() ?? [])].find(
          (entry) =>
            entry.receipt.childThreadId === childThreadId &&
            entry.receipt.predecessorNativeTurnId === receipt.predecessorNativeTurnId &&
            entry.receipt.submissionId === earlier.id &&
            this.isObserving(state, entry),
        );
        if (other) {
          this.promote(state, other, earlier, turns);
          if (this.isObserving(state, other)) {
            return undefined;
          }
        }
      }
    }
    const previous = this.dependencies.currentChild(childThreadId);
    if (previous && !previous.terminal && previous.nativeTurnId !== receipt.submissionId) {
      await this.dependencies.recovery.reconcileRegisteredChild(previous);
    }
    return this.isObserving(state, custody) ? { turn, turns } : undefined;
  }

  private async reconcile(state: ParentState, custody: SubmissionCustody): Promise<void> {
    if (!this.isObserving(state, custody)) {
      return;
    }
    try {
      const history = await this.readSubmissionTurn(state, custody);
      if (history) {
        this.promote(state, custody, history.turn, history.turns);
      }
    } catch (error) {
      embeddedAgentLog.warn("Failed to reconcile an accepted native follow-up receipt", {
        error: formatErrorMessage(error),
      });
    }
    if (!this.isObserving(state, custody)) {
      return;
    }
    custody.timer = setTimeout(
      () => {
        custody.timer = undefined;
        void this.reconcile(state, custody);
      },
      delayForAttempt(DEFAULT_RECOVERY_POLL_DELAYS_MS, custody.attempt++),
    );
    custody.timer.unref();
  }

  private finishCustody(state: ParentState, custody: SubmissionCustody): void {
    custody.phase = "settled";
    clearTimeout(custody.timer);
    const entries = this.pending.get(state);
    for (const [key, entry] of entries ?? []) {
      if (entry === custody) {
        entries!.delete(key);
      }
    }
    if (!entries?.size) {
      this.pending.delete(state);
    }
    custody.release();
    custody.completionCustody?.release();
    this.dependencies.onSettled(state);
  }

  private admitTurn(
    state: ParentState,
    custody: SubmissionCustody,
    turn: JsonObject,
    history?: readonly JsonObject[],
  ): boolean {
    const { receipt, owner, completionCustody } = custody;
    if (
      readString(turn, "id") !== receipt.submissionId ||
      this.disposed ||
      !this.isCurrent(state)
    ) {
      return false;
    }
    let known = this.dependencies.knownChildren.get(receipt.childThreadId);
    if (!known) {
      if (!history) {
        return false;
      }
      this.dependencies.restoreKnownChild(state, {
        runId: receipt.predecessorRunId,
        childThreadId: receipt.childThreadId,
        nativeTurnId: receipt.predecessorNativeTurnId,
      });
      known = this.dependencies.knownChildren.get(receipt.childThreadId);
      if (known && known.assignment.runId === receipt.predecessorRunId) {
        known.assignment.terminal = true;
      }
    }
    if (known?.parent !== state) {
      return false;
    }
    // Resolve the initial assignment only after its exact accepted turn is observed.
    const observedBoundary = known.preInputTurnId === receipt.predecessorNativeTurnId;
    const pendingTurn = known.pendingTurns.some(
      (pending) => pending.turnId === receipt.submissionId,
    );
    const initial =
      observedBoundary &&
      known.assignment.runId === receipt.predecessorRunId &&
      (!known.assignment.nativeTurnId || known.assignment.nativeTurnId === receipt.submissionId);
    const runId = initial
      ? known.assignment.runId
      : codexNativeSubagentRunId(receipt.childThreadId, receipt.submissionId);
    // A later receipt may have observed a completed successor as its own predecessor.
    // If so, history must prove both links up to the exact acknowledged turn.
    const orderedSuccessor =
      history &&
      (observedBoundary ||
        (known.preInputTurnId !== undefined &&
          known.assignment.nativeTurnId &&
          findCodexNativeSuccessorTurn(
            history,
            receipt.predecessorNativeTurnId,
            known.assignment.nativeTurnId,
          ))) &&
      findCodexNativeSuccessorTurn(history, known.assignment.nativeTurnId, receipt.submissionId);
    // A late exact receipt can name a completed turn behind the current assignment.
    // Deliver its own result without moving the receiver or granting it execution.
    const earlier =
      observedBoundary &&
      history &&
      findCodexNativeSuccessorTurn(history, receipt.submissionId, known.assignment.nativeTurnId);
    if (
      !pendingTurn &&
      !orderedSuccessor &&
      !earlier &&
      (known.assignment.runId === receipt.predecessorRunId
        ? !initial && known.assignment.nativeTurnId !== receipt.predecessorNativeTurnId
        : known.assignment.runId !== runId)
    ) {
      return false;
    }
    const status = readString(turn, "status");
    const nativeState = status === "inProgress" ? "active" : readNativeTurnEnd(turn);
    const needsOrder = initial && !history && !known.assignment.nativeTurnId;
    if (
      !nativeState ||
      (needsOrder && this.hasUnresolvedCompletion(state, receipt.childThreadId, custody))
    ) {
      return false;
    }
    let historical: ChildState | undefined;
    if (earlier) {
      const original = this.dependencies.registeredChild(receipt.predecessorRunId);
      const existing =
        original?.parentThreadId === state.parentThreadId &&
        original.childThreadId === receipt.childThreadId &&
        original.nativeTurnId === receipt.submissionId;
      historical = this.dependencies.registerChild(
        state,
        {
          runId: existing ? original.runId : runId,
          childThreadId: receipt.childThreadId,
          nativeTurnId: receipt.submissionId,
        },
        { completionCustody },
      );
      if (!historical) {
        return false;
      }
      historical.nativeTurnState = nativeState;
      known.observedTurns.set(receipt.submissionId, { state: nativeState });
    } else if (known.assignment.runId === runId) {
      // Re-register the initial turn to bind its event sink if custody arrived after turn/started.
      const child =
        (initial ? undefined : this.dependencies.currentChild(receipt.childThreadId)) ??
        this.dependencies.registerChild(
          state,
          { runId, childThreadId: receipt.childThreadId, nativeTurnId: receipt.submissionId },
          { admitAssignment: true, completionCustody },
        );
      if (!child) {
        return false;
      }
      child.nativeTurnState = nativeState;
      child.completionCustody ??= completionCustody?.retain();
    } else {
      const pending = queueSubmissionTurn(known, receipt.submissionId, nativeState, history);
      pending.admittedSubmission = receipt;
      pending.completionCustody ??= completionCustody?.retain();
      if (owner && pending.admittedOwner !== owner && [...state.owners.values()].includes(owner)) {
        pending.admittedOwner = owner;
        owner.onDirectChildAccepted?.();
      }
      this.dependencies.admitFollowup(known);
    }
    const child = historical ?? this.dependencies.currentChild(receipt.childThreadId);
    if (!child || (!historical && child.runId !== runId)) {
      return false;
    }
    if (initial || historical) {
      custody.promotedChild = child;
    }
    if (nativeState === "active") {
      this.dependencies.resumeChild(child);
    } else if (Array.isArray(turn.items)) {
      void this.dependencies
        .completeChild(
          { method: "turn/completed", params: { threadId: receipt.childThreadId, turn } },
          child,
        )
        .catch((error: unknown) => logRecoveryFailure(receipt.childThreadId, error));
    }
    return true;
  }

  private track(state: ParentState, operation: Promise<void>): Promise<void> {
    const writes = this.writes.get(state) ?? new Set<Promise<void>>();
    writes.add(operation);
    this.writes.set(state, writes);
    const remove = () => {
      writes.delete(operation);
      if (!writes.size) {
        this.writes.delete(state);
      }
      this.dependencies.onSettled(state);
    };
    void operation.then(remove, remove);
    return operation;
  }
}
