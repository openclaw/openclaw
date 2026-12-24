import type { AgentHarnessCompletionCustody } from "openclaw/plugin-sdk/agent-harness-completion";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  MAX_PENDING_CHILD_ADMISSION_EVIDENCE,
  admitNativeChildModelExecution,
  consumeNativeChildModelAdmission,
  retainNativeModelSource,
  retainNativeModelExecution,
} from "./native-subagent-model-source.js";
import type {
  ChildState,
  DirectSpawnEvidence,
  KnownChild,
  NativeChildAdmissionEvidence,
  NativeSubagentMonitorRuntime,
  ParentState,
  ParentOwner,
} from "./native-subagent-monitor-types.js";
import type { CodexNativeSubagentSubmission } from "./native-subagent-submission.js";

export function releaseCompletionCustody(holder: {
  completionCustody?: AgentHarnessCompletionCustody;
}) {
  holder.completionCustody?.release();
  holder.completionCustody = undefined;
}

export class CodexNativeSubagentAdmissionCustody {
  private readonly pending = new Map<string, NativeChildAdmissionEvidence[]>();

  constructor(
    private readonly dependencies: {
      parentStates: ReadonlyMap<string, ParentState>;
      knownChildren: ReadonlyMap<string, KnownChild>;
      childStates: ReadonlyMap<string, ChildState>;
      runtime: NativeSubagentMonitorRuntime;
    },
  ) {}

  get entries(): ReadonlyMap<string, NativeChildAdmissionEvidence[]> {
    return this.pending;
  }

  buffer(turnIdInput: string | undefined, evidence: NativeChildAdmissionEvidence): void {
    const turnId = turnIdInput?.trim();
    const requiresUnboundOwner =
      evidence.kind !== "interaction" || (!evidence.owner && !evidence.modelOwner);
    if (!turnId || (requiresUnboundOwner && !this.hasUnboundParentOwner(evidence.parentThreadId))) {
      return;
    }
    const pending = this.pending.get(turnId) ?? [];
    if (evidence.kind === "interaction" && !evidence.nativeTurnId) {
      const nativeTurn = [
        ...(this.dependencies.knownChildren.get(evidence.childThreadId)?.observedTurns ?? []),
      ].find(
        ([nativeTurnId, observed]) =>
          observed.awaitingInteraction &&
          (!evidence.modelSourceTurnId || evidence.modelSourceTurnId === nativeTurnId) &&
          ![...this.pending.values()]
            .flat()
            .some(
              (candidate) =>
                candidate.kind === "interaction" &&
                candidate.parentThreadId === evidence.parentThreadId &&
                candidate.childThreadId === evidence.childThreadId &&
                candidate.nativeTurnId === nativeTurnId,
            ),
      );
      if (nativeTurn) {
        evidence.nativeTurnId = nativeTurn[0];
      }
    }
    if (
      pending.some(
        (candidate) =>
          candidate.parentThreadId === evidence.parentThreadId &&
          candidate.kind === evidence.kind &&
          candidate.childThreadId === evidence.childThreadId &&
          candidate.agentPath === evidence.agentPath &&
          (candidate.kind === "spawn" ||
            evidence.kind === "spawn" ||
            (candidate.modelSourceTurnId === evidence.modelSourceTurnId &&
              ((candidate.nativeTurnId !== undefined &&
                candidate.nativeTurnId === evidence.nativeTurnId) ||
                (evidence.itemId !== undefined && candidate.itemId === evidence.itemId)))),
      ) ||
      (requiresUnboundOwner &&
        [...this.pending.values()].reduce((count, entries) => count + entries.length, 0) >=
          MAX_PENDING_CHILD_ADMISSION_EVIDENCE)
    ) {
      return;
    }
    try {
      if (evidence.kind === "interaction") {
        evidence.completionCustody ??= (
          evidence.owner ?? evidence.modelOwner
        )?.completionCustody?.retain();
        if (!evidence.modelSourceConsumed) {
          const owner = evidence.modelOwner ?? evidence.owner;
          if (owner?.unqualifiedModelExecution && !owner.nativeInputConfiguration) {
            evidence.modelSourceRequiresInference = evidence.modelSourceTurnId ? undefined : true;
            evidence.modelSource = retainNativeModelExecution(
              owner,
              undefined,
              evidence.childThreadId,
              evidence.completionCustody,
            );
          } else {
            evidence.modelSource = retainNativeModelSource(owner);
          }
        }
      }
    } catch (error) {
      if (evidence.kind === "interaction") {
        releaseCompletionCustody(evidence);
        consumeNativeChildModelAdmission(evidence);
      }
      throw error;
    }
    pending.push(evidence);
    this.pending.set(turnId, pending);
  }

  submissionInteraction(state: ParentState, receipt: CodexNativeSubagentSubmission) {
    const entries = this.pending.get(receipt.parentTurnId);
    const evidence = entries?.find(
      (entry) =>
        entry.kind === "interaction" &&
        entry.parentThreadId === state.parentThreadId &&
        entry.childThreadId === receipt.childThreadId &&
        entry.itemId === receipt.callId &&
        entry.modelSourceTurnId === receipt.submissionId,
    );
    if (!entries || evidence?.kind !== "interaction") {
      return undefined;
    }
    return {
      pause: () => {
        const input = evidence.completionCustody;
        const source = evidence.modelSource;
        const resumeInput = input?.pauseExecution?.();
        const resumeModel =
          source && "executionOwner" in source
            ? source.executionOwner.completionCustody?.pauseExecution?.()
            : undefined;
        return () => {
          if (evidence.completionCustody === input && resumeInput) {
            const result = resumeInput();
            if (result !== true) {
              return result;
            }
          }
          return evidence.modelSource !== source || !resumeModel || resumeModel();
        };
      },
      settleExecution: () => {
        evidence.completionCustody?.settleExecution();
        const source = evidence.modelSource;
        if (source && "executionOwner" in source) {
          source.executionOwner.completionCustody?.settleExecution();
        }
      },
      release: () =>
        this.replace(
          receipt.parentTurnId,
          entries.filter((entry) => entry !== evidence),
        ),
    };
  }

  hasUnboundParentOwner(parentThreadId: string): boolean {
    const owners = this.dependencies.parentStates.get(parentThreadId)?.owners.values() ?? [];
    return [...owners].some((owner) => owner.turnId === undefined);
  }

  replace(turnId: string, remaining: NativeChildAdmissionEvidence[]): void {
    const previous = this.pending.get(turnId) ?? [];
    for (const evidence of previous) {
      if (evidence.kind === "interaction" && !remaining.includes(evidence)) {
        releaseCompletionCustody(evidence);
      }
    }
    if (remaining.length) {
      this.pending.set(turnId, remaining);
    } else {
      this.pending.delete(turnId);
    }
    for (const evidence of previous) {
      if (evidence.kind === "interaction" && !remaining.includes(evidence)) {
        consumeNativeChildModelAdmission(evidence);
      }
    }
  }

  retainOnly(keep: (evidence: NativeChildAdmissionEvidence) => boolean): void {
    for (const [turnId, pending] of this.pending) {
      this.replace(turnId, pending.filter(keep));
    }
  }

  prune(isRetired: (state: ParentState) => boolean): void {
    this.retainOnly((evidence) => {
      const known = this.dependencies.knownChildren.get(evidence.childThreadId);
      if (known && known.parent.parentThreadId !== evidence.parentThreadId) {
        return false;
      }
      const state = this.dependencies.parentStates.get(evidence.parentThreadId);
      if (evidence.kind === "interaction" && (evidence.owner || evidence.modelSource)) {
        return Boolean(
          (evidence.modelSource && state && !isRetired(state)) ||
          (state && evidence.owner && [...state.owners.values()].includes(evidence.owner)),
        );
      }
      return this.hasUnboundParentOwner(evidence.parentThreadId);
    });
  }

  registerDirectSpawnChild(
    turnIdInput: string | undefined,
    evidence: DirectSpawnEvidence,
    owner: ParentOwner | undefined,
    registerChild: (
      options: Pick<DirectSpawnEvidence, "agentPath" | "nativeParentThreadId"> & {
        directOwner?: ParentOwner;
      },
    ) => ChildState | undefined,
  ): ChildState | undefined {
    const childState = registerChild({
      ...(evidence.agentPath === undefined ? {} : { agentPath: evidence.agentPath }),
      nativeParentThreadId: evidence.nativeParentThreadId,
      ...(owner ? { directOwner: owner } : {}),
    });
    if (!owner) {
      this.buffer(turnIdInput, { ...evidence, kind: "spawn" });
    } else if (childState) {
      admitNativeChildModelExecution(
        childState,
        owner,
        this.dependencies.knownChildren.get(childState.childThreadId),
      );
    }
    return childState;
  }

  bindEventSink(child: ChildState): void {
    const parent = this.dependencies.parentStates.get(child.parentThreadId);
    if (!child.completionCustody || !parent?.completionScope || child.emitEvent) {
      return;
    }
    child.emitEvent = this.dependencies.runtime.createAgentHarnessCompletionEventSink({
      scope: parent.completionScope,
      completionCustody: child.completionCustody,
      runId: child.runId,
      isSourceCurrent: () =>
        this.dependencies.childStates.get(child.runId) === child &&
        this.dependencies.parentStates.get(child.parentThreadId) === parent,
    });
  }

  emitEvent(
    child: ChildState,
    event: Pick<Parameters<typeof emitAgentEvent>[0], "stream" | "data">,
  ): void {
    if (this.dependencies.childStates.get(child.runId) !== child) {
      return;
    }
    if (child.emitEvent) {
      child.emitEvent(event);
      return;
    }
    if (child.completionCustody) {
      throw new Error("Native event assignment has not been bound");
    }
    emitAgentEvent({ ...event, runId: child.runId, agentId: child.agentId });
  }
}
