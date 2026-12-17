import { randomUUID } from "node:crypto";
import { emitAgentEvent } from "openclaw/plugin-sdk/agent-harness-runtime";
import { readStringField as readString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { projectNormalizedToolItem } from "./event-projector-events.js";
import { readItem } from "./event-projector-values.js";
import {
  codexNativeSubagentRunId,
  normalizeIdentifier,
  readCodexNativeSubagentRunId,
  readNativeSubagentThreadIds,
} from "./native-subagent-assignment.js";
import { readNativeTurnEnd } from "./native-subagent-history-recovery.js";
import type { ChildState, NativeExecutionWait } from "./native-subagent-monitor-types.js";
import { isJsonObject, type CodexServerNotification, type CodexThreadItem } from "./protocol.js";

// A wait completion may name fewer receivers than its start. Keep the
// call identity and bounded dependency list, resolving runs at projection.
export function readCollaborationWait(item: CodexThreadItem | undefined) {
  if (
    item?.type !== "collabAgentToolCall" ||
    normalizeIdentifier(item.tool ?? undefined) !== "wait" ||
    !Array.isArray(item.receiverThreadIds)
  ) {
    return undefined;
  }
  const receivers = [
    ...new Set(readNativeSubagentThreadIds(item.receiverThreadIds).map((id) => id.trim())),
  ];
  return { itemId: item.id, receivers: receivers.slice(0, 32), pendingCount: receivers.length };
}

export type CollaborationWait = NonNullable<ReturnType<typeof readCollaborationWait>>;

type NativeSubagentTurnObservationCallbacks = {
  emitTaskEvent: (
    child: ChildState,
    event: Pick<Parameters<typeof emitAgentEvent>[0], "stream" | "data">,
  ) => void;
  currentChild: (threadId: string) => ChildState | undefined;
  dependencyRunId: (parentThreadId: string, childThreadId: string) => string | undefined;
  onTurnStarted: (childState: ChildState) => void;
  onTurnEnded: (childState: ChildState) => ChildState | undefined;
};

export class CodexNativeSubagentTurnObservation {
  private readonly observationSourceId = randomUUID();
  private readonly projectedActivityWaits = new WeakSet<ChildState>();

  constructor(private readonly callbacks: NativeSubagentTurnObservationCallbacks) {}

  invalidate(childState: ChildState): void {
    this.projectedActivityWaits.delete(childState);
    if (!childState.terminal && childState.activityObserved) {
      this.callbacks.emitTaskEvent(childState, {
        stream: "execution",
        data: { state: "unknown", sourceId: this.observationSourceId, invalidate: true },
      });
    }
  }

  markActivityUnknown(childState: ChildState): void {
    this.observeActivity(childState, "unknown", undefined, {
      executionId: childState.nativeTurnId,
    });
  }

  refreshWaitDependency(childState: ChildState, receiverThreadId: string): void {
    const activityWait = childState.activityWait;
    if (
      childState.terminal ||
      (childState.nativeTurnState && childState.nativeTurnState !== "active") ||
      this.callbacks.currentChild(childState.childThreadId) !== childState ||
      activityWait?.wait.kind !== "children"
    ) {
      return;
    }
    const runId = this.callbacks.dependencyRunId(childState.parentThreadId, receiverThreadId);
    if (!runId) {
      return;
    }
    let changed = false;
    const dependencies = activityWait.wait.dependencies?.map((dependency) => {
      if (
        dependency.runId === runId ||
        readCodexNativeSubagentRunId(dependency.runId)?.threadId !== receiverThreadId
      ) {
        return dependency;
      }
      changed = true;
      return { runId };
    });
    if (!changed) {
      return;
    }
    const wait = { ...activityWait.wait, dependencies };
    childState.activityWait = { ...activityWait, wait };
    if (this.projectedActivityWaits.has(childState)) {
      this.observeActivity(childState, "waiting", wait);
    }
  }

  startWait(child: ChildState, item: CollaborationWait, project = true): void {
    const wait: NativeExecutionWait = item.pendingCount
      ? {
          kind: "children",
          dependencies: item.receivers.map((id) => ({
            runId:
              this.callbacks.dependencyRunId(child.parentThreadId, id) ??
              codexNativeSubagentRunId(id),
          })),
          pendingCount: item.pendingCount,
        }
      : { kind: "agent_messages" };
    child.activityWait = { itemId: item.itemId, wait };
    if (project) {
      this.observeActivity(child, "waiting", wait);
    }
  }

  private observeActivity(
    childState: ChildState,
    state: "running" | "waiting" | "unknown",
    wait?: NativeExecutionWait,
    execution = childState.nativeTurnId ? { executionId: childState.nativeTurnId } : {},
  ): void {
    if (wait && wait === childState.activityWait?.wait) {
      this.projectedActivityWaits.add(childState);
    } else {
      this.projectedActivityWaits.delete(childState);
    }
    childState.activityObserved = true;
    this.callbacks.emitTaskEvent(childState, {
      stream: "execution",
      data: {
        state,
        sourceId: this.observationSourceId,
        ...execution,
        ...(wait ? { wait } : {}),
      },
    });
  }

  private emitActivityEvent(
    child: ChildState,
    event: Parameters<NativeSubagentTurnObservationCallbacks["emitTaskEvent"]>[1],
  ): void {
    if (!child.activityObserved) {
      this.observeActivity(child, "running");
    }
    this.callbacks.emitTaskEvent(child, event);
  }

  emitChildTaskActivity(notification: CodexServerNotification, childState: ChildState): void {
    const params = isJsonObject(notification.params) ? notification.params : undefined;
    if (!params) {
      return;
    }
    const turn = isJsonObject(params.turn) ? params.turn : undefined;
    const turnId = readString(params, "turnId") ?? readString(turn, "id");
    if (notification.method === "turn/started") {
      childState.nativeTurnId = turnId;
      childState.nativeTurnState = "active";
      childState.activityWait = undefined;
    } else if (turnId && childState.nativeTurnId && turnId !== childState.nativeTurnId) {
      return;
    } else if (turnId && childState.nativeTurnState && childState.nativeTurnState !== "active") {
      return;
    } else if (turnId) {
      childState.nativeTurnId ??= turnId;
    }
    const observe = (state: "running" | "waiting" | "unknown", wait?: NativeExecutionWait) =>
      this.observeActivity(childState, state, wait);
    if (notification.method === "turn/started") {
      observe("running");
      // A single app-server frame batch can immediately start a newer wait.
      // Flush held activity synchronously, including on synthetic starts.
      this.callbacks.onTurnStarted(childState);
      return;
    }
    if (notification.method === "turn/completed") {
      childState.nativeTurnState = readNativeTurnEnd(turn);
      childState.activityWait = undefined;
      observe("unknown");
      const current = this.callbacks.onTurnEnded(childState);
      if (current?.nativeTurnId !== turnId && current?.nativeTurnState === "active") {
        this.emitChildTaskActivity(
          {
            method: "turn/started",
            params: { threadId: current.childThreadId, turn: { id: current.nativeTurnId! } },
          },
          current,
        );
      }
      return;
    }
    if (notification.method === "thread/status/changed") {
      const status = isJsonObject(params.status) ? params.status : undefined;
      if (status?.type === "active") {
        const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];
        const wait: NativeExecutionWait | undefined = flags.includes("waitingOnApproval")
          ? { kind: "approval" }
          : flags.includes("waitingOnUserInput")
            ? { kind: "user_input" }
            : childState.activityWait?.wait;
        observe(wait ? "waiting" : "running", wait);
      } else if (
        status?.type === "idle" ||
        status?.type === "notLoaded" ||
        status?.type === "systemError"
      ) {
        childState.activityWait = undefined;
        observe("unknown");
      }
      return;
    }
    if (
      notification.method === "item/agentMessage/delta" ||
      notification.method === "item/reasoning/summaryTextDelta"
    ) {
      const delta = readString(params, "delta");
      if (delta) {
        this.emitActivityEvent(childState, {
          stream: notification.method === "item/agentMessage/delta" ? "assistant" : "thinking",
          data: { delta },
        });
      }
      return;
    }
    if (notification.method !== "item/started" && notification.method !== "item/completed") {
      return;
    }
    const item = readItem(params.item);
    const wait = readCollaborationWait(item);
    if (wait) {
      if (notification.method === "item/started") {
        this.startWait(childState, wait);
      } else if (childState.activityWait?.itemId === wait.itemId) {
        childState.activityWait = undefined;
        observe("running");
      }
      return;
    }
    if (item?.type === "agentMessage" && notification.method === "item/completed" && item.text) {
      this.emitActivityEvent(childState, { stream: "assistant", data: { text: item.text } });
    }
    const projection = projectNormalizedToolItem({
      phase: notification.method === "item/started" ? "start" : "result",
      item,
    });
    if (projection?.event) {
      this.emitActivityEvent(childState, projection.event);
    }
  }
}
