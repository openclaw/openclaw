import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { closedObject } from "./closed-object.js";
import {
  LiveIntegerSchema,
  LiveSequenceSchema,
  workerResponseSchema,
} from "./worker-protocol-primitives.js";

export const WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE = "worker-model-observation-v1";
export const WORKER_MODEL_OBSERVATION_METHOD = "worker.model.observe";
export const WORKER_MODEL_OBSERVATION_MAX_PENDING = 8;
export const WORKER_MODEL_OBSERVATION_MAX_BYTES = 512;

// Neither the turn identity nor any free-form provider data belongs on this RPC.
const common = {
  runEpoch: LiveIntegerSchema,
  occurredAtMs: Type.Integer({ minimum: 0, maximum: 8_640_000_000_000_000 }),
  modelCallId: Type.String({
    minLength: 36,
    maxLength: 36,
    pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
  }),
};
const attempt = {
  ...common,
  stage: Type.Literal("attempt"),
  attempt: LiveSequenceSchema,
};
const modelObservation = Type.Union([
  closedObject({ ...common, stage: Type.Enum(["started", "succeeded", "failed", "cancelled"]) }),
  closedObject({ ...attempt, httpStatus: Type.Integer({ minimum: 100, maximum: 599 }) }),
  closedObject({ ...attempt, transportError: Type.Literal(true) }),
]);
const modelObservationResponse = workerResponseSchema(
  closedObject({ recorded: Type.Literal(true) }),
);

export type WorkerModelObservation = Static<typeof modelObservation>;
type WithoutTransportFields<T> = T extends unknown ? Omit<T, "runEpoch" | "occurredAtMs"> : never;
export type WorkerModelEvent = WithoutTransportFields<WorkerModelObservation>;
export type WorkerModelObserver = (event: WorkerModelEvent) => void;

export function validateWorkerModelObservation(value: unknown): value is WorkerModelObservation {
  return Value.Check(modelObservation, value);
}

export function validateWorkerModelObservationResponse(
  value: unknown,
): value is Static<typeof modelObservationResponse> {
  return Value.Check(modelObservationResponse, value);
}
