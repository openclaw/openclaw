import type {
  WorkerExecApprovalParams,
  WorkerExecApprovalResult,
} from "../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";

export type WorkerApprovalTurnSource = {
  turnSourceChannel?: string;
  turnSourceTo?: string;
  turnSourceAccountId?: string;
  turnSourceThreadId?: string | number;
};

export function workerApprovalTurnSource(
  turn: SessionPlacementTurnParams,
): WorkerApprovalTurnSource {
  return {
    turnSourceChannel: turn.messageChannel ?? turn.messageProvider,
    turnSourceTo: turn.currentMessagingTarget ?? turn.currentChannelId,
    turnSourceAccountId: turn.agentAccountId,
    turnSourceThreadId: turn.currentThreadTs,
  };
}

export type WorkerExecApprovalOwner = (
  request: WorkerExecApprovalParams,
  authority: {
    assertCurrent(): void;
    call: <T>(
      method: "exec.approval.request" | "exec.approval.waitDecision",
      params: Record<string, unknown>,
      turnSource: WorkerApprovalTurnSource | undefined,
    ) => Promise<T>;
    signal?: AbortSignal;
    environmentId: string;
  },
) => Promise<WorkerExecApprovalResult>;
