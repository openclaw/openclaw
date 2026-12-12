import { isDeepStrictEqual } from "node:util";
import { Value } from "typebox/value";
import {
  checkWorkerProtocolJson,
  WorkerIdentifierSchema,
  WorkerProviderIdSchema,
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
    options?: { signal?: AbortSignal },
  ): Promise<WorkerToolAdmissionResponseFrame>;
};

const fail = (
  reason: string,
  disposition: "blocked" | "failed" | "timed_out" | "cancelled",
  params: unknown,
  deniedReason:
    | "plugin-before-tool-call"
    | "plugin-approval"
    | "plugin-approval-unavailable" = "plugin-before-tool-call",
): HookOutcome => ({ blocked: true, kind: "failure", deniedReason, disposition, reason, params });

function prepareAdmissionParams(
  raw: unknown,
): { ok: true; params: Record<string, unknown> } | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "Tool call parameters must be an object for Gateway admission" };
  }
  if (checkWorkerProtocolJson(raw)) {
    return { ok: false, reason: "Tool call parameters exceed worker admission structure limits" };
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
  const snapshot: unknown = JSON.parse(encoded);
  if (!isPlainObject(snapshot) || !isDeepStrictEqual(raw, snapshot)) {
    return { ok: false, reason: "Tool call parameters change during JSON serialization" };
  }
  return { ok: true, params: snapshot };
}

export function createWorkerToolAdmission(
  connection: WorkerToolAdmissionClient,
  options: { runId: string; toolNames?: readonly string[] },
): NonNullable<HookContext["admitToolCall"]> {
  const scoped = options.toolNames?.length ? new Set(options.toolNames) : undefined;
  return async (request): Promise<HookOutcome> => {
    if (scoped && !scoped.has(request.toolName)) {
      return { blocked: false, params: request.params };
    }
    if (request.signal?.aborted) {
      return fail("Tool call cancelled before Gateway admission", "cancelled", request.params);
    }
    if (!Value.Check(WorkerProviderIdSchema, request.toolCallId)) {
      return fail(
        "Tool call is missing a valid toolCallId for Gateway admission",
        "blocked",
        request.params,
      );
    }
    const prepared = prepareAdmissionParams(request.params);
    if (!prepared.ok) {
      return fail(prepared.reason, "blocked", request.params);
    }
    try {
      const assertAuthority = connection.captureToolAdmissionAuthority();
      const response = await connection.admitToolCall(
        {
          runId: options.runId,
          toolName: request.toolName,
          toolCallId: request.toolCallId,
          ...(Value.Check(WorkerIdentifierSchema, request.attemptId)
            ? { attemptId: request.attemptId }
            : {}),
          params: prepared.params,
        },
        { signal: request.signal },
      );
      if (request.signal?.aborted) {
        return fail("Tool call cancelled during Gateway admission", "cancelled", request.params);
      }
      assertAuthority();
      if (!response.ok) {
        return fail(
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
        return fail(payload.reason, payload.disposition, request.params, payload.deniedReason);
      }
      // Only reuse the prepared object if it still matches what the Gateway received.
      if (
        !payload.params &&
        (!isDeepStrictEqual(request.params, prepared.params) ||
          JSON.stringify(request.params) !== JSON.stringify(prepared.params))
      ) {
        return fail(
          "Tool call parameters changed during Gateway admission",
          "blocked",
          request.params,
        );
      }
      return {
        blocked: false,
        params: payload.params ?? request.params,
        assertAdmissionCurrent: assertAuthority,
      };
    } catch (error) {
      const reason = formatErrorMessage(error);
      const disposition = request.signal?.aborted
        ? "cancelled"
        : /timed out/i.test(reason)
          ? "timed_out"
          : "failed";
      return fail(reason || "Worker tool admission failed", disposition, request.params);
    }
  };
}
