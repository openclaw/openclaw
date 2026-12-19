import { registerAgentHarnessCompletion } from "openclaw/plugin-sdk/agent-harness-completion";
import { embeddedAgentLog, formatErrorMessage } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  codexNativeSubagentRunId,
  readCodexNativeSubagentRunId,
} from "./native-subagent-assignment.js";
import { assertHistoryOwnerMatchesRegistration } from "./native-subagent-history-owner.js";
import type {
  ChildState,
  NativeSubagentMonitorRuntime,
  ParentState,
  RecoveredCompletion,
} from "./native-subagent-monitor-types.js";

type CompletionDeliveryDependencies = {
  deliver: NativeSubagentMonitorRuntime["deliverAgentHarnessCompletion"];
  children: ReadonlyMap<string, ChildState>;
  parents: ReadonlyMap<string, ParentState>;
  retiredParents: Pick<WeakSet<ParentState>, "has">;
  isParentThreadRetained: (parentThreadId: string) => boolean;
  hasRestoration: (state: ParentState, childThreadId: string) => boolean;
  unregisterChild: (child: ChildState) => void;
  abandon: (state: ParentState, child: ChildState, assertCurrent: () => void) => Promise<void>;
  settleNestedCompletion: (
    state: ParentState,
    child: ChildState,
    assertCurrent: () => void,
  ) => Promise<boolean>;
  readSampledFinalAnswers: (state: ParentState) => Promise<void> | undefined;
  releaseClientRetentionIfIdle: () => void;
};

export class CodexNativeSubagentCompletionDelivery {
  private readonly waitingForReceipt = new Set<ChildState>();

  constructor(private readonly dependencies: CompletionDeliveryDependencies) {}

  private readonly deliveries = new Map<string, Set<ChildState>>();

  private reserveDelivery(child: ChildState) {
    const queue = this.deliveries.get(child.childThreadId) ?? new Set<ChildState>();
    queue.add(child);
    this.deliveries.set(child.childThreadId, queue);
    return queue.values().next().value;
  }

  private deliveryReadiness(child: ChildState): "ready" | "waiting" {
    if (this.reserveDelivery(child) === child) {
      return "ready";
    }
    child.completionCustody?.settleExecution();
    return "waiting";
  }

  deliverPending(state: ParentState, child: ChildState): Promise<void> {
    if (!child.pendingCompletion || !this.isCurrent(state, child)) {
      return Promise.resolve();
    }
    const registration = this.registration(state, child);
    if (!registration) {
      if (!child.cancellationRequested) {
        this.dependencies.unregisterChild(child);
      }
      return Promise.resolve();
    }
    child.completionDelivery ??= registerAgentHarnessCompletion(registration);
    if (
      !state.owners.size &&
      !this.dependencies.isParentThreadRetained(state.parentThreadId) &&
      !state.preparing &&
      !this.dependencies.hasRestoration(state, child.childThreadId)
    ) {
      this.reserveDelivery(child);
    }
    return child.completionDelivery.complete(child.pendingCompletion).then(() => {
      // Once the first handoff has finished, waiting for a sibling receipt
      // needs delivery authority but must not delay Gateway drain.
      if (this.waitingForReceipt.has(child)) {
        registration.settleExecution();
      }
    });
  }

  async join(child: ChildState): Promise<void> {
    await child.completionDelivery?.waitForDelivery();
  }

  canSettleEarly(runId: string): boolean {
    const child = this.dependencies.children.get(runId);
    if (!child || child.terminal || child.settledWithoutCompletion) {
      return false;
    }
    return child.nativeTurnId
      ? child.nativeTurnState === "active"
      : !child.recoverInitialAssignment && Boolean(child.completionCustody?.isCurrent());
  }

  applyReceipts(state: ParentState, runIds: readonly string[]): void {
    for (const runId of runIds) {
      const child = this.dependencies.children.get(runId);
      const deliveryParent = child && this.dependencies.parents.get(child.parentThreadId);
      if (
        !child ||
        (!child.pendingCompletion && !this.canSettleEarly(runId)) ||
        !deliveryParent ||
        !this.isCurrent(state, child) ||
        this.dependencies.retiredParents.has(deliveryParent)
      ) {
        continue;
      }
      if (deliveryParent !== state) {
        if (
          !state.requesterSessionKey ||
          state.requesterSessionKey !== deliveryParent.requesterSessionKey
        ) {
          continue;
        }
        try {
          assertHistoryOwnerMatchesRegistration(
            child.historyOwner,
            state.historyOwner,
            child.nativeParentThreadId,
            true,
          );
        } catch {
          continue;
        }
      }
      const registration = this.registration(deliveryParent, child);
      if (registration) {
        child.completionDelivery ??= registerAgentHarnessCompletion(registration);
        child.completionDelivery.consume();
      }
    }
    this.resumeWaiting(state);
  }

  resumeWaiting(state: ParentState): void {
    if (!this.waitingForReceipt.size) {
      return;
    }
    for (const child of this.pendingChildren(state)) {
      if (
        this.waitingForReceipt.has(child) &&
        (!this.dependencies.hasRestoration(state, child.childThreadId) ||
          !child.deliveryReceipts.awaitingReceipt(child.runId, child.childThreadId, true))
      ) {
        this.waitingForReceipt.delete(child);
        void this.deliverPending(state, child);
      }
    }
  }

  deliverDetached(state: ParentState): void {
    for (const child of this.pendingChildren(state)) {
      void this.deliverPending(state, child);
    }
  }

  private *pendingChildren(state: ParentState) {
    const children = this.dependencies.children;
    const ids = state.restoredRunIds
      ? new Set([...state.restoredRunIds, ...children.keys()])
      : children.keys();
    for (const id of ids) {
      const child = children.get(id);
      if (child?.parentThreadId === state.parentThreadId && child.pendingCompletion) {
        yield child;
      }
    }
  }

  reset(child: ChildState): void {
    if (child.completionDelivery?.isConsumed()) {
      return;
    }
    child.completionDelivery?.release();
    child.completionDelivery = undefined;
  }

  release(child: ChildState): void {
    this.waitingForReceipt.delete(child);
    child.completionCustody?.release();
    child.completionDelivery?.release();
    const queue = this.deliveries.get(child.childThreadId);
    const head = queue?.values().next().value;
    if (!queue?.delete(child)) {
      return;
    }
    const next = queue.values().next().value;
    if (!next) {
      this.deliveries.delete(child.childThreadId);
    } else if (head === child) {
      const parent = this.dependencies.parents.get(next.parentThreadId);
      if (parent) {
        void this.deliverPending(parent, next);
      }
    }
  }

  private isCurrent(state: ParentState, child: ChildState): boolean {
    return (
      this.dependencies.children.get(child.runId) === child &&
      this.dependencies.parents.get(state.parentThreadId) === state &&
      !this.dependencies.retiredParents.has(state)
    );
  }

  private hasHistoryOwner(state: ParentState, child: ChildState): boolean {
    if (child.completionCustody && !child.completionCustody.isCurrent()) {
      return false;
    }
    try {
      state.assignmentStore?.assertCurrent();
      assertHistoryOwnerMatchesRegistration(
        child.historyOwner,
        state.historyOwner,
        child.nativeParentThreadId,
        state.historyOwner !== undefined,
      );
      return true;
    } catch (error) {
      embeddedAgentLog.warn("Holding native completion with unresolved history owner", {
        childThreadId: child.childThreadId,
        error: formatErrorMessage(error),
      });
      return false;
    }
  }

  private registration(state: ParentState, child: ChildState) {
    const scope = state.completionScope;
    if (!scope || !state.requesterSessionKey) {
      return undefined;
    }
    const completionCustody = child.completionCustody;
    return {
      scope,
      assignmentId: child.nativeTurnId
        ? codexNativeSubagentRunId(child.childThreadId, child.nativeTurnId)
        : child.runId,
      isCurrent: () => this.isCurrent(state, child),
      readiness: (): "ready" | "waiting" | "blocked" | "unavailable" => {
        if (child.cancellationRequested) {
          return "blocked";
        }
        if (!this.hasHistoryOwner(state, child)) {
          return "unavailable";
        }
        if (state.owners.size || this.dependencies.isParentThreadRetained(state.parentThreadId)) {
          return "waiting";
        }
        const recovering = this.dependencies.hasRestoration(state, child.childThreadId);
        if (child.deliveryReceipts.awaitingReceipt(child.runId, child.childThreadId, recovering)) {
          if (!recovering) {
            return "unavailable";
          }
          this.waitingForReceipt.add(child);
          return "waiting";
        }
        return this.deliveryReadiness(child);
      },
      observeConsumption: async (assertCurrent: () => void) => {
        const consumed = await this.dependencies.settleNestedCompletion(state, child, () => {
          assertCurrent();
          if (completionCustody && !completionCustody.isCurrent()) {
            throw new Error("Native completion acknowledgement is no longer current.");
          }
        });
        const sampled = consumed ? undefined : this.dependencies.readSampledFinalAnswers(state);
        if (sampled) {
          await sampled;
          assertCurrent();
          if (child.deliveryReceipts.received(child.runId)) {
            return true;
          }
        }
        if (!consumed) {
          assertCurrent();
          if (this.hasHistoryOwner(state, child)) {
            this.dependencies.releaseClientRetentionIfIdle();
          }
        }
        return consumed;
      },
      deliver: (completion: RecoveredCompletion, assertCurrent: () => void) => {
        const completionIdentity = readCodexNativeSubagentRunId(child.runId)?.turnId
          ? child.runId
          : child.nativeTurnId
            ? codexNativeSubagentRunId(completion.childThreadId, child.nativeTurnId)
            : completion.childThreadId;
        return this.dependencies.deliver({
          scope,
          completionCustody,
          isSourceSessionAdmissionAllowed: () => {
            try {
              assertCurrent();
              return this.hasHistoryOwner(state, child);
            } catch {
              return false;
            }
          },
          childSessionKey: child.runId,
          childSessionId: completion.childThreadId,
          announceId: `codex-native:${child.nativeParentThreadId}:${completionIdentity}:${completion.status}`,
          announceType: "Subagent",
          taskLabel: "Subagent",
          status: completion.status,
          statusLabel: completion.statusLabel,
          result: completion.result,
          replyInstruction:
            "Use the Codex native subagent result to continue or wrap up the parent task. If this is a Discord/channel session, send the visible response with the message tool instead of only writing a transcript final answer. Reply in your normal assistant voice and do not expose internal notification markup.",
        });
      },
      retire: async (
        outcome: "consumed" | "undelivered" | "unavailable",
        assertCurrent: () => void,
      ) => {
        if (outcome === "undelivered") {
          await this.dependencies.abandon(state, child, assertCurrent);
        } else if (outcome === "consumed") {
          child.pendingCompletion = undefined;
          this.applyReceipts(state, child.deliveryReceipts.confirmDelivery(child.runId));
        }
        this.dependencies.unregisterChild(child);
      },
      settleExecution: () => completionCustody?.settleExecution(),
      onError: (error: unknown) =>
        embeddedAgentLog.warn("Native completion remains pending", {
          childThreadId: child.childThreadId,
          error: formatErrorMessage(error),
        }),
    };
  }
}
