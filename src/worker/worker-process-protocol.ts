import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { z } from "zod";
import {
  NODE_WORKER_PROCESS_CHANGES_PROTOCOL_FEATURE,
  WORKER_TERMINAL_EVIDENCE_PROTOCOL_FEATURE,
} from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH } from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import { parseWorkerLaunchDescriptor, type WorkerLaunchPlan } from "./launch-descriptor.js";
import { hasExactOwnKeys, workerProtocolObject } from "./protocol-record.js";
import { WorkerAdmissionDeadlineResultSchema } from "./worker-connection-contract.js";
import { WORKER_CONNECTION_ENDPOINT_MAX_JSON_BYTES } from "./worker-connection-endpoint.js";
import {
  WorkerProcessObservationRequestSchema,
  WorkerProcessObservationResultSchema,
} from "./worker-process-observation.js";

export type WorkerProcessInput = ReturnType<typeof parseWorkerProcessRequest>;

export function buildWorkerProcessTurn<T extends WorkerLaunchPlan>(
  descriptor: T,
  idleRetention = false,
  canonicalWorkspace = false,
  processChanges = false,
  terminalEvidence = false,
) {
  const features = descriptor.admission.handshake.protocolFeatures;
  return {
    type: "turn" as const,
    turnId: descriptor.assignment.turnId,
    descriptor,
    ...(idleRetention ? { idleRetention: true as const } : {}),
    ...(canonicalWorkspace ? { canonicalWorkspace: true as const } : {}),
    ...(processChanges && features.includes(NODE_WORKER_PROCESS_CHANGES_PROTOCOL_FEATURE)
      ? { processChanges: true as const }
      : {}),
    ...(terminalEvidence && features.includes(WORKER_TERMINAL_EVIDENCE_PROTOCOL_FEATURE)
      ? { terminalEvidence: true as const }
      : {}),
  };
}

export function measureWorkerProcessTurnBytes(
  plan: WorkerLaunchPlan,
  idleRetention = false,
): number {
  return (
    Buffer.byteLength(
      JSON.stringify(
        buildWorkerProcessTurn(
          { ...plan, connectionEndpoint: null },
          idleRetention,
          true,
          true,
          true,
        ),
      ),
    ) -
    "null".length +
    WORKER_CONNECTION_ENDPOINT_MAX_JSON_BYTES
  );
}

export function serializeWorkerProcessInput(message: WorkerProcessInput): string {
  const json = JSON.stringify(message);
  if (Buffer.byteLength(json, "utf8") > WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES) {
    throw new Error("managed worker request exceeds the protocol payload limit");
  }
  return `${json}\n`;
}

const TranscriptResultFields = {
  transcriptLeafId: z.string().nullable(),
  transcriptNextSeq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
};
export const WORKER_TOOL_FAILURE_TEXT_MAX_LENGTH = 2_000;
const ToolFailureIdentifierSchema = z.string().min(1).max(WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH);
const ToolFailureTextSchema = z.string().min(1).max(WORKER_TOOL_FAILURE_TEXT_MAX_LENGTH);
const ToolFailureTerminalDiagnosticSchema = z.union([
  workerProtocolObject({
    kind: z.literal("process"),
    sessionId: ToolFailureIdentifierSchema,
    reason: z.union([
      workerProtocolObject({ kind: z.literal("exit"), exitCode: z.number().int() }),
      workerProtocolObject({
        kind: z.literal("signal"),
        signal: z.union([ToolFailureIdentifierSchema, z.number().int()]),
      }),
      workerProtocolObject({
        kind: z.literal("timeout"),
        timeoutKind: z.enum(["overall-timeout", "no-output-timeout"]).optional(),
      }),
    ]),
  }),
  workerProtocolObject({
    kind: z.literal("timeout"),
    timeoutMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    partialResults: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  }),
]);
/** The settled turn's unanswered tool failure, as the Gateway's shared warning reads it. */
export const WorkerToolFailureEvidenceSchema = workerProtocolObject({
  toolName: ToolFailureIdentifierSchema,
  dispatchedToolName: ToolFailureIdentifierSchema.optional(),
  executionStarted: z.boolean().optional(),
  meta: ToolFailureTextSchema.optional(),
  errorCode: ToolFailureIdentifierSchema.optional(),
  error: ToolFailureTextSchema.optional(),
  validationErrorSummary: ToolFailureTextSchema.optional(),
  terminalDiagnostic: ToolFailureTerminalDiagnosticSchema.optional(),
});
export type WorkerToolFailureEvidence = z.infer<typeof WorkerToolFailureEvidenceSchema>;
/** How a completed turn's answer relates to the provider's output limit. */
const WorkerCutoffOutcomeSchema = z.enum(["partial", "summary"]);
export type WorkerCutoffOutcome = z.infer<typeof WorkerCutoffOutcomeSchema>;
/** A failed turn the shared resolver classified as having no answer. */
const WorkerMissingAnswerSchema = z.enum(["missing", "missing-after-side-effects", "output-limit"]);
export type WorkerMissingAnswer = z.infer<typeof WorkerMissingAnswerSchema>;
/** Terminal facts a worker turn reports beside its committed transcript. */
export type WorkerTurnTerminalEvidence = {
  cutoffOutcome?: WorkerCutoffOutcome;
  toolFailure?: WorkerToolFailureEvidence;
  missingAnswer?: WorkerMissingAnswer;
};
const RuntimeResultSchema = z.union([
  WorkerAdmissionDeadlineResultSchema,
  workerProtocolObject({
    status: z.literal("fenced"),
    reason: z.enum(["credential-replaced", "owner-epoch-mismatch"]),
  }),
  workerProtocolObject({
    status: z.literal("completed"),
    ...TranscriptResultFields,
    cutoffOutcome: WorkerCutoffOutcomeSchema.optional(),
    toolFailure: WorkerToolFailureEvidenceSchema.optional(),
  }),
  workerProtocolObject({
    status: z.literal("failed"),
    reason: z.literal("turn-failed"),
    ...TranscriptResultFields,
    toolFailure: WorkerToolFailureEvidenceSchema.optional(),
    missingAnswer: WorkerMissingAnswerSchema.optional(),
  }),
  workerProtocolObject({
    status: z.literal("failed"),
    reason: z.literal("node-lost"),
    ...TranscriptResultFields,
  }),
]);
const TurnIdSchema = z
  .string()
  .refine(
    (value) => Boolean(value.trim()) && value.length <= WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH,
  );
const ProcessResultSchema = workerProtocolObject({
  type: z.literal("result"),
  turnId: TurnIdSchema,
  result: RuntimeResultSchema,
  retainWorker: z.boolean(),
  retention: z.enum(["background", "idle"]).optional(),
}).refine(
  ({ result, retainWorker, retention }) =>
    (retention === undefined || retainWorker) &&
    (!retainWorker ||
      result.status === "completed" ||
      (result.status === "failed" && result.reason === "turn-failed")),
);
const mcpCallIdentity = { turnId: TurnIdSchema, requestId: TurnIdSchema };
const McpResultSchema = z.union([
  workerProtocolObject({
    type: z.literal("mcp-result"),
    ...mcpCallIdentity,
    result: workerProtocolObject({
      content: z.array(z.unknown()),
      structuredContent: z.record(z.string(), z.unknown()).optional(),
      isError: z.boolean().optional(),
    }),
  }),
  workerProtocolObject({ type: z.literal("mcp-result"), ...mcpCallIdentity, error: z.string() }),
]);
export type WorkerMcpResult = z.infer<typeof McpResultSchema>;
const ProcessMessageSchema = z.union([
  workerProtocolObject({
    type: z.literal("mcp-call"),
    ...mcpCallIdentity,
    toolId: TurnIdSchema,
    arguments: z.record(z.string(), z.unknown()),
  }),
  workerProtocolObject({ type: z.literal("mcp-cancel"), ...mcpCallIdentity }),
  WorkerProcessObservationResultSchema,
  workerProtocolObject({ type: z.literal("processes-changed") }),
  ProcessResultSchema,
  workerProtocolObject({
    type: z.literal("idle-ready"),
    turnId: TurnIdSchema,
  }),
]);

export type WorkerRuntimeResult = z.infer<typeof RuntimeResultSchema>;
export type WorkerProcessResult = z.infer<typeof ProcessResultSchema>;
export type WorkerProcessMessage = z.infer<typeof ProcessMessageSchema>;

export function parseWorkerProcessRequest(value: unknown) {
  if (isRecord(value) && value.type === "mcp-result") {
    return McpResultSchema.parse(value);
  }
  const observation = WorkerProcessObservationRequestSchema.safeParse(value);
  if (observation.success) {
    return observation.data;
  }
  if (
    !isRecord(value) ||
    typeof value.turnId !== "string" ||
    !value.turnId.trim() ||
    value.turnId.length > WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH
  ) {
    throw new Error("invalid managed worker request");
  }
  if (value.type === "cancel" && hasExactOwnKeys(value, ["type", "turnId"])) {
    return { type: "cancel" as const, turnId: value.turnId };
  }
  if (
    value.type === "turn" &&
    hasExactOwnKeys(
      value,
      ["type", "turnId", "descriptor"],
      ["idleRetention", "canonicalWorkspace", "processChanges", "terminalEvidence"],
    ) &&
    (value.idleRetention === undefined || value.idleRetention === true) &&
    (value.canonicalWorkspace === undefined || value.canonicalWorkspace === true) &&
    (value.processChanges === undefined || value.processChanges === true) &&
    (value.terminalEvidence === undefined || value.terminalEvidence === true)
  ) {
    const descriptor = parseWorkerLaunchDescriptor(value.descriptor);
    if (descriptor.assignment.turnId !== value.turnId) {
      throw new Error("managed worker request disagrees with its assigned turn");
    }
    return buildWorkerProcessTurn(
      descriptor,
      value.idleRetention === true,
      value.canonicalWorkspace === true,
      value.processChanges === true,
      value.terminalEvidence === true,
    );
  }
  throw new Error("invalid managed worker request");
}

export function parseWorkerRuntimeResult(value: unknown): WorkerRuntimeResult | null {
  return RuntimeResultSchema.safeParse(value).data ?? null;
}

export function parseWorkerProcessMessage(value: unknown): WorkerProcessMessage | null {
  return ProcessMessageSchema.safeParse(value).data ?? null;
}
