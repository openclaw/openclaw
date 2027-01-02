import type { WorkerModelObservation } from "../../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import { getAdmittedWorkerTurnModelObserver } from "./placement-turn-claim-events.js";

const UNAVAILABLE = { ok: false, reason: "gateway-unavailable" } as const;

export function createWorkerModelObservationRpc(
  validate: (
    identity: WorkerConnectionIdentity,
    runEpoch: number,
    kind: { kind: "inference" },
  ) => { ok: boolean },
) {
  return async (identity: WorkerConnectionIdentity, request: WorkerModelObservation) => {
    if (!validate(identity, request.runEpoch, { kind: "inference" }).ok) {
      return UNAVAILABLE;
    }
    try {
      const owner = getAdmittedWorkerTurnModelObserver(identity, request.stage);
      if (!owner) {
        return UNAVAILABLE;
      }
      owner(request);
      return { ok: true as const, result: { recorded: true as const } };
    } catch {
      return UNAVAILABLE;
    }
  };
}
