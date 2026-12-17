import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { closedObject } from "./closed-object.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "./worker-inference.js";
import {
  LiveIntegerSchema,
  WorkerIdentifierSchema,
  checkWorkerProtocolJson,
  workerResponseSchema,
} from "./worker-protocol-primitives.js";
import { WorkerRuntimeContextFragmentsSchema } from "./worker-runtime-context.js";

/** Workers advertising this accept `worker.turn.steer` and report it on the committed user row. */
export const WORKER_TURN_STEER_PROTOCOL_FEATURE = "worker-turn-steer-v1";
export const WORKER_TURN_STEER_TIMING_PROTOCOL_FEATURE = "worker-turn-steer-timing-v1";
export const WORKER_TURN_STEER_EVENT = "worker.turn.steer";
/**
 * Both peers advertising this exchange per-input receipts: the worker reports each
 * steer as queued or refused, answers an exact-input withdraw, and reports inputs it
 * removed unused when its run stops.
 */
export const WORKER_TURN_STEER_RECEIPT_PROTOCOL_FEATURE = "worker-turn-steer-receipt-v1";
export const WORKER_TURN_STEER_NOW_EVENT = "worker.turn.steer.now";
export const WORKER_TURN_STEER_WITHDRAW_EVENT = "worker.turn.steer.withdraw";
export const WORKER_TURN_STEER_RECEIPT_METHOD = "worker.turn.steer.receipt";

const steerTarget = {
  runEpoch: LiveIntegerSchema,
  runId: WorkerIdentifierSchema,
  steerIdentity: WorkerIdentifierSchema,
};

const WorkerTurnSteerFrameSchema = closedObject({
  type: Type.Literal("event"),
  event: Type.Literal(WORKER_TURN_STEER_EVENT),
  payload: closedObject({
    ...steerTarget,
    steeringTiming: Type.Optional(Type.Literal("after-tool")),
    text: Type.String({ minLength: 1, maxLength: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES }),
    /** Model-only inbound context for this input, as the assignment's runtime context. */
    runtimeContext: Type.Optional(WorkerRuntimeContextFragmentsSchema),
  }),
});

export type WorkerTurnSteerFrame = Static<typeof WorkerTurnSteerFrameSchema>;

export function validateWorkerTurnSteerFrame(data: unknown): data is WorkerTurnSteerFrame {
  return !checkWorkerProtocolJson(data) && Value.Check(WorkerTurnSteerFrameSchema, data);
}

const WorkerTurnSteerControlFrameSchema = closedObject({
  type: Type.Literal("event"),
  event: Type.Enum([WORKER_TURN_STEER_WITHDRAW_EVENT, WORKER_TURN_STEER_NOW_EVENT]),
  payload: closedObject(steerTarget),
});

export type WorkerTurnSteerControlFrame = Static<typeof WorkerTurnSteerControlFrameSchema>;

export function validateWorkerTurnSteerControlFrame(
  data: unknown,
): data is WorkerTurnSteerControlFrame {
  return !checkWorkerProtocolJson(data) && Value.Check(WorkerTurnSteerControlFrameSchema, data);
}

/**
 * `queued`: the run's queue accepted it. `refused`: it was never queued.
 * `withdrawn`: removed from the queue unused. `not_withdrawn`: the model already took it.
 */
const WorkerTurnSteerReceiptParamsSchema = closedObject({
  ...steerTarget,
  state: Type.Enum(["queued", "refused", "withdrawn", "not_withdrawn"]),
});

export type WorkerTurnSteerReceiptParams = Static<typeof WorkerTurnSteerReceiptParamsSchema>;
export type WorkerTurnSteerReceiptState = WorkerTurnSteerReceiptParams["state"];

const WorkerTurnSteerReceiptResponseSchema = workerResponseSchema(
  closedObject({ recorded: Type.Literal(true) }),
);

export function validateWorkerTurnSteerReceiptParams(
  value: unknown,
): value is WorkerTurnSteerReceiptParams {
  return Value.Check(WorkerTurnSteerReceiptParamsSchema, value);
}

export function validateWorkerTurnSteerReceiptResponse(
  value: unknown,
): value is Static<typeof WorkerTurnSteerReceiptResponseSchema> {
  return Value.Check(WorkerTurnSteerReceiptResponseSchema, value);
}
