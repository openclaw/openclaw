import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import type { WorkerApprovalTurnSource } from "./worker-exec-approval-contract.js";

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
