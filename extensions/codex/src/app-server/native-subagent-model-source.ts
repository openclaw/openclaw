import {
  matchingNativeModelAdmissions,
  matchingNativeModelCause as matchingCause,
  findUnqualifiedNativeModelParent,
  waitForNativeModelSourceChange as waitForModelSourceChange,
} from "./native-subagent-model-lookup.js";
import type {
  ChildState,
  KnownChild,
  NativeChildAdmissionEvidence,
  NativeModelExecution,
  NativeModelBinding,
  NativeModelSource,
  NativeModelSourceCapture,
  NativeModelSourceCustody,
  NativeModelSourceOwner,
  NativeModelSourceRequest,
  ParentOwner,
  ParentState,
} from "./native-subagent-monitor-types.js";
import type { CodexNativeSubagentCompletion } from "./native-subagent-notification.js";

export const MAX_PENDING_CHILD_ADMISSION_EVIDENCE = 32;

export function notifyNativeModelSourceWaiters(state: ParentState): void {
  const waiters = state.modelSourceWaiters;
  state.modelSourceWaiters = undefined;
  for (const resolve of waiters ?? []) {
    resolve();
  }
}

export function notifyNativeModelSourceChange(method: string, states: Iterable<ParentState>): void {
  if (method === "item/agentMessage/delta" || method === "item/reasoning/summaryTextDelta") {
    return;
  }
  for (const state of states) {
    notifyNativeModelSourceWaiters(state);
  }
}

export function createNativeModelSourceOwner(
  source: NativeModelSource | undefined,
  state: ParentState,
  assertCurrent: () => void,
  onReleased: () => void,
): NativeModelSourceOwner {
  let references = 1;
  let foregroundReleased = false;
  state.modelSourceReferences = (state.modelSourceReferences ?? 0) + 1;
  const assertSource = () => {
    if (references === 0) {
      throw new Error("Codex native model source is released");
    }
    assertCurrent();
    source?.assertCurrent();
  };
  const release = () => {
    references -= 1;
    state.modelSourceReferences = (state.modelSourceReferences ?? 1) - 1;
    try {
      if (references === 0) {
        source?.release();
      }
    } finally {
      onReleased();
    }
  };
  return {
    hasOperatorSource: source !== undefined,
    capture: () => {
      assertSource();
      references += 1;
      state.modelSourceReferences = (state.modelSourceReferences ?? 0) + 1;
      let released = false;
      return {
        source,
        assertCurrent: () => {
          if (released) {
            throw new Error("Codex native model source capture is released");
          }
          assertSource();
        },
        release: () => {
          if (!released) {
            released = true;
            release();
          }
        },
      };
    },
    release: () => {
      if (!foregroundReleased) {
        foregroundReleased = true;
        release();
      }
    },
  };
}

export function retainNativeModelSource(
  owner: ParentOwner | undefined,
): NativeModelSourceCustody | undefined {
  const capture = owner?.modelSource?.capture();
  return capture && owner
    ? { owner, assertCurrent: capture.assertCurrent, release: capture.release }
    : undefined;
}

export function retainNativeModelExecution(
  owner: ParentOwner | undefined,
  turnId: string | undefined,
  threadId: string,
  completionCustody = owner?.completionCustody,
): NativeModelExecution | undefined {
  const capture = owner?.modelSource?.capture();
  if (!owner || !capture) {
    return undefined;
  }
  const nativeOwner: ParentOwner = {
    requestCustody: owner.requestCustody,
    cancelChildProcesses: owner.cancelChildProcesses,
    requesterTurnRunId: owner.requesterTurnRunId,
    requesterAgentId: owner.requesterAgentId,
    requesterSessionKey: owner.requesterSessionKey,
    requesterSessionId: owner.requesterSessionId,
    requesterLifecycleRevision: owner.requesterLifecycleRevision,
    modelSource: owner.modelSource,
    modelMapping: owner.modelMapping,
    configurationQualification: owner.configurationQualification,
    unqualifiedModelExecution: owner.unqualifiedModelExecution,
    interruptModelExecution: owner.interruptModelExecution,
  };
  try {
    nativeOwner.completionCustody = completionCustody?.retain();
  } catch (error) {
    capture.release();
    throw error;
  }
  if (owner.unqualifiedModelExecution && owner.modelExecutionCancelled) {
    nativeOwner.modelExecutionCancelled = true;
  }
  let binding: NativeModelBinding | undefined;
  try {
    binding =
      owner.claimUnqualifiedModelBinding?.() ??
      (owner.unqualifiedModelExecution
        ? capture.source?.bindModelExecution?.(undefined)
        : undefined);
  } catch {
    nativeOwner.modelExecutionCancelled = true;
  }
  if (owner.unqualifiedModelExecution && !binding) {
    nativeOwner.modelExecutionCancelled = true;
  }
  const signal = binding?.signal;
  let interrupted = false;
  let released = false;
  const cancel = () => {
    nativeOwner.modelExecutionCancelled = true;
    if (!released && !interrupted && nativeOwner.turnId) {
      interrupted = true;
      owner.interruptModelExecution?.(threadId, nativeOwner.turnId);
    }
  };
  const bindTurn = (id: string) => {
    nativeOwner.turnId = id;
    if (signal?.aborted || nativeOwner.modelExecutionCancelled) {
      cancel();
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted || nativeOwner.modelExecutionCancelled) {
    cancel();
  }
  if (turnId) {
    bindTurn(turnId);
  }
  return {
    owner,
    executionOwner: nativeOwner,
    bindTurn,
    assertCurrent: () => {
      capture.assertCurrent();
      if (nativeOwner.modelExecutionCancelled) {
        throw new Error("Codex native model execution was cancelled");
      }
      binding?.assertCurrent();
    },
    release: () => {
      if (!released) {
        released = true;
        signal?.removeEventListener("abort", cancel);
        try {
          binding?.release();
        } finally {
          try {
            nativeOwner.completionCustody?.release();
          } finally {
            nativeOwner.completionCustody = undefined;
            capture.release();
          }
        }
      }
    },
  };
}

// An answer can arrive before its turn becomes current. Record the same
// outcome before releasing model ownership as we would for a live turn.
export function resolveNativeModelCompletion(
  target: ChildState | KnownChild["pendingTurns"][number],
  observed: CodexNativeSubagentCompletion,
): CodexNativeSubagentCompletion {
  const execution = "turnId" in target ? target.modelSource : target.modelExecution;
  const turnId = "turnId" in target ? target.turnId : target.nativeTurnId;
  if (
    execution?.executionOwner.modelExecutionCancelled ||
    (turnId && target.cancelledModelTurnId === turnId)
  ) {
    return {
      childThreadId: observed.childThreadId,
      status: "cancelled",
      statusLabel: "model_authority_revoked",
      result: "Native model execution authority was revoked.",
    };
  }
  return observed;
}

export function releaseNativeModelExecution(
  child: ChildState | KnownChild["pendingTurns"][number],
): void {
  let execution: NativeModelExecution | undefined;
  if ("turnId" in child) {
    execution = child.modelSource;
    child.modelSource = undefined;
  } else {
    execution = child.modelExecution;
    child.modelExecution = undefined;
  }
  if (execution) {
    if (execution.executionOwner.modelExecutionCancelled) {
      child.cancelledModelTurnId = execution.executionOwner.turnId;
    }
    execution.executionOwner.modelExecutionSettled = true;
    execution.executionOwner.nativeReviewRequirement = undefined;
  }
  execution?.release();
}

export function releaseNativeDirectChild(child: ChildState): void {
  const release = child.releaseDirectChild;
  child.releaseDirectChild = undefined;
  child.directOwner = undefined;
  release?.();
}

export function admitNativeChildModelExecution(
  child: ChildState,
  owner: ParentOwner,
  known: KnownChild | undefined,
): void {
  if (known) {
    known.configurationQualification = owner.configurationQualification;
  }
  if (!child.modelExecution) {
    child.requesterTurnRunId = owner.requesterTurnRunId;
    child.requestCustody = owner.requestCustody;
    child.cancelProcesses = owner.cancelChildProcesses;
  }
  child.modelExecution ??= retainNativeModelExecution(
    owner,
    child.nativeTurnId,
    child.childThreadId,
    child.completionCustody,
  );
  owner.onDirectChildAccepted?.();
}

export function consumeNativeChildModelAdmission(
  evidence: Extract<NativeChildAdmissionEvidence, { kind: "interaction" }>,
): void {
  const source = evidence.modelSource;
  evidence.modelSource = undefined;
  evidence.modelSourceConsumed = true;
  source?.release();
}

export function releasePendingNativeModelInputs(
  threadId: string,
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>,
): void {
  for (const entries of admissions.values()) {
    for (const evidence of entries) {
      if (evidence.kind === "interaction" && evidence.childThreadId === threadId) {
        consumeNativeChildModelAdmission(evidence);
      }
    }
  }
}

export function bindNativeChildModelAdmission(
  evidence: Extract<NativeChildAdmissionEvidence, { kind: "interaction" }>,
  known: KnownChild,
  child: ChildState | undefined,
): boolean {
  const source = evidence.modelSource;
  if (!source) {
    return false;
  }
  if (evidence.modelSourceRequiresInference) {
    return true;
  }
  source.assertCurrent();
  const turnId = evidence.modelSourceTurnId ?? evidence.nativeTurnId;
  if (!turnId) {
    return true;
  }
  const retainExecution = () =>
    retainNativeModelExecution(
      source.owner,
      turnId,
      evidence.childThreadId,
      evidence.completionCustody,
    );
  const pending = known.pendingTurns.find((entry) => entry.turnId === turnId);
  if (pending) {
    if (!pending.state || pending.state === "active") {
      pending.completionCustody ??= evidence.completionCustody?.retain();
      pending.modelSource ??= retainExecution();
    }
  } else if (child?.nativeTurnId === turnId) {
    if (!child.terminal && !child.settledWithoutCompletion) {
      child.completionCustody ??= evidence.completionCustody?.retain();
      child.modelExecution ??= retainExecution();
      child.cancelProcesses = child.modelExecution?.owner.cancelChildProcesses;
    }
  } else {
    return true;
  }
  consumeNativeChildModelAdmission(evidence);
  return false;
}

export function closeNativeModelChild(
  threadId: string | undefined,
  knownChildren: ReadonlyMap<string, KnownChild>,
  children: ReadonlyMap<string, ChildState>,
  prune: (state: ParentState) => void,
): void {
  const known = threadId ? knownChildren.get(threadId) : undefined;
  if (!known) {
    return;
  }
  const child = children.get(known.assignment.runId);
  if (child) {
    releaseNativeModelExecution(child);
  }
  for (const pending of known.pendingTurns) {
    pending.modelSource?.release();
    pending.modelSource = undefined;
  }
  prune(known.parent);
}

export function releaseNativeParentModelSources(
  state: ParentState,
  children: Iterable<KnownChild>,
): void {
  for (const owner of state.owners.values()) {
    owner.modelSource?.release();
  }
  for (const known of children) {
    if (known.parent === state) {
      for (const pending of known.pendingTurns) {
        pending.modelSource?.release();
        pending.modelSource = undefined;
      }
    }
  }
}

export function findNativeChildInteraction(
  known: KnownChild,
  nativeTurnId: string,
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>,
) {
  const threadId = known.assignment.childThreadId;
  for (const [parentTurnId, pending] of admissions) {
    const interaction = pending.find(
      (evidence) =>
        evidence.kind === "interaction" &&
        evidence.parentThreadId === known.parent.parentThreadId &&
        evidence.childThreadId === threadId &&
        (!evidence.modelSourceTurnId || evidence.modelSourceTurnId === nativeTurnId) &&
        !evidence.nativeTurnId,
    );
    if (interaction?.kind === "interaction") {
      return { parentTurnId, interaction };
    }
  }
  return undefined;
}

export function associateNativeChildInteraction(
  known: KnownChild,
  nativeTurnId: string,
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>,
  drain: (owner: ParentOwner, turnId: string) => void,
): void {
  const match = findNativeChildInteraction(known, nativeTurnId, admissions);
  if (!match) {
    return;
  }
  const { interaction, parentTurnId } = match;
  interaction.nativeTurnId = nativeTurnId;
  const observed = known.observedTurns.get(nativeTurnId);
  if (observed) {
    observed.awaitingInteraction = undefined;
  }
  const owner = interaction.owner ?? interaction.modelSource?.owner;
  if (owner) {
    drain(owner, parentTurnId);
  }
}

type ModelSourceDependencies = {
  parents: ReadonlyMap<string, ParentState>;
  children: ReadonlyMap<string, ChildState>;
  knownChildren: ReadonlyMap<string, KnownChild>;
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>;
  isCurrent: (state: ParentState) => boolean;
  assertInputCurrent: (threadId: string, owner: ParentOwner) => void;
  hasPendingInput: (request: NativeModelSourceRequest) => boolean;
  onExecutionAdmitted: (known: KnownChild) => void;
  registerChildExecution: (
    state: ParentState,
    request: NativeModelSourceRequest,
    agentPath?: string,
    completionCustody?: ParentOwner["completionCustody"],
  ) => void;
};

function captureExecutionOwner(
  owner: ParentOwner,
  assertInputCurrent: () => void,
): NativeModelSourceCapture | undefined {
  if (owner.modelExecutionCancelled) {
    throw new Error("Codex native model execution was cancelled");
  }
  const capture = owner.modelSource?.capture();
  if (!capture) {
    return undefined;
  }
  let released = false;
  const reviewRequirement = (owner.nativeReviewRequirement ??= { required: false });
  const assertCurrent = () => {
    capture.assertCurrent();
    if (owner.modelExecutionCancelled) {
      throw new Error("Codex native model execution was cancelled");
    }
    assertInputCurrent();
  };
  return {
    ...capture,
    modelMapping: owner.modelMapping,
    get nativeReviewRequired() {
      return reviewRequirement.required;
    },
    recordNativeReviewRequirement: (required) => {
      assertCurrent();
      if (required) {
        reviewRequirement.required = true;
      }
    },
    assertCurrent,
    cancel: () => {
      if (!released) {
        owner.modelExecutionCancelled = true;
      }
    },
    release: () => {
      released = true;
      capture.release();
    },
  };
}

function executionOwner(
  request: NativeModelSourceRequest,
  state: ParentState,
  dependencies: ModelSourceDependencies,
): ParentOwner | undefined {
  if (state.parentThreadId === request.threadId) {
    return [...state.owners.values()].find(
      (owner) => owner.turnId === request.turnId && !owner.modelExecutionSettled,
    );
  }
  const admitted = matchingNativeModelAdmissions(
    request,
    dependencies.admissions,
    state.parentThreadId,
  );
  const owners = new Set(
    admitted.flatMap((entry) => (entry.modelSource ? [entry.modelSource.owner] : [])),
  );
  const admittedOwner = owners.size === 1 ? owners.values().next().value : undefined;
  if (
    !dependencies.knownChildren.has(request.threadId) &&
    admittedOwner?.unqualifiedModelExecution &&
    request.parentThreadId
  ) {
    for (const entry of admitted) {
      entry.modelSource?.assertCurrent();
    }
    dependencies.registerChildExecution(
      state,
      request,
      admitted[0]?.agentPath,
      admitted[0]?.completionCustody,
    );
  }
  const known = dependencies.knownChildren.get(request.threadId);
  if (
    known?.parent !== state ||
    (request.parentThreadId && request.parentThreadId !== known.nativeParentThreadId)
  ) {
    return undefined;
  }
  const child = dependencies.children.get(known.assignment.runId);
  const execution = child?.modelExecution;
  if (
    child &&
    !child.terminal &&
    !child.settledWithoutCompletion &&
    execution &&
    (!child.nativeTurnId || child.nativeTurnId === request.turnId)
  ) {
    if (!execution.executionOwner.turnId && matchingCause(execution.owner, request)) {
      execution.bindTurn(request.turnId);
    }
    if (execution.executionOwner.turnId === request.turnId) {
      if (!child.nativeTurnId && !known.assignment.unanchored) {
        child.nativeTurnId = request.turnId;
        known.assignment.nativeTurnId = request.turnId;
      }
      return execution.executionOwner;
    }
  }
  const pending = known.pendingTurns.find((turn) => turn.turnId === request.turnId);
  if (pending?.state && pending.state !== "active") {
    return undefined;
  }
  if (
    pending?.modelSource &&
    ((!request.parentTurnId && !request.rootTurnId) ||
      matchingCause(pending.modelSource.owner, request))
  ) {
    return pending.modelSource.executionOwner;
  }
  const owner = admittedOwner;
  if (!owner || (child?.nativeTurnId === request.turnId && child.modelExecution)) {
    return undefined;
  }
  for (const entry of admitted) {
    entry.modelSource?.assertCurrent();
  }
  const completionCustody = admitted[0]?.completionCustody;
  const modelSource = retainNativeModelExecution(
    owner,
    request.turnId,
    request.threadId,
    completionCustody,
  );
  if (!modelSource) {
    return undefined;
  }
  if (
    child &&
    (!child.nativeTurnId || child.nativeTurnId === request.turnId) &&
    !child.terminal &&
    !child.settledWithoutCompletion &&
    !known.assignment.unanchored
  ) {
    child.nativeTurnId = request.turnId;
    known.assignment.nativeTurnId = request.turnId;
    child.modelExecution = modelSource;
    child.cancelProcesses = modelSource.owner.cancelChildProcesses;
    child.completionCustody ??= completionCustody?.retain();
  } else if (pending) {
    pending.modelSource = modelSource;
    pending.completionCustody ??= completionCustody?.retain();
  } else {
    known.pendingTurns.push({
      turnId: request.turnId,
      state: undefined,
      modelSource,
      completionCustody: completionCustody?.retain(),
    });
  }
  for (const entry of admitted) {
    if (entry.modelSource?.owner === owner) {
      consumeNativeChildModelAdmission(entry);
    }
  }
  if (pending?.state === "active" || child?.nativeTurnId === request.turnId) {
    dependencies.onExecutionAdmitted(known);
  }
  return modelSource.executionOwner;
}

export async function captureNativeModelSource(
  request: NativeModelSourceRequest,
  dependencies: ModelSourceDependencies,
): Promise<NativeModelSourceCapture | undefined> {
  for (;;) {
    request.signal?.throwIfAborted();
    const parent = request.parentThreadId
      ? dependencies.knownChildren.get(request.parentThreadId)
      : undefined;
    const state =
      dependencies.parents.get(request.threadId) ??
      dependencies.knownChildren.get(request.threadId)?.parent ??
      (request.parentThreadId ? dependencies.parents.get(request.parentThreadId) : undefined) ??
      parent?.parent ??
      findUnqualifiedNativeModelParent(request, dependencies.parents, dependencies.admissions);
    if (!state || !dependencies.isCurrent(state)) {
      return undefined;
    }
    if (
      state.parentThreadId === request.threadId &&
      [...state.owners.values()].some(
        (owner) => owner.turnId === request.turnId && owner.modelExecutionSettled,
      )
    ) {
      return undefined;
    }
    const owner = executionOwner(request, state, dependencies);
    if (owner) {
      dependencies.assertInputCurrent(request.threadId, owner);
      return captureExecutionOwner(owner, () =>
        dependencies.assertInputCurrent(request.threadId, owner),
      );
    }
    const parentExecution = parent
      ? dependencies.children.get(parent.assignment.runId)?.modelExecution?.executionOwner
      : undefined;
    const known = dependencies.knownChildren.get(request.threadId);
    const child = known ? dependencies.children.get(known.assignment.runId) : undefined;
    const observedChildTurn =
      known?.observedTurns.has(request.turnId) || child?.nativeTurnId === request.turnId;
    const pending = [...state.owners.values()].some(
      (candidate) =>
        candidate.modelSource &&
        (state.parentThreadId === request.threadId
          ? !candidate.turnId
          : observedChildTurn && (!candidate.turnId || matchingCause(candidate, request))),
    );
    const unqualified = [
      ...state.owners.values(),
      ...(parentExecution ? [parentExecution] : []),
    ].filter(
      (candidate) =>
        candidate.unqualifiedModelExecution &&
        !candidate.modelExecutionCancelled &&
        !candidate.modelExecutionSettled &&
        matchingCause(candidate, request),
    );
    const immediate = unqualified.filter((candidate) => candidate.turnId === request.parentTurnId);
    const waitingOwners = immediate.length > 0 ? immediate : unqualified;
    const waitingOwner = waitingOwners.length === 1 ? waitingOwners[0] : undefined;
    const capture = waitingOwner?.modelSource?.capture();
    let binding: NativeModelBinding | undefined;
    try {
      if (waitingOwner) {
        binding = capture?.source?.bindModelExecution?.(undefined);
        if (!binding) {
          return undefined;
        }
        binding.assertCurrent();
      } else if (
        !pending &&
        !dependencies.hasPendingInput(request) &&
        !(observedChildTurn && parentExecution && matchingCause(parentExecution, request))
      ) {
        return undefined;
      }
      await waitForModelSourceChange(
        state,
        binding && request.signal
          ? AbortSignal.any([request.signal, binding.signal])
          : (binding?.signal ?? request.signal),
      );
    } finally {
      binding?.release();
      capture?.release();
    }
  }
}
