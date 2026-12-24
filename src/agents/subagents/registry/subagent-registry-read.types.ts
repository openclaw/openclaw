import type { DeliveryContext } from "../../../utils/delivery-context.types.js";
import type { AgentRunTerminalReplySnapshot } from "../../agent-run-terminal-reply.types.js";
import type { SpawnSubagentMode } from "../spawn/subagent-spawn.types.js";
import type { SubagentRunOutcome } from "../subagent-run-outcome.types.js";
import type { SubagentLifecycleEndedReason } from "./subagent-lifecycle-events.js";

export type PendingFinalDeliveryPayload = {
  requesterSessionKey: string;
  requesterAgentId?: string;
  requesterOrigin?: DeliveryContext;
  requesterDisplayKey: string;
  childSessionKey: string;
  childAgentId?: string;
  childRunId: string;
  task: string;
  label?: string;
  startedAt?: number;
  endedAt?: number;
  outcome?: SubagentRunOutcome;
  expectsCompletionMessage?: boolean;
  completionTarget?: "parent";
  completionRequesterSessionId?: string;
  spawnMode?: SpawnSubagentMode;
  wakeOnDescendantSettle?: boolean;
  terminalReply?: AgentRunTerminalReplySnapshot;
};

type SubagentDeliveryDisposition = "delivered" | "session_queued";

export type SubagentCompletionDeliveryState = {
  status:
    | "not_required"
    | "pending"
    | "in_progress"
    | "delivered"
    | "failed"
    | "suspended"
    | "discarded";
  payload?: PendingFinalDeliveryPayload;
  createdAt?: number;
  enqueuedAt?: number;
  deliveredAt?: number;
  announcedAt?: number;
  requesterDelivery?: (
    | { state: "waiting"; runId?: string }
    | { state: "consumed"; runId: string }
  ) & {
    at?: number;
    blockingRunId?: string;
  };
  requesterVisibleFinal?: { requesterTurnRunId: string; batchRunIds: string[] };
  lastAttemptAt?: number;
  attemptCount?: number;
  lastError?: string | null;
  disposition?: SubagentDeliveryDisposition;
  generation?: number;
  queueId?: string;
  windowStartedAt?: number;
  deadlineAt?: number;
  nextAttemptAt?: number;
  suspendedAt?: number;
  suspendedReason?: "expiry" | "permanent_failure";
  dismissedAt?: number;
  discardedAt?: number;
  discardReason?: "expired" | "task-missing";
  discardedPayloadSummary?: {
    requesterSessionKey?: string;
    childSessionKey?: string;
    childRunId?: string;
    endedAt?: number;
    status?: string;
    lastError?: string | null;
  };
  lastDropReason?:
    | "queue_cap"
    | "parent_run_ended"
    | "sink_unavailable"
    | "steer_dropped"
    | "message_tool_delivery_missing"
    | "visible_reply_missing"
    | "dedupe"
    | "waiting_for_requester_turn";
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
  /** Validated child-session owner captured at spawn; never supplied by the model. */
  agentId?: string;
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
  pendingResult?: "queued" | "stalled" | "unconfirmed";
  delivery?: SubagentCompletionDeliveryState;
  /**
   * Continuation: after a Gateway restart ended this delegate, activation found its child session
   * entry, and so its spawn lineage, missing. Its one outcome says so; `unresolved` records why
   * no requester binding survived, and then nothing is delivered.
   */
  continuationLineageMissing?: {
    recordedAt: number;
    unresolved?: "requester-agent-unresolved" | "requester-session-missing";
  };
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
