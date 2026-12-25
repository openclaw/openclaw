import type { WorkerLiveEventParams } from "../../../packages/gateway-protocol/src/schema/worker-admission.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { activeSessionOperations } from "../../sessions/session-controller.state.js";
import type { SessionWatchdogWait } from "../../sessions/session-controller.watchdog.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import { sameWorkerSessionTurnClaim } from "./placement-record.js";
import type { WorkerSessionTurnClaim } from "./placement-store.js";
import { assertWorkerTurnLiveEventInputAdmitted } from "./placement-turn-claim-events.js";
import type { WorkerTurnSteering } from "./worker-turn-steering.js";

export type WorkerTurnLiveEventOwner = {
  beginApprovalWait: (
    deadlineAtMs: number,
    isPending: () => boolean,
  ) => SessionWatchdogWait | undefined;
  record: (event: WorkerLiveEventParams["event"]) => void;
  isCancelled: () => boolean;
  isCancelledFinishing: (request: WorkerLiveEventParams) => boolean;
};

type WorkerRunOwner = WorkerTurnLiveEventOwner & {
  claim: WorkerSessionTurnClaim;
  steering: WorkerTurnSteering;
};

const activeOwners = new WeakMap<ReplyOperation, WorkerRunOwner>();

export const isWorkerTerminalLiveEvent = (request: WorkerLiveEventParams): boolean =>
  request.event.kind === "lifecycle" &&
  (request.event.payload.phase === "finishing" ||
    request.event.payload.phase === "end" ||
    (request.event.payload.phase === "error" &&
      (request.event.payload.aborted === true ||
        request.event.payload.fallbackExhaustedFailure === true)));

export function prepareWorkerTurnAdmittedLiveEvent(
  identity: WorkerConnectionIdentity,
  request: WorkerLiveEventParams,
): WorkerLiveEventParams {
  try {
    assertWorkerTurnLiveEventInputAdmitted(identity);
    return request;
  } catch (error) {
    if (request.event.kind !== "lifecycle" || request.event.payload.phase !== "finishing") {
      throw error;
    }
    return {
      ...request,
      event: {
        kind: "lifecycle",
        payload: { phase: "finishing", endedAt: request.event.payload.endedAt, aborted: true },
      },
    };
  }
}

export function captureWorkerTurnLiveEventOwner(
  identity: Pick<WorkerConnectionIdentity, "sessionId" | "turnClaim">,
): WorkerTurnLiveEventOwner | undefined {
  return captureWorkerRunOwner(identity);
}

/** Steering for the admitted worker turn; absent once its run owner closes. */
export function captureWorkerTurnSteering(
  identity: Pick<WorkerConnectionIdentity, "sessionId" | "turnClaim">,
): WorkerTurnSteering | undefined {
  return captureWorkerRunOwner(identity)?.steering;
}

function captureWorkerRunOwner(
  identity: Pick<WorkerConnectionIdentity, "sessionId" | "turnClaim">,
): WorkerRunOwner | undefined {
  const claim = identity.turnClaim;
  if (!claim || claim.owner.kind !== "worker" || identity.sessionId !== claim.sessionId) {
    return undefined;
  }
  let owner: WorkerRunOwner | undefined;
  for (const operation of activeSessionOperations()) {
    const candidate = activeOwners.get(operation);
    if (!candidate || !sameWorkerSessionTurnClaim(candidate.claim, claim)) {
      continue;
    }
    if (owner) {
      return undefined;
    }
    owner = candidate;
  }
  return owner;
}
