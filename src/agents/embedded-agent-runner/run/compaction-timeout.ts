import type { AgentMessage } from "../../runtime/index.js";

export function shouldFlagCompactionTimeout(signal: {
  isTimeout: boolean;
  isCompactionPendingOrRetrying: boolean;
  isCompactionInFlight: boolean;
}): boolean {
  return signal.isTimeout && (signal.isCompactionPendingOrRetrying || signal.isCompactionInFlight);
}

export function resolveRunTimeoutDuringCompaction(params: {
  isCompactionPendingOrRetrying: boolean;
  isCompactionInFlight: boolean;
  graceAlreadyUsed: boolean;
}): "extend" | "abort" {
  if (!params.isCompactionPendingOrRetrying && !params.isCompactionInFlight) {
    return "abort";
  }
  return params.graceAlreadyUsed ? "abort" : "extend";
}

type SnapshotSelection = {
  messagesSnapshot: AgentMessage[];
  sessionIdUsed: string;
  source: "pre-compaction" | "current";
};

const CONTINUABLE_MESSAGE_ROLES = new Set([
  "user",
  "toolResult",
  "branchSummary",
  "compactionSummary",
  "custom",
  "bashExecution",
]);

export function canContinueFromMessage(message: AgentMessage | undefined): boolean {
  if (!message || ("excludeFromContext" in message && message.excludeFromContext === true)) {
    return false;
  }
  return CONTINUABLE_MESSAGE_ROLES.has(message.role);
}

export function trimToContinuableTail(messages: AgentMessage[]): AgentMessage[] | null {
  const end = messages.findLastIndex(canContinueFromMessage) + 1;
  return end > 0 ? messages.slice(0, end) : null;
}

export function selectCompactionTimeoutSnapshot(params: {
  timedOutDuringCompaction: boolean;
  preCompactionSnapshot: AgentMessage[] | null;
  preCompactionSessionId: string;
  currentSnapshot: AgentMessage[];
  currentSessionId: string;
}): SnapshotSelection {
  if (params.timedOutDuringCompaction && params.preCompactionSnapshot) {
    const continuablePreCompactionSnapshot = trimToContinuableTail(params.preCompactionSnapshot);
    if (continuablePreCompactionSnapshot) {
      return {
        messagesSnapshot: continuablePreCompactionSnapshot,
        sessionIdUsed: params.preCompactionSessionId,
        source: "pre-compaction",
      };
    }
  }

  return {
    messagesSnapshot: params.timedOutDuringCompaction
      ? (trimToContinuableTail(params.currentSnapshot) ?? [])
      : params.currentSnapshot,
    sessionIdUsed: params.currentSessionId,
    source: "current",
  };
}
