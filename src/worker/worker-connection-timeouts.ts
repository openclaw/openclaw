import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { z } from "zod";
import { MAX_SAFE_TIMEOUT_DELAY_MS } from "../../packages/gateway-client/src/timeouts.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { execApprovalTransportTimeoutMs } from "../infra/exec-approvals-core.js";
import { WORKER_TOOL_ADMISSION_TIMEOUT_MS } from "../infra/plugin-approvals.js";
import { workerProtocolObject } from "./protocol-record.js";

export const WORKER_ADMISSION_DEADLINE_MS = 120_000;
const ConfiguredDelay = z.number().int().min(1).max(MAX_TIMER_TIMEOUT_MS);
export const WorkerConnectionTimeoutsSchema = workerProtocolObject({
  requestTimeoutMs: ConfiguredDelay,
  admissionDeadlineMs: ConfiguredDelay,
  toolAdmissionTimeoutMs: ConfiguredDelay,
  execApprovalTimeoutMs: z.number().int().min(1).max(MAX_SAFE_TIMEOUT_DELAY_MS),
});
export type WorkerConnectionTimeouts = z.infer<typeof WorkerConnectionTimeoutsSchema>;

export function readWorkerConnectionTimeouts(): WorkerConnectionTimeouts {
  return {
    requestTimeoutMs: resolveTimeoutMs("worker.worker-connection.request", 30_000),
    admissionDeadlineMs: resolveTimeoutMs(
      "worker.worker-connection-contract.worker-admission-deadline",
      WORKER_ADMISSION_DEADLINE_MS,
    ),
    toolAdmissionTimeoutMs: resolveTimeoutMs(
      "approvals.worker-tool-admission",
      WORKER_TOOL_ADMISSION_TIMEOUT_MS,
    ),
    execApprovalTimeoutMs: execApprovalTransportTimeoutMs(),
  };
}
