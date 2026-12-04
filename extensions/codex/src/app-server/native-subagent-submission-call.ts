import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { findCodexNativeSuccessorTurn } from "./native-subagent-assignment.js";
import { readNativeTurnEnd } from "./native-subagent-history-recovery.js";
import { assertNativeModelInputCompatible } from "./native-subagent-model-input.js";
import {
  MAX_PENDING_CHILD_ADMISSION_EVIDENCE,
  retainNativeModelSource,
} from "./native-subagent-model-source.js";
import type {
  ChildState,
  KnownChild,
  NativeModelSourceCustody,
  NativeTurnState,
  NativeModelInputRequest,
  NativeModelSourceRequest,
  ParentOwner,
  ParentState,
} from "./native-subagent-monitor-types.js";
import type {
  CodexNativeSubagentSubmission,
  CodexNativeSubagentSubmissionAcknowledgement,
} from "./native-subagent-submission.js";
import { isJsonObject, type JsonObject } from "./protocol.js";

type Predecessor =
  | { runId: string; nativeTurnId: string; terminal: boolean; observedOnly?: true }
  | { child: ChildState; known: KnownChild }
  | { receiver: KnownChild };

export type NativeSubagentSubmissionCall = {
  parentTurnId: string;
  callId: string;
  targets: Array<{
    childThreadId: string;
    predecessor: Predecessor;
    completion?: { turnId: string; state: "completed" | "failed" };
  }>;
  owner?: ParentOwner;
  submissionId?: string;
  closed?: true;
  toolCompleted?: true;
  accepted?: true;
  detached?: true;
  modelInput?: {
    threadId: string;
    source: NativeModelSourceCustody;
  };
  completionCustody?: AgentHarnessCompletionCustody;
};

export type NativeSubmissionCallDependencies = {
  onSettled: (state: ParentState) => void;
  parentOwner: (state: ParentState, turnId: string) => ParentOwner | undefined;
  knownChildren: ReadonlyMap<string, KnownChild>;
  currentChild: (threadId: string) => ChildState | undefined;
  registeredChild: (runId: string) => ChildState | undefined;
  acceptColdInput: (
    known: KnownChild,
    submissionId: string,
    custody?: AgentHarnessCompletionCustody,
    end?: "completed" | "failed",
  ) => void;
  currentModelExecution: (threadId: string) => ParentOwner | undefined;
  prepareReceiver: (state: ParentState, threadId: string) => boolean;
  hasObservationBacking?: (parentThreadId: string, childThreadId: string) => boolean;
  acceptContinuation: (
    state: ParentState,
    owner: ParentOwner,
    childThreadId: string,
    call: NativeSubagentSubmissionCall,
    modelOwner?: ParentOwner,
  ) => void;
};
type SubmissionCallOperations = {
  isCurrent: (state: ParentState) => boolean;
  capture: (
    state: ParentState,
    receipt: CodexNativeSubagentSubmission,
    owner: ParentOwner | undefined,
    persist: boolean,
    completionCustody?: AgentHarnessCompletionCustody,
    observedEnd?: "completed" | "failed",
  ) => void;
  observeKnownChild: (threadId: string) => void;
};
type SubmissionCalls = Map<ParentState, Map<string, NativeSubagentSubmissionCall>>;

export function createNativeSubagentSubmissionCalls(
  calls: SubmissionCalls,
  dependencies: NativeSubmissionCallDependencies,
  operations: SubmissionCallOperations,
) {
  function admitModelInput(
    state: ParentState,
    owner: ParentOwner,
    request: NativeModelInputRequest,
    pendingModelSources: number,
    preparedOwner?: ParentOwner,
  ): void {
    if (!owner.modelSource || !operations.isCurrent(state)) {
      throw new Error("Codex native input has no admitted model source");
    }
    const receiver = dependencies.currentModelExecution(request.targetThreadId);
    assertNativeModelInputCompatible(owner, receiver ?? owner);
    for (const entries of calls.values()) {
      for (const pending of entries.values()) {
        if (pending.modelInput?.threadId === request.targetThreadId) {
          assertNativeModelInputCompatible(owner, pending.modelInput.source.owner);
        }
      }
    }
    const key = `${request.turnId}\0${request.itemId}`;
    if (owner.modelSource.hasOperatorSource && !calls.get(state)?.has(key)) {
      const reservations = [...calls.values()].reduce(
        (count, entries) =>
          count +
          [...entries.values()].filter(
            (call) => call.modelInput?.source.owner.modelSource?.hasOperatorSource,
          ).length,
        0,
      );
      if (reservations + pendingModelSources >= MAX_PENDING_CHILD_ADMISSION_EVIDENCE) {
        throw new Error("Codex pending native input admission capacity reached");
      }
    }
    observeCall(state, request.turnId, {
      id: request.itemId,
      receiverThreadIds: [request.targetThreadId],
    });
    const call = calls.get(state)?.get(key);
    if (
      !call ||
      call.closed ||
      call.owner !== owner ||
      call.modelInput?.threadId !== request.targetThreadId
    ) {
      throw new Error("Codex native input reused an unsettled call identity");
    }
    if (preparedOwner && call.modelInput.source.owner === owner) {
      const prepared = retainNativeModelSource(preparedOwner);
      if (!prepared) {
        throw new Error("Codex native input lost its prepared model source");
      }
      call.modelInput.source.release();
      call.modelInput.source = prepared;
    }
  }

  function hasPendingModelInput(request: NativeModelSourceRequest): boolean {
    for (const entries of calls.values()) {
      for (const call of entries.values()) {
        if (
          !call.closed &&
          call.modelInput?.threadId === request.threadId &&
          (call.parentTurnId === request.parentTurnId || call.parentTurnId === request.rootTurnId)
        ) {
          const capture = call.modelInput.source.owner.modelSource?.capture();
          capture?.release();
          return Boolean(capture);
        }
      }
    }
    return false;
  }

  function retireReceiverModelInputs(threadId: string): void {
    for (const entries of calls.values()) {
      for (const call of entries.values()) {
        if (
          call.modelInput?.threadId === threadId ||
          (call.detached && call.targets.some((target) => target.childThreadId === threadId))
        ) {
          settleSubmissionModelInput(call, false);
          call.closed = true;
        }
      }
    }
  }

  function captureSubmissionPredecessor(
    state: ParentState,
    threadId: string,
  ): Predecessor | undefined {
    const known = dependencies.knownChildren.get(threadId);
    const child = dependencies.currentChild(threadId);
    if (known?.parent !== state) {
      return undefined;
    }
    if (!known.assignment.nativeTurnId) {
      if (!child && known.preInputTurnId === null && !known.assignment.terminal) {
        return { receiver: known };
      }
      if (!child && known.preInputTurnId && !known.assignment.terminal) {
        // Only the exact accepted submission can use this as a history boundary.
        return {
          runId: known.assignment.runId,
          nativeTurnId: known.preInputTurnId,
          terminal: true,
          observedOnly: true,
        };
      }
      // A fresh observed child can supply its own delayed anchor; a restored
      // anchorless row cannot select a predecessor from later history.
      return child && !child.terminal && !known.assignment.terminal && !known.assignment.unanchored
        ? { child, known }
        : undefined;
    }
    return {
      runId: known.assignment.runId,
      nativeTurnId: known.assignment.nativeTurnId,
      terminal: known.assignment.terminal || isTerminal(child?.nativeTurnState),
    };
  }

  function observeCall(state: ParentState, turnId: string | undefined, item: JsonObject): void {
    const callId = readString(item, "id");
    if (!turnId || !callId || !operations.isCurrent(state)) {
      return;
    }
    const owner = dependencies.parentOwner(state, turnId);
    if (!owner && ![...state.owners.values()].some((candidate) => !candidate.turnId)) {
      return;
    }
    const entries = calls.get(state) ?? new Map<string, NativeSubagentSubmissionCall>();
    const key = `${turnId}\0${callId}`;
    const existing = entries.get(key);
    const toolCompleted = item.type === "collabAgentToolCall" && item.status === "completed";
    if (existing && toolCompleted) {
      existing.toolCompleted = true;
    }
    if (existing || (!owner && entries.size >= 32)) {
      return;
    }
    const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [];
    const targets = receivers.flatMap((id) => {
      if (typeof id !== "string") {
        return [];
      }
      dependencies.prepareReceiver(state, id);
      const predecessor = captureSubmissionPredecessor(state, id);
      return predecessor ? [{ childThreadId: id, predecessor }] : [];
    });
    const receiver = receivers.length === 1 ? receivers[0] : undefined;
    const source = typeof receiver === "string" ? retainNativeModelSource(owner) : undefined;
    if (!targets.length && !source) {
      return;
    }
    entries.set(key, {
      parentTurnId: turnId,
      callId,
      toolCompleted: toolCompleted || undefined,
      targets,
      owner,
      completionCustody: targets.some(
        ({ predecessor }) =>
          "receiver" in predecessor || ("observedOnly" in predecessor && predecessor.observedOnly),
      )
        ? owner?.completionCustody?.retain()
        : undefined,
      ...(source && typeof receiver === "string"
        ? { modelInput: { threadId: receiver, source } }
        : {}),
    });
    calls.set(state, entries);
  }

  function observeHookAcknowledgement(
    state: ParentState,
    receipt: CodexNativeSubagentSubmissionAcknowledgement,
    owner: ParentOwner,
  ): void {
    observeCall(state, receipt.parentTurnId, {
      id: receipt.callId,
      receiverThreadIds: [receipt.childThreadId],
    });
    const call = calls.get(state)?.get(`${receipt.parentTurnId}\0${receipt.callId}`);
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
    // Before turn binding, only this registration may later accept the receipt.
    call.owner ??= owner;
    call.submissionId = receipt.submissionId;
    acceptNativeSubmission(state, call);
  }

  function observeOutput(state: ParentState, turnId: string | undefined, item: JsonObject): void {
    if (item.type !== "function_call_output" || !turnId) {
      return;
    }
    const callId = readString(item, "call_id");
    const key = `${turnId}\0${callId ?? ""}`;
    const call = calls.get(state)?.get(key);
    if (!call || call.closed) {
      return;
    }
    let output: unknown;
    try {
      output = JSON.parse(readString(item, "output") ?? "");
    } catch {
      /* Failed native calls have no submission receipt. */
    }
    const submissionId = isJsonObject(output)
      ? readString(output, "submission_id")?.trim()
      : undefined;
    if (!submissionId) {
      call.closed = true;
      settleSubmissionModelInput(call, false);
      call.completionCustody?.release();
      call.completionCustody = undefined;
      dependencies.onSettled(state);
      return;
    }
    call.submissionId = submissionId;
    acceptNativeSubmission(state, call);
  }

  function bind(state: ParentState, turnId: string): void {
    for (const call of calls.get(state)?.values() ?? []) {
      if (call.parentTurnId === turnId && call.submissionId) {
        acceptNativeSubmission(state, call);
      }
    }
  }

  function assertModelInputCurrent(threadId: string, owner: ParentOwner): void {
    for (const pending of calls.values()) {
      for (const call of pending.values()) {
        if (call.modelInput?.threadId === threadId) {
          try {
            assertNativeModelInputCompatible(call.modelInput.source.owner, owner);
          } catch (error) {
            if (call.accepted) {
              owner.modelExecutionCancelled = true;
            }
            throw error;
          }
        }
      }
    }
  }

  function acceptInteraction(
    state: ParentState,
    turnId: string | undefined,
    itemId: string | undefined,
    threadId: string,
    accept: (owner: ParentOwner) => void,
  ): boolean {
    const call = calls.get(state)?.get(`${turnId ?? ""}\0${itemId ?? ""}`);
    if (!call) {
      return false;
    }
    if (call.closed || !call.modelInput) {
      return true;
    }
    if (call.modelInput.threadId !== threadId) {
      throw new Error("Codex native interaction changed its admitted target");
    }
    call.accepted = true;
    accept(call.modelInput.source.owner);
    call.closed = true;
    settleSubmissionModelInput(call, true);
    return true;
  }

  function readObservedSubmissionTurn(
    state: ParentState,
    threadId: string,
    turnId: string,
  ): JsonObject | undefined {
    const known = dependencies.knownChildren.get(threadId);
    if (known?.parent !== state) {
      return undefined;
    }
    const pending = known.pendingTurns.find((turn) => turn.turnId === turnId);
    const child = dependencies.currentChild(threadId);
    const status =
      pending?.state ?? (child?.nativeTurnId === turnId ? child.nativeTurnState : undefined);
    return status ? { id: turnId, status: status === "active" ? "inProgress" : status } : undefined;
  }

  function settleSubmissionModelInput(call: NativeSubagentSubmissionCall, accepted: boolean): void {
    const input = call.modelInput;
    if (!input) {
      return;
    }
    // An ambiguous accepted receiver keeps the pending dispatch fence until its
    // exact execution is known; cleanup itself never needs to select a receiver.
    const receiver = accepted ? dependencies.currentModelExecution(input.threadId) : undefined;
    call.modelInput = undefined;
    try {
      const known = dependencies.knownChildren.get(input.threadId);
      const isOtherTurn =
        call.submissionId &&
        known?.observedTurns.has(call.submissionId) &&
        receiver?.turnId !== call.submissionId;
      if (accepted && receiver && !isOtherTurn) {
        try {
          assertNativeModelInputCompatible(input.source.owner, receiver);
        } catch {
          // V1's opaque receipt is not a new turn ID when it steers. Do not
          // reassign that execution; its mixed input cannot dispatch again.
          receiver.modelExecutionCancelled = true;
        }
      }
    } finally {
      input.source.release();
    }
  }

  function hasSubmissionCallCustody(
    state: ParentState,
    call: NativeSubagentSubmissionCall,
  ): boolean {
    return Boolean(
      (call.accepted || (!call.closed && call.completionCustody?.isCurrent())) &&
      call.targets.some(
        ({ childThreadId }) =>
          (!call.detached && state.owners.size > 0) ||
          dependencies.hasObservationBacking?.(state.parentThreadId, childThreadId),
      ),
    );
  }

  function awaitingCallCustody(state: ParentState, child: ChildState): boolean {
    return [...(calls.get(state)?.values() ?? [])].some(
      (call) =>
        !call.closed &&
        call.completionCustody?.isCurrent() &&
        hasSubmissionCallCustody(state, call) &&
        call.targets.some(
          ({ childThreadId, predecessor }) =>
            childThreadId === child.childThreadId &&
            ("receiver" in predecessor
              ? dependencies.registeredChild(predecessor.receiver.assignment.runId) === child
              : "observedOnly" in predecessor &&
                predecessor.observedOnly &&
                dependencies.registeredChild(predecessor.runId) === child),
        ),
    );
  }

  function observeSubmissionPredecessor(
    state: ParentState,
    call: NativeSubagentSubmissionCall,
    threadId: string,
    turn?: JsonObject,
  ): void {
    const known = dependencies.knownChildren.get(threadId);
    const submissionId = call.submissionId;
    if (!call.accepted || !submissionId) {
      if (
        !call.closed &&
        known?.parent === state &&
        known.preInputTurnId !== undefined &&
        !known.assignment.nativeTurnId
      ) {
        const turnId = readString(turn, "id");
        const end = readNativeTurnEnd(turn);
        const target = call.targets.find((candidate) => candidate.childThreadId === threadId);
        if (
          target &&
          turnId &&
          turnId !== known.preInputTurnId &&
          !known.observedTurns.has(turnId) &&
          isTerminal(end)
        ) {
          // Completion can precede the exact send receipt even when the start was missed.
          // Retain only the terminal identity until this admitted call is acknowledged.
          target.completion = { turnId, state: end };
        }
      }
      return;
    }
    call.targets = call.targets.filter(({ childThreadId, predecessor }) => {
      if (childThreadId !== threadId || !("child" in predecessor)) {
        return true;
      }
      const child = predecessor.child;
      // An exact terminal predecessor stays the same even when a sibling receipt
      // has already advanced the receiver to the next assignment.
      const anchored =
        child.expectedSubmissionId &&
        child.nativeTurnId === child.expectedSubmissionId &&
        isTerminal(child.nativeTurnState) &&
        known?.observedTurns.get(child.nativeTurnId)?.state === child.nativeTurnState;
      if (
        known !== predecessor.known ||
        known.parent !== state ||
        (!anchored && dependencies.currentChild(threadId) !== child) ||
        (state.owners.size === 0 &&
          !dependencies.hasObservationBacking?.(state.parentThreadId, threadId))
      ) {
        return false;
      }
      const nativeTurnId = child.nativeTurnId;
      if (!nativeTurnId || (!anchored && known.assignment.nativeTurnId !== nativeTurnId)) {
        return true;
      }
      const ended = readString(turn, "id") === nativeTurnId ? readNativeTurnEnd(turn) : undefined;
      const nativeState = ended ?? child.nativeTurnState;
      if (nativeTurnId === submissionId) {
        // After resume, the first observed turn can be the submission itself.
        // Once it ends, there is no predecessor left to wait for.
        return !isTerminal(nativeState) && nativeState !== "interrupted";
      }
      const owner =
        call.owner && [...state.owners.values()].includes(call.owner) ? call.owner : undefined;
      if (nativeState === "interrupted") {
        if (owner) {
          dependencies.acceptContinuation(state, owner, threadId, call);
        }
        return false;
      }
      if (!known.assignment.terminal && !isTerminal(nativeState)) {
        return true;
      }
      operations.capture(
        state,
        {
          parentTurnId: call.parentTurnId,
          callId: call.callId,
          childThreadId,
          submissionId,
          predecessorRunId: child.runId,
          predecessorNativeTurnId: nativeTurnId,
        },
        owner,
        true,
        call.completionCustody,
      );
      return false;
    });
    if (call.targets.length === 0) {
      call.owner = undefined;
      call.completionCustody?.release();
      call.completionCustody = undefined;
    }
  }

  function pruneSubmissionCalls(
    state: ParentState,
    parentCalls: Map<string, NativeSubagentSubmissionCall> | undefined,
  ): void {
    const hasUnboundOwner = [...state.owners.values()].some((owner) => !owner.turnId);
    for (const [key, call] of parentCalls ?? []) {
      if (hasSubmissionCallCustody(state, call)) {
        if (!call.owner || ![...state.owners.values()].includes(call.owner)) {
          call.owner = undefined;
          if (!call.accepted) {
            call.detached = true;
            settleSubmissionModelInput(call, false);
          }
        }
        continue;
      }
      if (
        (call.owner && ![...state.owners.values()].includes(call.owner)) ||
        (!dependencies.parentOwner(state, call.parentTurnId) && !hasUnboundOwner)
      ) {
        settleSubmissionModelInput(call, false);
        parentCalls!.delete(key);
        call.completionCustody?.release();
      }
    }
  }

  function acceptNativeSubmission(state: ParentState, call: NativeSubagentSubmissionCall): void {
    // A detached call can keep its exact receipt under warm observation. It no longer owns execution.
    const owner = call.detached ? undefined : dependencies.parentOwner(state, call.parentTurnId);
    if (
      call.closed ||
      (call.detached
        ? !call.completionCustody?.isCurrent() || !hasSubmissionCallCustody(state, call)
        : !owner || (call.owner && owner !== call.owner)) ||
      !call.submissionId ||
      !operations.isCurrent(state)
    ) {
      return;
    }
    call.closed = true;
    call.accepted = true;
    call.owner = owner;
    call.completionCustody ??= owner?.completionCustody?.retain();
    const modelSource = retainNativeModelSource(call.modelInput?.source.owner);
    try {
      settleSubmissionModelInput(call, true);
      const targets = call.targets;
      call.targets = [];
      for (const target of targets) {
        const { childThreadId, predecessor } = target;
        const known = dependencies.knownChildren.get(childThreadId);
        if (
          "observedOnly" in predecessor &&
          predecessor.observedOnly &&
          (known?.parent !== state ||
            known.preInputTurnId !== predecessor.nativeTurnId ||
            (known.assignment.terminal &&
              known.assignment.nativeTurnId === call.submissionId &&
              !dependencies.currentChild(childThreadId)))
        ) {
          continue;
        }
        const modelOwner = modelSource?.owner ?? owner;
        if ("receiver" in predecessor && known !== predecessor.receiver) {
          continue;
        }
        if (
          owner &&
          modelOwner?.modelSource &&
          ("child" in predecessor || "receiver" in predecessor || predecessor.terminal)
        ) {
          dependencies.acceptContinuation(
            state,
            {
              ...owner,
              claimDirectChild: undefined,
              rejectPendingDirectChild: undefined,
              onDirectChildAccepted: undefined,
            },
            childThreadId,
            call,
            modelOwner,
          );
        }
        const end =
          target.completion?.turnId === call.submissionId ? target.completion.state : undefined;
        if (
          end &&
          "child" in predecessor &&
          known === predecessor.known &&
          known.parent === state &&
          predecessor.child.expectedSubmissionId &&
          predecessor.child.expectedSubmissionId !== call.submissionId &&
          !known.observedTurns.has(call.submissionId)
        ) {
          queueSubmissionTurn(known, call.submissionId, end);
        }
        if ("receiver" in predecessor) {
          dependencies.acceptColdInput(
            predecessor.receiver,
            call.submissionId,
            call.completionCustody,
            end,
          );
          continue;
        }
        if ("child" in predecessor) {
          call.targets.push(target);
          continue;
        }
        if (!predecessor.terminal) {
          if (owner) {
            dependencies.acceptContinuation(state, owner, childThreadId, call, modelOwner);
          }
          continue;
        }
        operations.capture(
          state,
          {
            parentTurnId: call.parentTurnId,
            callId: call.callId,
            childThreadId,
            submissionId: call.submissionId,
            predecessorRunId: predecessor.runId,
            predecessorNativeTurnId: predecessor.nativeTurnId,
          },
          owner,
          true,
          call.completionCustody,
          end,
        );
      }
      for (const { childThreadId } of call.targets) {
        operations.observeKnownChild(childThreadId);
      }
      if (!call.targets.length) {
        call.completionCustody?.release();
        call.completionCustody = undefined;
      }
    } finally {
      modelSource?.release();
    }
  }

  return {
    admitModelInput,
    hasPendingModelInput,
    retireReceiverModelInputs,
    observeCall,
    assertModelInputCurrent,
    acceptInteraction,
    readObservedSubmissionTurn,
    settleSubmissionModelInput,
    hasSubmissionCallCustody,
    awaitingCallCustody,
    observeSubmissionPredecessor,
    pruneSubmissionCalls,
    bind,
    observeHookAcknowledgement,
    observeOutput,
  };
}

function isTerminal(state?: NativeTurnState): state is "completed" | "failed" {
  return state === "completed" || state === "failed";
}

export function queueSubmissionTurn(
  known: KnownChild,
  turnId: string,
  state: NativeTurnState,
  history?: readonly JsonObject[],
): KnownChild["pendingTurns"][number] {
  const existing = known.pendingTurns.find((entry) => entry.turnId === turnId);
  if (existing) {
    existing.state = state;
    return existing;
  }
  // A missed start may only become visible after its successor was queued.
  // Insert before the first later turn established by this exact history.
  const pending = { turnId, state };
  const index = known.pendingTurns.findIndex(
    (entry) => history && findCodexNativeSuccessorTurn(history, turnId, entry.turnId),
  );
  known.pendingTurns.splice(index < 0 ? known.pendingTurns.length : index, 0, pending);
  known.observedTurns.set(turnId, { state });
  return pending;
}
