import { isCloudWorkerPlacementState } from "../../../packages/gateway-protocol/src/schema/session-placement-state.js";
import type { GatewaySessionRow } from "../api/types.ts";

function sessionStopCopyKey(placement: GatewaySessionRow["placement"]) {
  return placement?.state === "active" && placement.runner?.kind !== "device"
    ? "sessionsView.stopCloudWorker"
    : "sessionsView.stopWorker";
}

export type CloudWorkerStopAction = {
  method: "sessions.reclaim";
  requiredScope: "operator.write";
  blocksActiveRun: boolean;
  copyKey: ReturnType<typeof sessionStopCopyKey>;
  discardUnsavedGeneration?: number;
  target?: string;
};

export function resolveCloudWorkerStopAction(
  placement: GatewaySessionRow["placement"],
  deviceFolder?: GatewaySessionRow["deviceFolder"],
): CloudWorkerStopAction | null {
  if (
    !placement ||
    !isCloudWorkerPlacementState(placement.state) ||
    (placement.state === "failed" && placement.recoveryAction === "restart")
  ) {
    return null;
  }
  return {
    method: "sessions.reclaim",
    requiredScope: "operator.write",
    blocksActiveRun: placement.state === "active",
    copyKey: sessionStopCopyKey(placement),
    ...(placement.state === "active" && placement.runner?.kind === "device" && !deviceFolder
      ? { discardUnsavedGeneration: placement.generation }
      : {}),
    target: `${placement.generation}:${"environmentId" in placement ? placement.environmentId : ""}`,
  };
}

export function isSameCloudWorkerStopTarget(
  confirmed: CloudWorkerStopAction,
  current: GatewaySessionRow["placement"],
): boolean {
  return resolveCloudWorkerStopAction(current)?.target === confirmed.target;
}
