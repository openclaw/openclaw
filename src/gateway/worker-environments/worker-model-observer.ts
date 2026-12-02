import { channel } from "node:diagnostics_channel";
import type { WorkerModelObservation } from "../../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import {
  assertWorkerTurnInputAdmitted,
  getWorkerTurnModelObserver,
} from "./placement-turn-claim-events.js";

const workerModelChannel = channel("openclaw.worker.model");
const MAX_MODEL_OBSERVATION_PAST_SKEW_MS = 300_000;
const MAX_MODEL_OBSERVATION_FUTURE_SKEW_MS = 60_000;
const UNAVAILABLE = { ok: false, reason: "gateway-unavailable" } as const;

/** Bind the host's turn identity before dispatch. Workers supply only observation fields. */
export function createWorkerModelObserver(target: {
  sessionId: string;
  runId: string;
  provider: string;
  model: string;
}) {
  if (!workerModelChannel.hasSubscribers) {
    return undefined;
  }
  return ({ runEpoch: _epoch, ...event }: WorkerModelObservation) => {
    if (!workerModelChannel.hasSubscribers) {
      return;
    }
    const now = Date.now();
    const occurredAtMs =
      event.occurredAtMs < now - MAX_MODEL_OBSERVATION_PAST_SKEW_MS ||
      event.occurredAtMs > now + MAX_MODEL_OBSERVATION_FUTURE_SKEW_MS
        ? now
        : event.occurredAtMs;
    workerModelChannel.publish({ ...event, occurredAtMs, ...target });
  };
}

export function createWorkerModelObservationRpc(
  validate: (
    identity: WorkerConnectionIdentity,
    runEpoch: number,
    kind: { kind: "inference" },
  ) => { ok: boolean },
) {
  return async (identity: WorkerConnectionIdentity, request: WorkerModelObservation) => {
    const owner = getWorkerTurnModelObserver(identity);
    if (!owner || !validate(identity, request.runEpoch, { kind: "inference" }).ok) {
      return UNAVAILABLE;
    }
    try {
      assertWorkerTurnInputAdmitted(identity);
      owner(request);
      return { ok: true as const, result: { recorded: true as const } };
    } catch {
      // An expired or unavailable observation must not interrupt the chat socket.
      return UNAVAILABLE;
    }
  };
}
