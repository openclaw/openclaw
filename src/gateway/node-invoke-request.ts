import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { captureNodeInvokeTraceparent } from "../infra/diagnostic-trace-propagation.js";
import {
  NODE_MCP_TOOL_CALL_TIMEOUT_MS,
  NODE_MCP_TOOLS_CALL_COMMAND,
} from "../infra/node-commands.js";

const MAX_TRACED_NODE_FRAME_BYTES = 16 * 1024 * 1024;

export function buildNodeInvokeRequest(params: {
  id: string;
  nodeId: string;
  command: string;
  params?: unknown;
  timeoutMs: number;
  idempotencyKey?: string;
  sessionKey?: string;
}) {
  return {
    id: params.id,
    nodeId: params.nodeId,
    command: params.command,
    paramsJSON: params.params === undefined ? null : JSON.stringify(params.params),
    timeoutMs: params.timeoutMs,
    idempotencyKey: params.idempotencyKey,
    sessionKey: normalizeOptionalString(params.sessionKey),
  };
}

export function prepareNodeInvokeRequest(params: Parameters<typeof buildNodeInvokeRequest>[0]) {
  const hasMcpQuestionGrant =
    params.command === NODE_MCP_TOOLS_CALL_COMMAND &&
    isRecord(params.params) &&
    typeof params.params.elicitationId === "string";
  return {
    payload: buildNodeInvokeRequest(params),
    workTimeoutLimit: hasMcpQuestionGrant ? NODE_MCP_TOOL_CALL_TIMEOUT_MS : Infinity,
  };
}

export function serializeNodeEvent(event: string, payload: unknown): string {
  const traceparent = event === "node.invoke.request" ? captureNodeInvokeTraceparent() : undefined;
  if (traceparent && isRecord(payload)) {
    const traced = JSON.stringify({ type: "event", event, payload: { ...payload, traceparent } });
    if (Buffer.byteLength(traced) <= MAX_TRACED_NODE_FRAME_BYTES) {
      return traced;
    }
  }
  return JSON.stringify({ type: "event", event, payload });
}
