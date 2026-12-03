import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { defineCodexBuildState } from "../build-state.js";
import { readThreadParentThreadId, readThreadSpawnSource } from "./native-subagent-assignment.js";
import { buildCodexNativeSubagentAgentPathKey } from "./native-subagent-delivery-receipts.js";
import { readLastAgentMessage } from "./native-subagent-history-recovery.js";
import { resolveNativeModelParentOwner } from "./native-subagent-model-lookup.js";
import {
  createNativeModelSourceOwner,
  bindNativeChildModelAdmission,
  admitNativeChildModelExecution,
  retainNativeModelSource,
} from "./native-subagent-model-source.js";
import type {
  ChildState,
  KnownChild,
  NativeChildAdmissionEvidence,
  NativeModelInputRequest,
  NativeModelToolInputRequest,
  NativeModelSourceOwner,
  NativeModelBinding,
  NativeSubagentMonitorClient,
  ParentOwner,
  ParentState,
} from "./native-subagent-monitor-types.js";
import type { ObservedReceiver } from "./native-subagent-receiver.js";
import type { CodexThreadTurnsListResponse } from "./protocol.js";
import { isCodexAppServerRequestTimeoutError, isCodexAppServerRpcError } from "./rpc-error.js";

/** Equality joins input to one live source; it never grants another source's models. */
export function assertNativeModelInputCompatible(sender: ParentOwner, receiver: ParentOwner): void {
  const input = sender.modelSource?.capture();
  let target: typeof input;
  try {
    target = receiver.modelSource?.capture();
    if (!input || !target || sender.modelExecutionCancelled || receiver.modelExecutionCancelled) {
      throw new Error("Codex active input requires an admitted model source");
    }
    input.assertCurrent();
    target.assertCurrent();
    if (!input.source && !target.source) {
      return;
    }
    const identity = input.source?.sourceIdentity;
    if (!identity || identity !== target.source?.sourceIdentity) {
      throw new Error("Codex active input requires the same admitted model source");
    }
  } finally {
    target?.release();
    input?.release();
  }
}

type InputDependencies = {
  client: NativeSubagentMonitorClient;
  parents: ReadonlyMap<string, ParentState>;
  knownChildren: ReadonlyMap<string, KnownChild>;
  children: ReadonlyMap<string, ChildState>;
  isCurrent: (state: ParentState) => boolean;
  currentModelExecution: (threadId: string) => ParentOwner | undefined;
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>;
  canPrepareReceiver: (state: ParentState, threadId: string) => boolean;
  retiredChildren: RetiredNativeChildPaths;
  prepareReceiver: (state: ParentState, threadId: string, nativeParentThreadId?: string) => boolean;
  registerChildThread: AdmissionDrainDependencies["registerChildThread"];
  restoreObservedReceiver: (
    state: ParentState,
    childThreadId: string,
    predecessor: ObservedReceiver | null,
    agentPath?: string,
  ) => void;
  admit: (
    state: ParentState,
    owner: ParentOwner,
    request: NativeModelInputRequest,
    count: number,
    preparedOwner: ParentOwner,
  ) => void;
  interruptModelExecution?: (threadId: string, turnId: string) => void;
};

/** Codex agent paths: `/root` plus lowercase task-name segments (codex-protocol agent_path.rs). */
function isCodexCanonicalAgentPath(path: string): boolean {
  return /^\/root(?:\/[a-z0-9_]+)*$/.test(path);
}

const MAX_RETIRED_SETTLED_TURNS = 256;

/**
 * Task names outlive a parent registration: a later turn may address the same native child
 * by its path, or need its ID named back. Keep a bounded set of settled turn IDs
 * for reusing those children after the parent registration is pruned.
 */
export class RetiredNativeChildPaths {
  private readonly byParent = new Map<string, Map<string, string>>();
  private readonly settledTurns = new Map<
    string,
    { nativeParentThreadId: string; nativeTurnId: string }
  >();

  /** `liveAliases` is the monitor's registration-scoped agent-path index. */
  constructor(private readonly liveAliases: Map<string, string>) {}

  /** Drops a pruned registration's aliases while keeping the child's canonical task paths. */
  retire(registrationThreadId: string, known: KnownChild, threadId: string): void {
    for (const path of known.agentPaths) {
      this.liveAliases.delete(buildCodexNativeSubagentAgentPathKey(registrationThreadId, path));
      // Every alias names its child; only canonical paths resolve as targets.
      let paths = this.byParent.get(known.nativeParentThreadId);
      if (!paths) {
        paths = new Map();
        this.byParent.set(known.nativeParentThreadId, paths);
      }
      paths.set(path, threadId);
    }
    // History recovery can settle a turn without a live completion notification.
    // Remember its identity only. The next send must verify success in native history.
    const { nativeTurnId, terminal, unanchored } = known.assignment;
    this.settledTurns.delete(threadId);
    if (
      terminal &&
      !unanchored &&
      nativeTurnId &&
      registrationThreadId === known.nativeParentThreadId &&
      nativeTurnId === known.turnId &&
      known.pendingTurns.length === 0
    ) {
      this.settledTurns.set(threadId, {
        nativeParentThreadId: registrationThreadId,
        nativeTurnId,
      });
      if (this.settledTurns.size > MAX_RETIRED_SETTLED_TURNS) {
        const oldest = this.settledTurns.keys().next();
        if (!oldest.done) {
          this.settledTurns.delete(oldest.value);
        }
      }
    }
  }

  settledTurnId(nativeParentThreadId: string, threadId: string): string | undefined {
    const settled = this.settledTurns.get(threadId);
    return settled?.nativeParentThreadId === nativeParentThreadId
      ? settled.nativeTurnId
      : undefined;
  }

  /** The child that held a canonical path under this native parent before its registration ended. */
  childForAgentPath(nativeParentThreadId: string, agentPath: string): string | undefined {
    return this.byParent.get(nativeParentThreadId)?.get(agentPath);
  }

  /** Native child thread IDs an earlier registration of this native parent observed. */
  childThreadIds(nativeParentThreadId: string): Iterable<string> {
    return this.byParent.get(nativeParentThreadId)?.values() ?? [];
  }
}

function nativeAgentPath(known: KnownChild | undefined): string | undefined {
  const paths = [...(known?.agentPaths ?? [])].filter(isCodexCanonicalAgentPath);
  return paths.length === 1 ? paths[0] : undefined;
}

function nativeRootThreadId(
  threadId: string,
  knownChildren: ReadonlyMap<string, KnownChild>,
  parent?: ParentState,
): string | undefined {
  const visited = new Set<string>();
  let current = threadId;
  let expectedPath: string | undefined;
  while (!visited.has(current)) {
    visited.add(current);
    const known = knownChildren.get(current);
    const path = nativeAgentPath(known);
    if (
      !known ||
      (parent && known.parent !== parent) ||
      !path ||
      (expectedPath && path !== expectedPath)
    ) {
      return undefined;
    }
    if (path === "/root") {
      return current;
    }
    expectedPath = path.slice(0, path.lastIndexOf("/"));
    if (expectedPath === "/root") {
      return known.nativeParentThreadId;
    }
    current = known.nativeParentThreadId;
  }
  return undefined;
}

/** Codex resolves only agent IDs and registered task paths; name the IDs the model can use. */
function unidentifiedTargetError(
  message: string,
  request: NativeModelToolInputRequest,
  dependencies: InputDependencies,
): Error {
  const ids = new Set(dependencies.retiredChildren.childThreadIds(request.threadId));
  for (const [threadId, known] of dependencies.knownChildren) {
    if (known.nativeParentThreadId === request.threadId) {
      ids.add(threadId);
    }
  }
  return new Error(
    ids.size > 0
      ? `${message}. Pass the exact agent ID as the target; agent IDs for this thread: ${[...ids].join(", ")}`
      : `${message}; use its exact thread ID`,
  );
}

function resolveInputTarget(
  request: NativeModelToolInputRequest,
  dependencies: InputDependencies,
): string {
  const target = request.target.trim();
  if (
    dependencies.parents.has(target) ||
    dependencies.knownChildren.has(target) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target)
  ) {
    return target;
  }
  const childParentPaths = new Set(
    [...dependencies.knownChildren.values()]
      .filter((known) => known.nativeParentThreadId === request.threadId)
      .flatMap((known) => {
        const path = nativeAgentPath(known);
        return path ? [path.slice(0, path.lastIndexOf("/"))] : [];
      }),
  );
  // A registered parent that is not itself a native child is the conversation's root thread,
  // even when this registration has not yet observed any of its children.
  const senderIsRegisteredRoot =
    dependencies.parents.has(request.threadId) && !dependencies.knownChildren.has(request.threadId);
  const senderPath =
    nativeAgentPath(dependencies.knownChildren.get(request.threadId)) ??
    (childParentPaths.size === 1 ? childParentPaths.values().next().value : undefined) ??
    (senderIsRegisteredRoot ? "/root" : undefined);
  const nativeRoot =
    nativeRootThreadId(request.threadId, dependencies.knownChildren) ??
    (senderPath === "/root" ? request.threadId : undefined);
  if (!senderPath || !nativeRoot) {
    throw unidentifiedTargetError(
      "Codex native target lineage is not currently identified",
      request,
      dependencies,
    );
  }
  const path = target.startsWith("/") ? target : `${senderPath}/${target}`;
  if (path === "/root") {
    return nativeRoot;
  }
  const matches = [...dependencies.knownChildren].filter(
    ([threadId, known]) =>
      known.agentPaths.has(path) &&
      nativeRootThreadId(threadId, dependencies.knownChildren) === nativeRoot,
  );
  if (matches.length === 1) {
    return matches[0]![0];
  }
  // An earlier registration of this sender saw the child under that canonical path.
  const retired =
    matches.length === 0
      ? dependencies.retiredChildren.childForAgentPath(request.threadId, path)
      : undefined;
  if (!retired) {
    throw unidentifiedTargetError(
      "Codex native target is not currently identified",
      request,
      dependencies,
    );
  }
  return retired;
}

// The monitor and relay can come from different copies of this plugin build.
export const NativeModelInputReceiverLineageError = defineCodexBuildState(
  "openclaw.codexNativeInputLineageError",
  () => class extends Error {},
)();

/** Qualification is read before the native handler; source custody remains with its existing call. */
export async function prepareNativeModelToolInput(
  request: NativeModelToolInputRequest,
  dependencies: InputDependencies,
): Promise<void> {
  const resolveSender = () => {
    const state =
      dependencies.parents.get(request.threadId) ??
      dependencies.knownChildren.get(request.threadId)?.parent;
    const owner =
      state &&
      resolveNativeModelParentOwner(
        state,
        request.turnId,
        request.threadId,
        dependencies.children,
        dependencies.knownChildren,
      );
    return { state, owner };
  };
  const { state, owner } = resolveSender();
  const capture = owner?.modelSource?.capture();
  if (
    !state ||
    !owner ||
    !capture ||
    owner.modelExecutionSettled ||
    owner.modelExecutionCancelled
  ) {
    capture?.release();
    throw new Error("Codex native input requires its exact admitted sender turn");
  }
  let preparedSource: NativeModelSourceOwner | undefined;
  let pendingBinding: NativeModelBinding | undefined;
  let assertTargetCurrent: (() => void) | undefined;
  const assertCurrent = () => {
    request.signal?.throwIfAborted();
    request.assertCurrent();
    capture.assertCurrent();
    pendingBinding?.assertCurrent();
    assertTargetCurrent?.();
    if (
      !dependencies.isCurrent(state) ||
      owner.modelExecutionSettled ||
      owner.modelExecutionCancelled
    ) {
      throw new Error("Codex native input sender is no longer current");
    }
  };
  try {
    assertCurrent();
    const targetThreadId = resolveInputTarget(request, dependencies);
    const targetParent = dependencies.parents.get(targetThreadId);
    const targetChild = dependencies.knownChildren.get(targetThreadId);
    const targetLoad = (targetParent ?? targetChild)?.nativeLoad;
    const targetConfiguration = targetChild?.configurationQualification;
    const targetRouting = request.readQualification(targetThreadId);
    let metadataRead = false;
    assertTargetCurrent = () => {
      const nativeRoot = nativeRootThreadId(request.threadId, dependencies.knownChildren, state);
      // A settled child's monitor entry may have been collected. Only native
      // metadata linking it to a currently admitted parent can restore it; an
      // arbitrary UUID or compatible provider is never sufficient.
      const inScope = targetParent
        ? (targetParent === state || nativeRoot === targetThreadId) &&
          dependencies.canPrepareReceiver(state, targetThreadId)
        : targetChild
          ? dependencies.canPrepareReceiver(state, targetThreadId)
          : !metadataRead ||
            nativeRoot === targetThreadId ||
            nativeParentThreadId === state.parentThreadId ||
            (nativeParentThreadId !== undefined &&
              dependencies.knownChildren.get(nativeParentThreadId)?.parent === state);
      if (!inScope) {
        if (!targetParent && !targetChild && nativeParentThreadId && thread.id === targetThreadId) {
          throw new NativeModelInputReceiverLineageError(
            "Codex native input receiver belongs to a different parent",
          );
        }
        throw new Error("Codex native input target is outside the sender's admitted tree");
      }
      if (
        dependencies.parents.get(targetThreadId) !== targetParent ||
        dependencies.knownChildren.get(targetThreadId) !== targetChild ||
        (targetParent ?? targetChild)?.nativeLoad !== targetLoad ||
        targetChild?.configurationQualification !== targetConfiguration ||
        request.readQualification(targetThreadId) !== targetRouting
      ) {
        throw new Error(
          "Codex native receiver changed during input preparation; retry with its current thread",
        );
      }
      targetConfiguration?.assertCurrent();
      targetRouting?.assertCurrent();
    };
    assertCurrent();
    const signal =
      request.signal && capture.source?.signal
        ? AbortSignal.any([request.signal, capture.source.signal])
        : (request.signal ?? capture.source?.signal);
    const { thread } = await dependencies.client.request(
      "thread/read",
      { threadId: targetThreadId, includeTurns: false },
      { signal, timeoutMs: 30_000, assertCurrent },
    );
    const nativeParentThreadId = readThreadParentThreadId(thread);
    metadataRead = true;
    assertCurrent();
    if (
      thread.id !== targetThreadId ||
      !thread.modelProvider ||
      resolveInputTarget(request, dependencies) !== targetThreadId
    ) {
      throw new Error("Codex native target returned a different thread or no provider");
    }
    if (
      thread.status?.type !== "idle" &&
      thread.status?.type !== "notLoaded" &&
      !dependencies.currentModelExecution(targetThreadId)
    ) {
      throw new Error("Codex active input requires the receiver's exact admitted execution");
    }
    const known = dependencies.knownChildren.get(targetThreadId);
    const configurationQualification =
      thread.status?.type === "notLoaded"
        ? owner.configurationQualification
        : !thread.status
          ? undefined
          : dependencies.parents.has(targetThreadId)
            ? request.readQualification(targetThreadId)
            : known?.configurationQualification;
    configurationQualification?.assertCurrent();
    const qualified = configurationQualification?.hasProvider(thread.modelProvider) === true;
    const preparedOwner: ParentOwner = {
      ...owner,
      configurationQualification,
      nativeInputConfiguration: true,
      unqualifiedModelExecution: undefined,
      claimUnqualifiedModelBinding: undefined,
    };
    if (!qualified && capture.source) {
      const source = capture.source;
      const binding = source.bindModelExecution?.(undefined);
      if (!binding) {
        throw new Error("Codex native provider cannot be qualified for this model source");
      }
      pendingBinding = binding;
      preparedOwner.unqualifiedModelExecution = true;
      // The accepted input transfers this guard once; descendants retain the
      // original source and acquire their own execution guard.
      preparedOwner.claimUnqualifiedModelBinding = () => {
        const admitted = pendingBinding;
        pendingBinding = undefined;
        return admitted;
      };
      preparedOwner.interruptModelExecution = dependencies.interruptModelExecution;
      preparedSource = createNativeModelSourceOwner(
        {
          get signal() {
            return source.signal;
          },
          get sourceIdentity() {
            return source.sourceIdentity;
          },
          get modelPolicyRequired() {
            return source.modelPolicyRequired;
          },
          assertCurrent: capture.assertCurrent,
          bindModelExecution: (model) => source.bindModelExecution?.(model),
          release: () => {
            try {
              pendingBinding?.release();
              pendingBinding = undefined;
            } finally {
              capture.release();
            }
          },
        },
        state,
        () => {
          if (!dependencies.isCurrent(state)) {
            throw new Error("Codex native input source owner is no longer current");
          }
        },
        () => {},
      );
      preparedOwner.modelSource = preparedSource;
    }
    assertCurrent();
    if (targetChild && nativeParentThreadId !== targetChild.nativeParentThreadId) {
      throw new NativeModelInputReceiverLineageError(
        "Codex native input receiver lineage changed during preparation",
      );
    }
    let predecessor: ObservedReceiver | null | undefined;
    const spawn = readThreadSpawnSource(thread);
    if (
      request.returnsSubmissionId &&
      !targetParent &&
      !targetChild &&
      request.threadId === state.parentThreadId &&
      thread.parentThreadId === request.threadId &&
      (!spawn || spawn.parent_thread_id === request.threadId) &&
      !thread.forkedFromId &&
      (thread.status?.type === "idle" || thread.status?.type === "notLoaded")
    ) {
      // An idle, direct receiver is not itself evidence of a running assignment.
      // Even when its summary is unavailable, wait for a live turn or exact receipt.
      predecessor = null;
      const assertReceiverCurrent = () => {
        signal?.throwIfAborted();
        assertCurrent();
        configurationQualification?.assertCurrent();
        state.submissionStore?.assertCurrent();
        state.assignmentStore?.assertCurrent();
        if (
          resolveSender().owner !== owner ||
          resolveInputTarget(request, dependencies) !== thread.id
        ) {
          throw new Error("Codex native input changed during receiver recovery");
        }
      };
      assertReceiverCurrent();
      let page: CodexThreadTurnsListResponse | undefined;
      try {
        page = await dependencies.client.request(
          "thread/turns/list",
          { threadId: thread.id, limit: 1, sortDirection: "desc", itemsView: "summary" },
          { signal, timeoutMs: 3_000, assertCurrent: assertReceiverCurrent },
        );
      } catch (error) {
        if (
          !isCodexAppServerRequestTimeoutError(error) &&
          !(isCodexAppServerRpcError(error) && error.method === "thread/turns/list")
        ) {
          throw error;
        }
      }
      assertReceiverCurrent();
      const turn = page?.data.length === 1 ? page.data[0] : undefined;
      const completedAt = turn?.completedAt ?? 0;
      if (
        turn?.id.trim() &&
        (turn.threadId === undefined || turn.threadId === thread.id) &&
        turn.status === "completed" &&
        turn.error == null &&
        readString(turn, "itemsView") === "summary" &&
        Number.isSafeInteger(completedAt) &&
        completedAt > 0 &&
        completedAt >= (turn.startedAt ?? 0)
      ) {
        const result = readLastAgentMessage(turn);
        if (result) {
          const settled =
            page?.nextCursor == null ||
            dependencies.retiredChildren.settledTurnId(request.threadId, thread.id) === turn.id;
          // A paged head we did not settle predates the send, but proves no delivery.
          predecessor = { nativeTurnId: turn.id, result, settled };
        }
      }
    }
    if (!dependencies.prepareReceiver(state, thread.id, nativeParentThreadId)) {
      throw new Error("Codex native input receiver cannot retain this sender's admitted source");
    }
    if (!dependencies.knownChildren.has(thread.id) && !dependencies.parents.has(thread.id)) {
      const agentPath = readString(spawn, "agent_path")?.trim();
      if (predecessor !== undefined) {
        dependencies.restoreObservedReceiver(state, thread.id, predecessor, agentPath);
      } else {
        dependencies.registerChildThread(state, thread.id, { nativeParentThreadId, agentPath });
      }
    }
    const { state: currentState, owner: currentOwner } = resolveSender();
    if (
      !currentOwner ||
      currentOwner.modelExecutionSettled ||
      currentOwner.modelExecutionCancelled
    ) {
      throw new Error("Codex native input requires its exact admitted sender turn");
    }
    if (currentState !== state || currentOwner !== owner) {
      throw new Error("Codex native input sender changed during preparation");
    }
    const pendingModelSources = [...dependencies.admissions.values()]
      .flat()
      .filter(
        (entry) =>
          entry.kind === "interaction" && entry.modelSource?.owner.modelSource?.hasOperatorSource,
      ).length;
    dependencies.admit(
      state,
      owner,
      { ...request, targetThreadId },
      pendingModelSources,
      preparedOwner,
    );
  } finally {
    preparedSource?.release();
    if (!preparedSource) {
      capture.release();
    }
  }
}

type AdmissionDrainDependencies = {
  admissions: ReadonlyMap<string, NativeChildAdmissionEvidence[]>;
  replaceAdmissions: (turnId: string, remaining: NativeChildAdmissionEvidence[]) => void;
  knownChildren: ReadonlyMap<string, KnownChild>;
  isCurrent: (state: ParentState) => boolean;
  currentChild: (threadId: string) => ChildState | undefined;
  registerAgentPath: (state: ParentState, threadId: string, path: string) => void;
  registerChildThread: (
    state: ParentState,
    threadId: string,
    options: { agentPath?: string; directOwner?: ParentOwner; nativeParentThreadId?: string },
  ) => ChildState | undefined;
  admitFollowupChild: (known: KnownChild, owner?: ParentOwner) => ChildState | undefined;
  observeActivity: (child: ChildState) => void;
};

export function drainNativeChildModelAdmissions(
  state: ParentState,
  owner: ParentOwner,
  turnId: string,
  observeActivity: boolean,
  dependencies: AdmissionDrainDependencies,
): void {
  const pending = dependencies.admissions.get(turnId);
  const ownerIsCurrent = [...state.owners.values()].includes(owner);
  const admittedByOwner = (entry: NativeChildAdmissionEvidence) =>
    entry.kind === "interaction" &&
    (entry.admittedOwner === owner ||
      entry.modelSource?.owner === owner ||
      (entry.owner === owner && entry.modelSource));
  if (
    !pending ||
    !dependencies.isCurrent(state) ||
    (!ownerIsCurrent && !pending.some(admittedByOwner))
  ) {
    return;
  }
  const remaining: NativeChildAdmissionEvidence[] = [];
  const affectedChildren = new Set<string>();
  for (const evidence of pending) {
    if (evidence.parentThreadId !== state.parentThreadId) {
      remaining.push(evidence);
      continue;
    }
    if (evidence.kind === "interaction") {
      if (!ownerIsCurrent && !admittedByOwner(evidence)) {
        remaining.push(evidence);
        continue;
      }
      if (ownerIsCurrent) {
        evidence.owner = owner;
        evidence.completionCustody ??= owner.completionCustody?.retain();
        if (!evidence.modelSourceConsumed) {
          evidence.modelSource ??= retainNativeModelSource(evidence.modelOwner ?? owner);
        }
      }
      const known = dependencies.knownChildren.get(evidence.childThreadId);
      if (known && known.parent !== state) {
        continue;
      }
      if (!known) {
        remaining.push(evidence);
        continue;
      }
      if (evidence.agentPath && !known.agentPaths.has(evidence.agentPath)) {
        dependencies.registerAgentPath(state, evidence.childThreadId, evidence.agentPath);
      }
      const waitingForModel = bindNativeChildModelAdmission(
        evidence,
        known,
        dependencies.currentChild(evidence.childThreadId),
      );
      if (waitingForModel) {
        remaining.push(evidence);
      }
      if (evidence.nativeTurnId) {
        const observed = known.observedTurns.get(evidence.nativeTurnId);
        if (observed) {
          observed.awaitingInteraction = undefined;
        }
        const nativeTurn = known.pendingTurns.find((turn) => turn.turnId === evidence.nativeTurnId);
        if (nativeTurn) {
          if (!nativeTurn.admittedOwner) {
            nativeTurn.admittedOwner = ownerIsCurrent ? owner : evidence.admittedOwner;
            nativeTurn.completionCustody ??= evidence.completionCustody?.retain();
            if (ownerIsCurrent) {
              owner.onDirectChildAccepted?.();
            }
          }
        } else if (
          dependencies.currentChild(evidence.childThreadId)?.nativeTurnId !== evidence.nativeTurnId
        ) {
          continue;
        }
      } else if (ownerIsCurrent || waitingForModel) {
        if (!waitingForModel) {
          remaining.push(evidence);
        }
      } else {
        continue;
      }
      affectedChildren.add(evidence.childThreadId);
      continue;
    }
    if (!ownerIsCurrent) {
      continue;
    }
    const childState = dependencies.registerChildThread(state, evidence.childThreadId, {
      ...(evidence.agentPath === undefined ? {} : { agentPath: evidence.agentPath }),
      directOwner: owner,
      nativeParentThreadId: evidence.nativeParentThreadId,
    });
    if (childState) {
      admitNativeChildModelExecution(
        childState,
        owner,
        dependencies.knownChildren.get(childState.childThreadId),
      );
    }
  }
  dependencies.replaceAdmissions(turnId, remaining);
  for (const threadId of affectedChildren) {
    const known = dependencies.knownChildren.get(threadId);
    if (known?.parent !== state) {
      continue;
    }
    const previous = dependencies.currentChild(threadId);
    const child = dependencies.admitFollowupChild(known, ownerIsCurrent ? owner : undefined);
    if (observeActivity && child && child !== previous && child.nativeTurnState === "active") {
      dependencies.observeActivity(child);
    }
  }
}
