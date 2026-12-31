import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import type { SubagentLifecycleEndedReason } from "./subagent-lifecycle-events.js";

export type SubagentCompletionDeliveryState = {
  status: "not_required" | "pending" | "delivered";
  deliveredAt?: number;
  /** The private parent turn that consumed this result is known to have sent nothing. */
  consumedPrivately?: true;
  /** The parent won't read this result, but it stays readable in the helper's own chat. */
  discardedAt?: number;
  /** The parent's turn that was still reading the result when an older version stopped. */
  readByRunId?: string;
};

export type SwarmCollectorStatus = "done" | "failed" | "interrupted" | "killed" | "timeout";

export type SubagentRunReadRecord = {
  runId: string;
  taskRunId?: string;
  swarmRunId?: string;
  schedulerSlotId?: string;
  swarmLaunchReplayKey?: string;
  collect?: boolean;
  groupId?: string;
  swarmRequesterSessionKey?: string;
  childSessionKey: string;
  childAgentId?: string;
  controllerSessionKey?: string;
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterStorePath?: string;
  controllerStorePath?: string;
  model?: string;
  generation?: number;
  createdAt: number;
  sessionStartedAt?: number;
  accumulatedRuntimeMs?: number;
  runTimeoutSeconds?: number;
  endedReason?: SubagentLifecycleEndedReason;
  pauseReason?: "sessions_yield";
  cleanupCompletedAt?: number;
  pendingResult?: "queued";
  delivery?: SubagentCompletionDeliveryState;
  execution: {
    status: "queued" | "running" | "interrupted" | "terminal";
    startedAt?: number;
    endedAt?: number;
    outcome?: SubagentRunOutcome;
  };
  collectorCompletion?: {
    status: SwarmCollectorStatus;
  };
};
