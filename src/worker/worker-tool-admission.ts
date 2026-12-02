import {
  checkWorkerProtocolJson,
  WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH,
} from "../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
  type WorkerToolAdmissionParams,
  type WorkerToolAdmissionResponseFrame,
} from "../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import type { HookContext, HookOutcome } from "../agents/agent-tools.before-tool-call.types.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isPlainObject } from "../utils.js";

const WORKER_TOOL_ADMISSION_ENVELOPE_RESERVE_BYTES = 4_096;

type WorkerToolAdmissionClient = {
  captureToolAdmissionAuthority(): () => void;
  admitToolCall(
    params: WorkerToolAdmissionParams,
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<WorkerToolAdmissionResponseFrame>;
};

function admissionFailure(
  reason: string,
  disposition: "blocked" | "failed" | "timed_out" | "cancelled",
  params: unknown,
  deniedReason:
    | "plugin-before-tool-call"
    | "plugin-approval"
    | "plugin-approval-unavailable" = "plugin-before-tool-call",
): HookOutcome {
  return {
    blocked: true,
    kind: "failure",
    deniedReason,
    disposition,
    reason,
    params,
  };
}

function prepareAdmissionParams(
  raw: unknown,
): { ok: true; params: Record<string, unknown> } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: true, params: {} };
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(raw);
  } catch {
    return { ok: false, reason: "Tool call parameters are not JSON-serializable for admission" };
  }
  if (
    Buffer.byteLength(encoded, "utf8") >
    WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES - WORKER_TOOL_ADMISSION_ENVELOPE_RESERVE_BYTES
  ) {
    return { ok: false, reason: "Tool call parameters exceed worker admission payload limit" };
  }
  const parsed: unknown = JSON.parse(encoded);
  if (!isPlainObject(parsed) || checkWorkerProtocolJson(parsed)) {
    return { ok: false, reason: "Tool call parameters exceed worker admission structure limits" };
  }
  for (const key of Object.keys(parsed)) {
    if (key.length === 0 || key.length > 256) {
      return { ok: false, reason: "Tool call parameter keys exceed worker admission limits" };
    }
  }
  return { ok: true, params: parsed };
}

function isValidWorkerId(value: string | undefined): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= WORKER_PROTOCOL_MAX_IDENTIFIER_LENGTH &&
    /^\S(?:.*\S)?$/.test(value)
  );
}

export function createWorkerToolAdmission(
  connection: WorkerToolAdmissionClient,
  options: {
    runId: string;
    toolNames?: readonly string[];
  },
): NonNullable<HookContext["admitToolCall"]> {
  const scopedToolNames =
    options.toolNames && options.toolNames.length > 0 ? new Set(options.toolNames) : undefined;
  return async (request): Promise<HookOutcome> => {
    if (scopedToolNames && !scopedToolNames.has(request.toolName)) {
      return { blocked: false, params: request.params };
    }
    if (request.signal?.aborted) {
      return admissionFailure(
        "Tool call cancelled before Gateway admission",
        "cancelled",
        request.params,
      );
    }
    if (!isValidWorkerId(request.toolCallId)) {
      return admissionFailure(
        "Tool call is missing a valid toolCallId for Gateway admission",
        "blocked",
        request.params,
      );
    }
    const prepared = prepareAdmissionParams(request.params);
    if (!prepared.ok) {
      return admissionFailure(prepared.reason, "blocked", request.params);
    }
    try {
      const assertAuthority = connection.captureToolAdmissionAuthority();
      const response = await connection.admitToolCall(
        {
          runId: options.runId,
          toolName: request.toolName,
          toolCallId: request.toolCallId,
          ...(isValidWorkerId(request.attemptId) ? { attemptId: request.attemptId } : {}),
          params: prepared.params,
        },
        { signal: request.signal },
      );
      if (request.signal?.aborted) {
        return admissionFailure(
          "Tool call cancelled during Gateway admission",
          "cancelled",
          request.params,
        );
      }
      assertAuthority();
      if (!response.ok) {
        return admissionFailure(
          response.error.message || "Gateway rejected worker tool admission",
          "failed",
          request.params,
        );
      }
      const { payload } = response;
      if (payload.outcome === "veto") {
        return {
          blocked: true,
          kind: "veto",
          deniedReason: payload.deniedReason ?? "plugin-before-tool-call",
          reason: payload.reason,
          params: request.params,
        };
      }
      if (payload.outcome === "failure") {
        return admissionFailure(
          payload.reason,
          payload.disposition,
          request.params,
          payload.deniedReason ?? "plugin-before-tool-call",
        );
      }
      return {
        blocked: false,
        params: payload.params ?? request.params,
      };
    } catch (error) {
      const reason = formatErrorMessage(error);
      const disposition = request.signal?.aborted
        ? "cancelled"
        : /timed out/i.test(reason)
          ? "timed_out"
          : "failed";
      return admissionFailure(
        reason || "Worker tool admission failed",
        disposition,
        request.params,
      );
    }
  };
}
