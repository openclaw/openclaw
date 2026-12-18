import { isDeepStrictEqual } from "node:util";
import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readItem } from "./event-projector-values.js";
import type { CodexNativeSubagentAdmissionCustody } from "./native-subagent-admission-custody.js";
import type { CodexNativeSubagentAssignmentInventory } from "./native-subagent-assignment-inventory.js";
import {
  codexNativeSubagentRunId,
  findCodexNativeSuccessorTurn,
  readThreadParentThreadId,
  type NativeSubagentAssignment,
} from "./native-subagent-assignment.js";
import {
  readNativeTurnEnd,
  readTurnCompletion,
  retainTurnCompletion,
} from "./native-subagent-history-recovery.js";
import {
  findNativeChildInteraction,
  releaseNativeModelExecution,
  resolveNativeModelCompletion,
} from "./native-subagent-model-source.js";
import type {
  ParentOwner,
  ParentState,
  ChildState,
  KnownChild,
  NativeSubagentMonitorClient,
  NativeModelSourceRequest,
  NativeModelSourceCapture,
} from "./native-subagent-monitor-types.js";
import { isNoFinalCompletion } from "./native-subagent-notification.js";
import {
  DEFAULT_RECOVERY_POLL_DELAYS_MS,
  logRecoveryFailure,
  type CodexNativeSubagentRecoveryCoordinator,
} from "./native-subagent-recovery-coordinator.js";
import { delayForAttempt } from "./native-subagent-retry.js";
import {
  createNativeSubagentSubmissionCalls,
  type NativeSubmissionCallDependencies,
  type NativeSubagentSubmissionCall as SubmissionCall,
} from "./native-subagent-submission-call.js";
import type {
  CodexNativeSubagentSubmission,
  CodexNativeSubagentSubmissionAcknowledgement,
} from "./native-subagent-submission.js";
import {
  readCollaborationWait,
  type CollaborationWait,
} from "./native-subagent-turn-observation.js";
import { isJsonObject, type JsonObject, type CodexServerNotification } from "./protocol.js";

type SubmissionCustody = {
  completionCustody?: AgentHarnessCompletionCustody;
  receipt: CodexNativeSubagentSubmission;
  owner?: ParentOwner;
  release: () => void;
  recorded: Promise<void>;
  phase: "captured" | "detached" | "promoting" | "settled";
  attempt: number;
  timer?: ReturnType<typeof setTimeout>;
  deferred?: {
    start?: CodexServerNotification;
    completion?: CodexServerNotification;
  };
  resumeExecution?: ReturnType<NonNullable<AgentHarnessCompletionCustody["pauseExecution"]>>;
};
type DeferredActivity = {
  custody: SubmissionCustody;
  status?: CodexServerNotification;
  statusSuperseded?: true;
  wait?: CollaborationWait;
};
type SubmissionDependencies = NativeSubmissionCallDependencies & {
  admissionCustody: Pick<CodexNativeSubagentAdmissionCustody, "submissionInteraction" | "entries">;
  isCurrent: (state: ParentState) => boolean;
  assertPersistenceCurrent: (state: ParentState) => void;
  client: NativeSubagentMonitorClient;
  recovery: CodexNativeSubagentRecoveryCoordinator;
  restoreKnownChild: (state: ParentState, assignment: NativeSubagentAssignment) => void;
  registerChild: (
    state: ParentState,
    assignment: NativeSubagentAssignment,
    options: { admitAssignment: true; completionCustody?: AgentHarnessCompletionCustody },
  ) => ChildState | undefined;
  admitFollowup: (known: KnownChild, verifiedTurnId?: string) => ChildState | undefined;
  resumeChild: (child: ChildState) => void;
  completeChild: (notification: CodexServerNotification, child: ChildState) => Promise<void>;
  replay: (notification: CodexServerNotification, mode?: "recovery") => Promise<void>;
  startWait: (child: ChildState, wait: CollaborationWait, project: boolean) => void;
  retain: (state: ParentState, childThreadId: string) => () => void;
  recordPendingAssignment: CodexNativeSubagentAssignmentInventory["recordSubmission"];
  onSettled: (state: ParentState) => void;
};

export class CodexNativeSubagentSubmissionOwner {
  private readonly calls = new Map<ParentState, Map<string, SubmissionCall>>();
  private readonly pending = new Map<ParentState, Map<string, SubmissionCustody>>();
  private readonly writes = new Map<ParentState, Set<Promise<void>>>();
  private readonly deferredStarts = new WeakMap<
    KnownChild,
    { current?: string; byTurn: Map<string, DeferredActivity> }
  >();
  readonly modelInputs: ReturnType<typeof createNativeSubagentSubmissionCalls>;
  private disposed = false;

  constructor(private readonly dependencies: SubmissionDependencies) {
    this.modelInputs = createNativeSubagentSubmissionCalls(this.calls, dependencies, this);
  }

  isCurrent(state: ParentState): boolean {
    // A late observer during the final write drain cannot retire the receipts
    // still owned by detached deliveries. Explicit parent retirement can.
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
      (!this.dependencies.hasObservationBacking?.(
        state.parentThreadId,
        custody.receipt.childThreadId,
      ) ||
        custody.completionCustody?.isCurrent() === false)
    ) {
      this.finishCustody(state, custody);
      return false;
    }
    return true;
  }

  observeHookAcknowledgement(
    state: ParentState,
    receipt: CodexNativeSubagentSubmissionAcknowledgement,
    owner: ParentOwner,
  ): void {
    this.modelInputs.observeCall(state, receipt.parentTurnId, {
      id: receipt.callId,
      receiverThreadIds: [receipt.childThreadId],
    });
    const call = this.calls.get(state)?.get(`${receipt.parentTurnId}\0${receipt.callId}`);
    if (!call || call.closed) {
      return;
    }
    if (
      (call.owner && call.owner !== owner) ||
      (!call.targets.some((target) => target.childThreadId === receipt.childThreadId) &&
        call.modelInput?.threadId !== receipt.childThreadId)
    ) {
      throw new Error("Codex native submission receipt does not match its admitted call");
    }
    call.owner ??= owner;
    call.submissionId = receipt.submissionId;
    this.modelInputs.acceptNativeSubmission(state, call);
  }

  observeOutput(state: ParentState, turnId: string | undefined, item: JsonObject): void {
    if (item.type !== "function_call_output" || !turnId) {
      return;
    }
    const callId = readString(item, "call_id");
    const key = `${turnId}\0${callId ?? ""}`;
    const call = this.calls.get(state)?.get(key);
    if (!call || call.closed) {
      return;
    }
    let output: unknown;
    try {
      output = JSON.parse(readString(item, "output") ?? "");
    } catch {}
    const submissionId = isJsonObject(output)
      ? readString(output, "submission_id")?.trim()
      : undefined;
    if (!submissionId) {
      call.closed = true;
      this.modelInputs.settleSubmissionModelInput(call, false);
      return;
    }
    call.submissionId = submissionId;
    this.modelInputs.acceptNativeSubmission(state, call);
  }

  bind(state: ParentState, turnId: string): void {
    for (const call of this.calls.get(state)?.values() ?? []) {
      if (call.parentTurnId === turnId && call.submissionId) {
        this.modelInputs.acceptNativeSubmission(state, call);
      }
    }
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

  hasSubmission(
    childThreadId: string,
    turnId: string | undefined,
    interrupted?: ReadonlySet<string>,
  ): boolean {
    const known = this.dependencies.knownChildren.get(childThreadId);
    if (!known || !turnId) {
      return false;
    }
    if (known.pendingTurns.some((turn) => turn.turnId === turnId && turn.admittedSubmission)) {
      return true;
    }
    for (const { receipt, phase } of this.pending.get(known.parent)?.values() ?? []) {
      if (
        phase !== "settled" &&
        receipt.childThreadId === childThreadId &&
        (receipt.submissionId === turnId ||
          (interrupted?.has(receipt.submissionId) && receipt.predecessorNativeTurnId === turnId))
      ) {
        return true;
      }
    }
    return false;
  }

  // Receipt order tells us when a live notification may have skipped a turn.
  // Only history distinguishes a missed turn from an opaque steer.
  hasEarlierReceipt(known: KnownChild, turnId: string): boolean {
    let earlier = false;
    for (const { receipt, phase } of this.pending.get(known.parent)?.values() ?? []) {
      if (receipt.childThreadId !== known.assignment.childThreadId) {
        continue;
      }
      if (receipt.submissionId === turnId) {
        return earlier;
      }
      earlier ||= phase === "captured" || phase === "detached";
    }
    return false;
  }

  // A resumed turn has a new native id, but delivery and acknowledgement
  // still belong to the receipt that created the assignment.
  private *childSubmissions(state: ParentState, child: ChildState) {
    for (const custody of this.pending.get(state)?.values() ?? []) {
      const { childThreadId, submissionId } = custody.receipt;
      if (
        childThreadId === child.childThreadId &&
        codexNativeSubagentRunId(childThreadId, submissionId) === child.runId
      ) {
        yield custody;
      }
    }
  }

  promotedCompletionCustody(
    state: ParentState,
    child: ChildState,
  ): AgentHarnessCompletionCustody | undefined {
    for (const custody of this.childSubmissions(state, child)) {
      if (custody.phase === "promoting") {
        return custody.completionCustody;
      }
    }
    return undefined;
  }

  hasCustody(state: ParentState): boolean {
    return (
      Boolean(this.pending.get(state)?.size || this.writes.get(state)?.size) ||
      [...(this.calls.get(state)?.values() ?? [])].some((call) =>
        this.modelInputs.hasSubmissionCallCustody(state, call),
      )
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
          custody.phase = "detached";
          custody.owner = undefined;
          custody.release();
        }
        if (this.isObserving(state, custody)) {
          this.pauseWhileWaiting(state, custody);
        }
      }
    }
  }

  retire(state: ParentState, deliveries?: ReadonlyMap<string, ChildState>): void {
    for (const call of this.calls.get(state)?.values() ?? []) {
      this.modelInputs.settleSubmissionModelInput(call, false);
      call.completionCustody?.release();
    }
    this.calls.delete(state);
    const entries = this.pending.get(state);
    for (const [key, custody] of entries ?? []) {
      if (deliveries) {
        const { childThreadId, submissionId } = custody.receipt;
        const child = deliveries.get(codexNativeSubagentRunId(childThreadId, submissionId));
        // Delivery survives client close. Keep its exact receipt through retry
        // so settleChild can acknowledge it before the next client restores it.
        if (
          child?.terminal &&
          child.pendingCompletion &&
          child.parentThreadId === state.parentThreadId
        ) {
          continue;
        }
      }
      entries?.delete(key);
      custody.phase = "settled";
      clearTimeout(custody.timer);
      custody.release();
      custody.completionCustody?.release();
    }
    if (!entries?.size) {
      this.pending.delete(state);
    }
  }

  beginDisposal(): void {
    this.disposed = true;
  }

  dispose(deliveries: ReadonlyMap<string, ChildState>): void {
    for (const state of new Set([...this.pending.keys(), ...this.calls.keys()])) {
      this.retire(state, deliveries);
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
  ): void {
    if (this.disposed || !this.isCurrent(state)) {
      return;
    }
    const entries = this.pending.get(state) ?? new Map<string, SubmissionCustody>();
    const key = `${receipt.parentTurnId}\0${receipt.callId}\0${receipt.childThreadId}`;
    if (entries.has(key)) {
      return;
    }
    const foreground = state.owners.size > 0;
    const custody: SubmissionCustody = {
      completionCustody: completionCustody?.retain(),
      receipt,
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
    const observed = this.modelInputs.readObservedSubmissionTurn(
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

  admitNotification(threadId: string, notification: CodexServerNotification): boolean {
    const { method, params } = notification;
    const start = method === "turn/started";
    const completion = method === "turn/completed";
    if (
      !start &&
      !completion &&
      method !== "thread/status/changed" &&
      method !== "item/started" &&
      method !== "item/completed" &&
      method !== "thread/closed" &&
      method !== "thread/started"
    ) {
      return true;
    }
    const known = this.dependencies.knownChildren.get(threadId);
    if (!known) {
      return true;
    }
    const turnId =
      isJsonObject(params) && isJsonObject(params.turn) ? readString(params.turn, "id") : undefined;
    const queued = this.deferredStarts.get(known);
    if (queued) {
      if (method === "thread/closed" || method === "thread/started") {
        this.deferredStarts.delete(known);
      } else if (method === "thread/status/changed" && queued.current) {
        const activity = queued.byTurn.get(queued.current);
        if (activity) {
          if (isJsonObject(params) && isJsonObject(params.status)) {
            activity.status = notification;
            activity.statusSuperseded = undefined;
            if (params.status.type !== "active") {
              activity.wait = undefined;
            }
          }
          return false;
        }
      } else if (method === "item/started" || method === "item/completed") {
        const activity = queued.byTurn.get(readString(params, "turnId") ?? "");
        if (activity && isJsonObject(params)) {
          const wait = readCollaborationWait(readItem(params.item));
          if (wait && (method === "item/started" || activity.wait?.itemId === wait.itemId)) {
            activity.statusSuperseded = true;
            activity.wait = method === "item/started" ? wait : undefined;
          }
        }
      } else if (completion && turnId) {
        queued.byTurn.delete(turnId);
      }
    }
    if (!start && !completion) {
      return true;
    }
    const target = this.turnTarget(threadId, turnId);
    const newStart = start && turnId && !known.observedTurns.has(turnId);
    if (typeof target === "boolean") {
      if (target && newStart && queued) {
        queued.current = undefined;
      }
      return completion || target;
    }
    const { state, custody } = target;
    if (start && custody.deferred?.start) {
      return false;
    }
    const wait = custody.deferred ? undefined : this.beginObservation(state, custody);
    if (newStart && wait !== false && !custody.deferred?.completion) {
      const starts = queued ?? { byTurn: new Map<string, DeferredActivity>(), current: turnId };
      if (starts.byTurn.get(turnId)?.custody !== custody) {
        starts.byTurn.set(turnId, { custody });
        starts.current = turnId;
        this.deferredStarts.set(known, starts);
      }
    }
    if (typeof wait === "boolean") {
      return wait;
    }
    custody.deferred ??= {};
    if (start) {
      custody.deferred.start ??= notification;
    } else {
      retainTurnCompletion(custody.deferred, notification);
    }
    if (wait) {
      void this.replayWhenOpen(state, known, custody, wait).catch((error: unknown) =>
        logRecoveryFailure(threadId, error),
      );
    }
    return false;
  }

  resumeActivity(child: ChildState): void {
    const known = this.dependencies.knownChildren.get(child.childThreadId);
    const queued = known && this.deferredStarts.get(known);
    if (!known || !queued || !child.nativeTurnId) return;
    const entry = queued.byTurn.get(child.nativeTurnId);
    if (
      !entry ||
      this.dependencies.currentChild(child.childThreadId) !== child ||
      child.terminal ||
      child.nativeTurnState !== "active"
    ) {
      return;
    }
    queued.byTurn.delete(child.nativeTurnId);
    const { custody, status, wait } = entry;
    if (
      custody.phase === "settled" ||
      custody.completionCustody?.isCurrent() === false ||
      !this.isCurrent(known.parent)
    ) {
      return;
    }
    if (wait) {
      this.dependencies.startWait(child, wait, !status || entry.statusSuperseded === true);
    }
    if (status) {
      void this.dependencies
        .replay(status, entry.statusSuperseded ? "recovery" : undefined)
        .catch((error: unknown) => logRecoveryFailure(child.childThreadId, error));
    }
  }

  private async replayWhenOpen(
    state: ParentState,
    known: KnownChild,
    custody: SubmissionCustody,
    wait: () => Promise<void>,
  ): Promise<void> {
    const { childThreadId } = custody.receipt;
    const pending = custody.deferred;
    try {
      let admission: boolean | (() => Promise<void>) = wait;
      while (typeof admission === "function") {
        try {
          await admission();
        } catch {
          if (this.isObserving(state, custody)) {
            this.finishCustody(state, custody);
          }
          return;
        }
        if (
          this.dependencies.knownChildren.get(childThreadId) !== known ||
          known.parent !== state
        ) {
          return;
        }
        admission = this.beginObservation(state, custody);
      }
      if (!admission) {
        return;
      }
    } finally {
      custody.deferred = undefined;
    }
    const { replay } = this.dependencies;
    await Promise.all([
      pending?.start && replay(pending.start),
      pending?.completion && replay(pending.completion),
    ]);
  }

  async withModelTurn(
    request: NativeModelSourceRequest,
    capture: () => Promise<NativeModelSourceCapture | undefined>,
  ): Promise<NativeModelSourceCapture | undefined> {
    const target = this.turnTarget(request.threadId, request.turnId);
    if (typeof target === "boolean") {
      return target ? capture() : undefined;
    }
    const { state, custody } = target;
    for (;;) {
      request.signal?.throwIfAborted();
      const admission = this.beginObservation(state, custody);
      if (typeof admission === "boolean") {
        if (!admission) {
          return undefined;
        }
        break;
      }
      await admission(request.signal);
      if (
        this.dependencies.knownChildren.get(request.threadId)?.parent !== state ||
        !this.isCurrent(state)
      ) {
        return undefined;
      }
      if (custody.phase === "promoting") {
        break;
      }
    }
    let source: NativeModelSourceCapture | undefined;
    try {
      source = await capture();
      if (source && custody.completionCustody?.isCurrent() === false) {
        source.release();
        return undefined;
      }
      return source;
    } finally {
      if (!source && this.isObserving(state, custody)) {
        this.pauseWhileWaiting(state, custody);
      }
    }
  }

  private turnTarget(threadId: string | undefined, turnId: string | undefined) {
    if (!threadId || !turnId) {
      return true;
    }
    const known = this.dependencies.knownChildren.get(threadId);
    if (!known) {
      return true;
    }
    const state = known.parent;
    let waiting = false;
    for (const custody of this.pending.get(state)?.values() ?? []) {
      if (custody.phase !== "detached" || custody.receipt.childThreadId !== threadId) {
        continue;
      }
      if (custody.receipt.submissionId === turnId) {
        // A queued turn already has execution authority. Only history recovery
        // still depends on this receipt; do not gate its live answer a second time.
        if (known.pendingTurns.some((turn) => turn.admittedSubmission === custody.receipt)) {
          return true;
        }
        return { state, custody };
      }
      waiting = true;
    }
    return (
      !waiting ||
      state.owners.size > 0 ||
      Boolean(state.pendingRegistrations?.size) ||
      !known.assignment.terminal ||
      known.pendingTurns.length > 0 ||
      Boolean(
        findNativeChildInteraction(known, turnId, this.dependencies.admissionCustody.entries)
          ?.interaction.modelSource,
      ) ||
      [...(this.calls.get(state)?.values() ?? [])].some((call) =>
        call.targets.some((target) => target.childThreadId === threadId),
      )
    );
  }

  settleQueuedExecution(known: KnownChild, pending: KnownChild["pendingTurns"][number]): void {
    const submission = pending.admittedSubmission;
    const params = pending.completion?.params;
    if (
      submission &&
      isJsonObject(params) &&
      isJsonObject(params.turn) &&
      params.turn.id === submission.submissionId &&
      this.isCurrent(known.parent)
    ) {
      const observed = readTurnCompletion(params.turn, submission.childThreadId, "notification");
      const completion = observed && resolveNativeModelCompletion(pending, observed);
      // Disposal can precede promotion. Save the terminal reply before giving
      // up execution, but keep waiting for history after an empty notification.
      if (completion && !isNoFinalCompletion(completion)) {
        this.dependencies.recordPendingAssignment(
          known.parent,
          submission,
          this.nativeParentThreadId(known.parent, submission.childThreadId),
          { completion, custody: pending.completionCustody },
        );
      }
    }
    // A completion without a start can leave the input buffered. A retry
    // still owns the receipt, but must not keep the Gateway executing it.
    if (submission) {
      this.dependencies.admissionCustody
        .submissionInteraction(known.parent, submission)
        ?.settleExecution();
    }
    pending.admittedOwner = undefined;
    releaseNativeModelExecution(pending);
    pending.completionCustody?.settleExecution();
  }

  private pauseWhileWaiting(state: ParentState, custody: SubmissionCustody): void {
    if (custody.phase !== "detached" || !custody.timer || custody.resumeExecution) {
      return;
    }
    // A handoff reads the interrupted assignment asynchronously. Its receipt
    // may already have a retry timer, but the Gateway still owns this read.
    const known = this.dependencies.knownChildren.get(custody.receipt.childThreadId);
    if (
      known?.pendingTurns.some(
        (turn) => turn.admittedSubmission === custody.receipt && turn.reconcilingInterruption,
      )
    ) {
      return;
    }
    const resumeModel = this.dependencies.admissionCustody
      .submissionInteraction(state, custody.receipt)
      ?.pause();
    const resume = custody.completionCustody?.pauseExecution?.();
    if (resume || resumeModel) {
      custody.resumeExecution = () => {
        const admitted = resume?.() ?? true;
        return admitted === true && resumeModel ? resumeModel() : admitted;
      };
    }
  }

  private beginObservation(state: ParentState, custody: SubmissionCustody) {
    if (!this.isObserving(state, custody)) {
      return false;
    }
    const result = custody.resumeExecution?.();
    if (typeof result === "function") {
      this.scheduleRetry(state, custody);
      return result;
    }
    if (result === false) {
      this.finishCustody(state, custody);
      return false;
    }
    custody.resumeExecution = undefined;
    return true;
  }

  private queuedCustody(state: ParentState, receipt: CodexNativeSubagentSubmission) {
    for (const custody of this.pending.get(state)?.values() ?? []) {
      if (custody.receipt === receipt) {
        return custody;
      }
    }
    return undefined;
  }

  beginHandoff(state: ParentState, receipt: CodexNativeSubagentSubmission) {
    const custody = this.queuedCustody(state, receipt);
    if (!custody || this.beginObservation(state, custody) !== true) {
      return undefined;
    }
    return () => this.pauseWhileWaiting(state, custody);
  }

  transferQueued(state: ParentState, receipt: CodexNativeSubagentSubmission): void {
    const custody = this.queuedCustody(state, receipt);
    if (custody) {
      this.transferExecution(custody);
    }
  }

  private promote(
    state: ParentState,
    custody: SubmissionCustody,
    turn: JsonObject,
    history?: readonly JsonObject[],
  ): void {
    if (this.beginObservation(state, custody) !== true) {
      return;
    }
    if (!this.admitTurn(state, custody, turn, history)) {
      this.pauseWhileWaiting(state, custody);
      return;
    }
    this.transferExecution(custody);
  }

  private transferExecution(custody: SubmissionCustody): void {
    if (custody.phase === "promoting" || custody.phase === "settled") {
      return;
    }
    // Only the registered child owns execution. Until then a failed handoff
    // still needs the receipt's observation timer, even with a queued answer.
    custody.phase = "promoting";
    custody.completionCustody?.settleExecution();
    custody.resumeExecution = undefined;
    clearTimeout(custody.timer);
    custody.release();
  }

  dropInterrupted(state: ParentState, receipt: CodexNativeSubagentSubmission): void {
    for (const custody of this.pending.get(state)?.values() ?? []) {
      if (isDeepStrictEqual(custody.receipt, receipt)) {
        this.finishCustody(state, custody);
      }
    }
  }

  settleChild(state: ParentState, child: ChildState): void {
    for (const custody of this.childSubmissions(state, child)) {
      if (custody.phase === "settled") {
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
      for (const custody of this.childSubmissions(state, child)) {
        await custody.recorded;
        assertAdmission();
        if (
          state.submissionStore &&
          !(await state.submissionStore.consume(custody.receipt, assertAdmission))
        ) {
          throw new Error("Cancelled native follow-up receipt was not acknowledged.");
        }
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
    const previous = this.dependencies.currentChild(childThreadId);
    if (previous && !previous.terminal && previous.nativeTurnId !== receipt.submissionId) {
      await this.dependencies.recovery.reconcileRegisteredChild(previous);
    }
    return this.isObserving(state, custody) ? { turn, turns } : undefined;
  }

  private async reconcile(state: ParentState, custody: SubmissionCustody): Promise<void> {
    if (this.beginObservation(state, custody) !== true) {
      return;
    }
    try {
      const observed = await this.readSubmissionTurn(state, custody);
      if (observed) {
        this.promote(state, custody, observed.turn, observed.turns);
      }
    } catch (error) {
      embeddedAgentLog.warn("Failed to reconcile an accepted native follow-up receipt", {
        error: formatErrorMessage(error),
      });
    }
    this.scheduleRetry(state, custody);
  }

  private scheduleRetry(state: ParentState, custody: SubmissionCustody): void {
    if (custody.timer || !this.isObserving(state, custody)) {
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
    this.pauseWhileWaiting(state, custody);
  }

  private finishCustody(state: ParentState, custody: SubmissionCustody): void {
    custody.phase = "settled";
    const known = this.dependencies.knownChildren.get(custody.receipt.childThreadId);
    const queued = known && this.deferredStarts.get(known);
    if (queued?.byTurn.get(custody.receipt.submissionId)?.custody === custody) {
      queued.byTurn.delete(custody.receipt.submissionId);
    }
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
    this.dependencies.admissionCustody.submissionInteraction(state, custody.receipt)?.release();
    this.dependencies.onSettled(state);
  }

  private admitTurn(
    state: ParentState,
    { receipt, owner, completionCustody }: SubmissionCustody,
    turn: JsonObject,
    history?: readonly JsonObject[],
  ): boolean {
    if (
      readString(turn, "id") !== receipt.submissionId ||
      this.disposed ||
      !this.isCurrent(state)
    ) {
      return false;
    }
    const runId = codexNativeSubagentRunId(receipt.childThreadId, receipt.submissionId);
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
    // Reads for inputs accepted against the same assignment can finish out of order.
    // A later receipt must not strand an accepted turn visible between them.
    if (history) {
      const current = history.findIndex(
        (entry) => readString(entry, "id") === known.assignment.nativeTurnId,
      );
      if (
        current < 0 ||
        current > history.indexOf(turn) ||
        history
          .slice(current + 1, history.indexOf(turn))
          .some((entry) => this.hasSubmission(receipt.childThreadId, readString(entry, "id")))
      ) {
        return false;
      }
    }
    const status = readString(turn, "status");
    const nativeState = status === "inProgress" ? "active" : readNativeTurnEnd(turn);
    if (!nativeState) {
      return false;
    }
    // A completion can be the only live observation of an accepted turn.
    // Keep its payload on the same queue as a turn with a visible start.
    const hasTerminalPayload = nativeState !== "active" && Array.isArray(turn.items);
    const liveResult = !history && hasTerminalPayload;
    if (
      !liveResult &&
      known.assignment.runId !== receipt.predecessorRunId &&
      known.assignment.runId !== runId &&
      !known.pendingTurns.some((pending) => pending.turnId === receipt.submissionId)
    ) {
      // Two accepted inputs can name the same predecessor. Only cross the intervening
      // assignment when the same worker snapshot proves predecessor, assignment, then input.
      if (!history || !known.assignment.nativeTurnId) {
        return false;
      }
      const prior = findCodexNativeSuccessorTurn(
        history,
        receipt.predecessorNativeTurnId,
        known.assignment.nativeTurnId,
      );
      if (!prior) {
        return false;
      }
      const distance = history.indexOf(turn) - history.indexOf(prior);
      const end = readNativeTurnEnd(prior);
      const current = this.dependencies.currentChild(receipt.childThreadId);
      if (
        distance < 1 ||
        !end ||
        current?.cancellationRequested ||
        // A concurrent read may end at the interruption. Recover any intervening
        // continuation under its old assignment before retiring that assignment.
        (end === "interrupted"
          ? distance !== 1 || current?.nativeTurnState !== "interrupted"
          : !known.assignment.terminal)
      ) {
        return false;
      }
    }
    if (
      known.assignment.runId === receipt.predecessorRunId &&
      known.assignment.nativeTurnId !== receipt.predecessorNativeTurnId
    ) {
      return false;
    }
    // A start may race the recording of the resumed response. Keep polling this
    // receipt until history reaches it or the child supplies the answer directly.
    if (
      !history &&
      nativeState === "active" &&
      known.assignment.runId !== runId &&
      this.dependencies.currentChild(receipt.childThreadId)?.nativeTurnState === "interrupted"
    ) {
      return false;
    }
    if (known.assignment.runId === runId) {
      const child =
        this.dependencies.currentChild(receipt.childThreadId) ??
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
      let pending = known.pendingTurns.find(
        (candidate) => candidate.turnId === receipt.submissionId,
      );
      // Backfill a missed turn ahead of live successors only when this
      // snapshot accounts for every turn we would move it past.
      const index = pending ? known.pendingTurns.indexOf(pending) : known.pendingTurns.length;
      if (history && index > 0) {
        const later = new Set(
          history.slice(history.indexOf(turn) + 1).map((entry) => readString(entry, "id")),
        );
        if (!known.pendingTurns.slice(0, index).every((other) => later.has(other.turnId))) {
          return false;
        }
      }
      if (!pending) {
        pending = { turnId: receipt.submissionId, state: nativeState };
        known.pendingTurns.splice(history ? 0 : index, 0, pending);
        known.observedTurns.set(receipt.submissionId, {});
      } else if (history && index > 0) {
        known.pendingTurns.splice(index, 1);
        known.pendingTurns.unshift(pending);
      }
      if (!pending.completion) {
        pending.state = nativeState;
      }
      pending.admittedSubmission = receipt;
      pending.completionCustody ??= completionCustody?.retain();
      // Retiring an interrupted assignment is asynchronous. Keep the observed answer
      // on its own queued turn until the monitor transfers ownership.
      if (
        hasTerminalPayload &&
        (liveResult ||
          known.pendingTurns.length > 1 ||
          pending.completion ||
          this.dependencies.currentChild(receipt.childThreadId)?.nativeTurnState === "interrupted")
      ) {
        retainTurnCompletion(pending, {
          method: "turn/completed",
          params: { threadId: receipt.childThreadId, turn },
        });
      }
      if (pending.completion) {
        this.settleQueuedExecution(known, pending);
      } else if (
        owner &&
        pending.admittedOwner !== owner &&
        [...state.owners.values()].includes(owner)
      ) {
        pending.admittedOwner = owner;
        owner.onDirectChildAccepted?.();
      }
      this.dependencies.admitFollowup(known, history ? receipt.submissionId : undefined);
    }
    const child = this.dependencies.currentChild(receipt.childThreadId);
    if (child?.runId !== runId) {
      return false;
    }
    if (nativeState === "active") {
      this.dependencies.resumeChild(child);
      if (history) {
        this.resumeActivity(child);
      }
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
