import { stableStringify } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { z } from "zod";
import { decodeNodeInvokeParams as decodeRequest } from "../node-host/invoke-payload.js";
import { parseWorkerLaunchPlan } from "./launch-descriptor.js";
import {
  WorkerGatewayNamespace,
  workerProtocolIdentifier as identifier,
  workerProtocolObject,
} from "./protocol-record.js";
import { WorkerConnectionTimeoutsSchema } from "./worker-connection-timeouts.js";

const NODE_WORKER_SUPERVISOR_CONTROL_REQUEST_MAX_BYTES = 4 * 1024;
const NODE_WORKER_STATUS_WAIT_MAX_MS = 20_000;
const NODE_WORKER_RESULT_JSON_MAX_BYTES = 64 * 1024;
const NODE_WORKER_ERROR_TEXT_MAX_BYTES = 4 * 1024;
const NODE_WORKER_CONNECTION_FAILURE_CAUSE_MAX_BYTES = 64 * 1024;
export const NODE_WORKER_CONNECTION_FAILURE_MESSAGE_TYPE = "openclaw-worker-connection-failure-v1";

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPlanHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

const nonNegativeInteger = (label: string) =>
  z.custom<number>(isNonNegativeInteger, {
    error: `INVALID_REQUEST: ${label} must be a non-negative safe integer`,
  });
const IdentityShape = {
  launchId: identifier("launchId"),
  planHash: z.custom<string>(isPlanHash, {
    error: "INVALID_REQUEST: planHash must be 64 lowercase hexadecimal characters",
  }),
  environmentId: identifier("environmentId"),
  sessionId: identifier("sessionId"),
  ownerEpoch: nonNegativeInteger("ownerEpoch"),
  placementGeneration: nonNegativeInteger("placementGeneration"),
  runId: identifier("runId"),
};
const Identity = workerProtocolObject(IdentityShape);
const EnvironmentStop = workerProtocolObject({
  gatewayNamespace: WorkerGatewayNamespace,
  environmentId: IdentityShape.environmentId,
  sessionId: IdentityShape.sessionId,
  ownerEpoch: IdentityShape.ownerEpoch,
});
const LaunchInput = workerProtocolObject({
  connectionTimeouts: z
    .transform((value, context) => {
      const parsed = WorkerConnectionTimeoutsSchema.safeParse(value);
      if (parsed.success) {
        return parsed.data;
      }
      context.addIssue({
        code: "custom",
        message: "INVALID_REQUEST: invalid worker connection timeouts",
      });
      return z.NEVER;
    })
    .optional(),
  environmentSession: z.literal(1, {
    error: "INVALID_REQUEST: node worker environment lifetime support required",
  }),
  sessionKey: identifier("sessionKey", 1_024).optional(),
  idleRetention: z
    .literal(true, { error: "INVALID_REQUEST: idleRetention must be true" })
    .optional(),
  launchId: IdentityShape.launchId,
  gatewayNamespace: WorkerGatewayNamespace,
  expectedBundleHash: z.custom<string>(isPlanHash, {
    error: "INVALID_REQUEST: expectedBundleHash must be 64 lowercase hexadecimal characters",
  }),
  descriptor: z.transform((value, context) => {
    try {
      return parseWorkerLaunchPlan(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: "INVALID_REQUEST: invalid worker launch descriptor",
      });
      return z.NEVER;
    }
  }),
  placementGeneration: IdentityShape.placementGeneration,
});
const Lookup = workerProtocolObject({
  launchId: IdentityShape.launchId,
  waitMs: z
    .custom<number>(
      (value) =>
        isNonNegativeInteger(value) && value >= 1 && value <= NODE_WORKER_STATUS_WAIT_MAX_MS,
      { error: "INVALID_REQUEST: waitMs must be an integer between 1 and 20000" },
    )
    .optional(),
});
const Receipt = z.union([
  workerProtocolObject({ ...IdentityShape, state: z.enum(["pending", "running"]) }),
  workerProtocolObject({
    ...IdentityShape,
    state: z.literal("completed"),
    resultJson: z.custom<string>(isBoundedResultJson),
  }),
  workerProtocolObject({
    ...IdentityShape,
    state: z.enum(["failed", "interrupted", "cancelled"]),
    errorText: z.custom<string>(isBoundedErrorText),
  }),
]);
const ConnectionFailure = workerProtocolObject({
  type: z.literal(NODE_WORKER_CONNECTION_FAILURE_MESSAGE_TYPE),
  cause: z
    .string()
    .min(1)
    .refine(
      (value) => Buffer.byteLength(value, "utf8") <= NODE_WORKER_CONNECTION_FAILURE_CAUSE_MAX_BYTES,
    )
    .nullable(),
});

export type NodeWorkerLaunchInput = z.infer<typeof LaunchInput>;
export type NodeWorkerSupervisorIdentity = z.infer<typeof Identity>;
export type NodeWorkerEnvironmentStopInput = z.infer<typeof EnvironmentStop>;
export type NodeWorkerSupervisorReceipt = z.infer<typeof Receipt>;
export type NodeWorkerConnectionFailureMessage = z.infer<typeof ConnectionFailure>;

function parseRequest<T>(schema: z.ZodType<T>, value: unknown, operation: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      issue?.path.length
        ? issue.message
        : `INVALID_REQUEST: invalid node worker ${operation} request`,
    );
  }
  return parsed.data;
}

export function parseNodeWorkerLaunchInput(raw?: string | null): NodeWorkerLaunchInput {
  const input = parseRequest(LaunchInput, decodeRequest(raw), "launch");
  if (input.descriptor.assignment.turnId !== input.launchId) {
    throw new Error("INVALID_REQUEST: launchId must match descriptor assignment turnId");
  }
  if (input.descriptor.admission.handshake.bundleHash !== input.expectedBundleHash) {
    throw new Error("INVALID_REQUEST: descriptor bundle hash does not match expectedBundleHash");
  }
  if (input.sessionKey === undefined) {
    delete input.sessionKey;
  }
  return input;
}

export function parseNodeWorkerLookupInput(raw?: string | null): z.infer<typeof Lookup> {
  return parseRequest(Lookup, decodeRequest(raw), "lookup");
}

export function parseNodeWorkerCancelInput(raw?: string | null): NodeWorkerSupervisorIdentity {
  if (!raw || Buffer.byteLength(raw, "utf8") > NODE_WORKER_SUPERVISOR_CONTROL_REQUEST_MAX_BYTES) {
    throw new Error("INVALID_REQUEST: invalid node worker cancel request");
  }
  return parseRequest(Identity, decodeRequest(raw), "cancel");
}

export function parseNodeWorkerEnvironmentStopInput(
  raw?: string | null,
): NodeWorkerEnvironmentStopInput {
  if (!raw || Buffer.byteLength(raw, "utf8") > NODE_WORKER_SUPERVISOR_CONTROL_REQUEST_MAX_BYTES) {
    throw new Error("INVALID_REQUEST: invalid node worker environment stop request");
  }
  return parseRequest(EnvironmentStop, decodeRequest(raw), "environment stop");
}

export function nodeWorkerPlanHash(
  input: Pick<
    NodeWorkerLaunchInput,
    | "descriptor"
    | "expectedBundleHash"
    | "gatewayNamespace"
    | "placementGeneration"
    | "sessionKey"
    | "idleRetention"
  >,
): string {
  return sha256Hex(
    stableStringify({
      expectedBundleHash: input.expectedBundleHash,
      descriptor: input.descriptor,
      gatewayNamespace: input.gatewayNamespace,
      placementGeneration: input.placementGeneration,
      ...(input.sessionKey === undefined ? {} : { sessionKey: input.sessionKey }),
      ...(input.idleRetention ? { idleRetention: true } : {}),
    }),
  );
}

function isBoundedResultJson(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > NODE_WORKER_RESULT_JSON_MAX_BYTES
  ) {
    return false;
  }
  return safeParseJsonRecord(value) !== undefined;
}

function isBoundedErrorText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= NODE_WORKER_ERROR_TEXT_MAX_BYTES &&
    !/[\r\n]/u.test(value)
  );
}

export function parseNodeWorkerConnectionFailureMessage(
  value: unknown,
): NodeWorkerConnectionFailureMessage | null {
  return ConnectionFailure.safeParse(value).data ?? null;
}

export function parseNodeWorkerSupervisorReceipt(
  value: unknown,
): NodeWorkerSupervisorReceipt | null {
  return Receipt.safeParse(value).data ?? null;
}

export function nodeWorkerTurnMatchesIdentity(
  receipt: NodeWorkerSupervisorIdentity,
  expected: NodeWorkerSupervisorIdentity,
): boolean {
  return (
    receipt.launchId === expected.launchId &&
    receipt.planHash === expected.planHash &&
    receipt.environmentId === expected.environmentId &&
    receipt.sessionId === expected.sessionId &&
    receipt.ownerEpoch === expected.ownerEpoch &&
    receipt.placementGeneration === expected.placementGeneration &&
    receipt.runId === expected.runId
  );
}
