import type { LimitFunction } from "p-limit";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { SessionControllerInput } from "../../../sessions/session-controller.contracts.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import type { captureSubagentCommands } from "./subagent-control-commands.js";
import type { SubagentKillSession } from "./subagent-control-session.js";
import type { SubagentRetirementBatch } from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type KillScope = {
  limitClaim: LimitFunction;
  limitSettlement: LimitFunction;
  cancellationControl: SubagentCancellationControl;
  refresh: () => Promise<number>;
  sealRootSelection: () => void;
  stateContext: OpenClawStateWorkerContext;
};

export type SubagentKillInputSnapshot = {
  input: SessionControllerInput;
  source: SessionControllerInput["source"];
  target: SessionControllerInput["target"];
  mailbox: SessionControllerInput["mailbox"];
};

export type ResolvedSubagentController = {
  controllerSessionKey: string;
  controllerAgentId?: string;
  callerSessionKey: string;
  callerIsSubagent: boolean;
  controlScope: "children" | "none";
};

type SubagentCancellationControl = {
  assertCurrent: () => void;
  prepareRead?: () => Promise<void> | undefined;
};

export const SUBAGENT_KILL_TASK_ERROR = "Subagent run killed.";
type SubagentTerminalState = {
  status: "succeeded" | "failed" | "timed_out" | "cancelled";
  endedAt: number;
  error?: string;
};
export type SubagentKillTargetState =
  | { state: "finalizing" }
  | { state: "terminal"; task: SubagentTerminalState };

export type SubagentAdminKillResult =
  | { found: false; killed: false }
  | {
      found: true;
      killed: boolean;
      continuationRetired?: true;
      runId: string;
      sessionKey: string;
      cascadeKilled: number;
      cascadeLabels?: string[];
      targetState?: SubagentKillTargetState;
      reason?: SubagentRunKillResult["reason"];
      error?: string;
    };
export type SubagentAdminKillParams = {
  cfg: OpenClawConfig;
  sessionKey: string;
  agentId?: string;
  expectedRunId?: string;
  expectedTaskRunId?: string;
  expectedGeneration?: number;
  expectedOwnerKey?: string;
  suppressTaskDelivery?: boolean;
  onResult?: (result: SubagentAdminKillResult) => undefined;
};

export type SubagentRunKillResult = {
  killed: boolean;
  continuationRetired?: true;
  cleanupPending?: true;
  reason?: "no_controller_record";
  superseded?: boolean;
  declined?: true;
  targetState?: SubagentKillTargetState;
  error?: string;
  completedCleanupError?: string;
};

export type SubagentRunKillParams = Pick<KillScope, "limitClaim" | "limitSettlement"> & {
  retirementBatch?: SubagentRetirementBatch;
  entry: SubagentRunRecord;
  session: SubagentKillSession;
  stateContext: OpenClawStateWorkerContext;
  cancellationControl: SubagentCancellationControl;
  suppressTaskDelivery?: boolean;
  keepUndeliveredResults?: boolean;
  onCancelled?: (entry: SubagentRunRecord) => void;
  onInterrupted?: () => void;
  exactRunSelection?: boolean;
  commands?: ReturnType<typeof captureSubagentCommands>;
  beforeSessionKill?: () => boolean | Promise<boolean>;
  requiredSessionId?: string;
  isCurrent: (entry: SubagentRunRecord, requirePreparedSession?: boolean) => boolean;
  withdrawQueuedReservation: () => void;
  refreshDescendants: () => Promise<number>;
};
