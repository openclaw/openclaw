import { captureHarnessApprovalOrigin } from "../../agents/harness/host-requester.js";
import type { SessionPlacementTurnParams } from "../../agents/session-placement-admission.js";
import type { WorkerApprovalTurnSource } from "./worker-exec-approval-contract.js";

export function workerApprovalTurnSource(
  turn: SessionPlacementTurnParams,
): WorkerApprovalTurnSource {
  return {
    approvalOrigin: captureHarnessApprovalOrigin(turn),
    turnSourceChannel: turn.messageChannel ?? turn.messageProvider,
    turnSourceTo: turn.currentMessagingTarget ?? turn.currentChannelId,
    turnSourceAccountId: turn.agentAccountId,
    turnSourceThreadId: turn.currentThreadTs,
  };
}
