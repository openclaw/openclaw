import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { closedObject } from "./closed-object.js";
import {
  WorkerFrameIdSchema,
  WorkerIdentifierSchema,
  WorkerProviderIdSchema,
  checkWorkerProtocolJson,
  workerResponseSchema,
} from "./worker-protocol-primitives.js";

export const WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE = "worker-tool-admission-v1";
export const WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE =
  "worker-tool-admission-interactive-v1";
export const WORKER_TOOL_ADMISSION_METHOD = "worker.tool.admit";
export const WORKER_TOOL_ADMISSION_CANCEL_METHOD = "worker.tool.admit.cancel";
export const WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES = 4 * 1024 * 1024;

const WorkerToolAdmissionObjectSchema = Type.Record(
  Type.String({ minLength: 1, maxLength: 256 }),
  Type.Unknown(),
);

const WorkerToolAdmissionDeniedReasonSchema = Type.Enum([
  "plugin-before-tool-call",
  "plugin-approval",
  "plugin-approval-unavailable",
]);

const WorkerToolAdmissionFailureDispositionSchema = Type.Enum([
  "blocked",
  "failed",
  "timed_out",
  "cancelled",
]);

export const WORKER_PROTOCOL_MAX_TOOL_ADMISSION_REASON_LENGTH = 4_096;
const WorkerToolAdmissionReasonSchema = Type.String({
  minLength: 1,
  maxLength: WORKER_PROTOCOL_MAX_TOOL_ADMISSION_REASON_LENGTH,
});

const WorkerToolAdmissionParamsSchema = closedObject({
  runId: WorkerIdentifierSchema,
  toolName: WorkerIdentifierSchema,
  toolCallId: WorkerProviderIdSchema,
  attemptId: Type.Optional(WorkerIdentifierSchema),
  params: Type.Optional(WorkerToolAdmissionObjectSchema),
});

const CancelParams = closedObject({ requestId: WorkerFrameIdSchema });
export type WorkerToolAdmissionCancelParams = Static<typeof CancelParams>;

export function validateWorkerToolAdmissionCancelParams(
  data: unknown,
): data is WorkerToolAdmissionCancelParams {
  return Value.Check(CancelParams, data);
}

const WorkerToolAdmissionResultSchema = Type.Union([
  closedObject({
    outcome: Type.Literal("allow"),
    params: Type.Optional(WorkerToolAdmissionObjectSchema),
  }),
  closedObject({
    outcome: Type.Literal("veto"),
    reason: WorkerToolAdmissionReasonSchema,
    deniedReason: Type.Optional(WorkerToolAdmissionDeniedReasonSchema),
  }),
  closedObject({
    outcome: Type.Literal("failure"),
    reason: WorkerToolAdmissionReasonSchema,
    deniedReason: Type.Optional(WorkerToolAdmissionDeniedReasonSchema),
    disposition: WorkerToolAdmissionFailureDispositionSchema,
  }),
]);

export const WorkerToolAdmissionResponseFrameSchema = workerResponseSchema(
  WorkerToolAdmissionResultSchema,
);

export type WorkerToolAdmissionParams = Static<typeof WorkerToolAdmissionParamsSchema>;
export type WorkerToolAdmissionResult = Static<typeof WorkerToolAdmissionResultSchema>;
export type WorkerToolAdmissionResponseFrame = Static<
  typeof WorkerToolAdmissionResponseFrameSchema
>;

export function validateWorkerToolAdmissionParams(
  data: unknown,
): data is WorkerToolAdmissionParams {
  return !checkWorkerProtocolJson(data) && Value.Check(WorkerToolAdmissionParamsSchema, data);
}
