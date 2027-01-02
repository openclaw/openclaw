import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString as readString } from "@openclaw/normalization-core/string-coerce";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import type { NodePermissionRequest } from "../../packages/gateway-protocol/src/node-permissions.js";
import type { OperatorScope } from "../gateway/operator-scopes.js";
import { APPROVAL_READ_FAILED_PREFIX } from "../node-host/invoke-system-run-denied.js";
import { renderExecUpdateText } from "./bash-tools.exec-output.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import type { runSshMachineCommand } from "./bash-tools.exec-ssh.js";
import { readNodePermissionError } from "./node-permission-error.js";
import type { AgentToolResult } from "./runtime/index.js";
import { SshMachineCredentialError } from "./ssh-machine-credentials.js";
import { callGatewayTool } from "./tools/gateway.js";

type NodeInvokeFailure =
  | {
      reason: "permission-missing";
      retrySafe: false;
      code: "PERMISSION_MISSING";
      message: string;
      permissionMissing: NodePermissionRequest;
      nodeCommandDispatched?: boolean;
      requestSent?: boolean;
    }
  | {
      reason: "policy-denied" | "approval-read-failed";
      retrySafe: false;
      code: "SYSTEM_RUN_DENIED";
      message: string;
      nodeCommandDispatched?: boolean;
      requestSent?: boolean;
    }
  | {
      reason: "not-dispatched";
      retrySafe: true;
      code: "NOT_CONNECTED";
      message: string;
      nodeCommandDispatched: false;
      requestSent?: boolean;
    }
  | {
      reason: "outcome-unknown";
      retrySafe: false;
      code?: string;
      message: string;
      nodeCommandDispatched?: boolean;
      requestSent?: boolean;
    };

function classifyNodeInvokeFailure(error: unknown, invoke: unknown): NodeInvokeFailure {
  const errorRecord = asNullableRecord(error);
  const details = asNullableRecord(errorRecord?.details);
  const nodeError = asNullableRecord(details?.nodeError);
  const code = readString(nodeError?.code);
  const message =
    readString(nodeError?.message) ??
    (error instanceof Error ? error.message : readString(error)) ??
    "node invoke failed";
  const nodeCommandDispatched =
    typeof details?.nodeCommandDispatched === "boolean" ? details.nodeCommandDispatched : undefined;
  const requestSent =
    typeof errorRecord?.requestSent === "boolean" ? errorRecord.requestSent : undefined;
  if (
    isGatewayProtocolResponseError(error) &&
    error.gatewayCode === "INVALID_REQUEST" &&
    error.responsePayload == null &&
    details &&
    details.nodeError === undefined &&
    details.runId === undefined &&
    (details.nodeCommandDispatched === undefined || details.nodeCommandDispatched === false)
  ) {
    const nodeRefusal = details.code === "NODE_ALLOWLIST_REQUIRED";
    const relayRefusal =
      details.code === "INVALID_APPROVAL_SOURCE" &&
      error.message === "approval source invalid" &&
      asNullableRecord(asNullableRecord(invoke)?.params)?.approvalSource ===
        "ask-fallback-allowlist";
    if (nodeRefusal || relayRefusal) {
      return {
        reason: "policy-denied",
        retrySafe: false,
        code: "SYSTEM_RUN_DENIED",
        nodeCommandDispatched: false,
        message: nodeRefusal
          ? "Update the node to enforce the caller's allowlist, then prepare the command again."
          : "Update the Gateway to enforce the caller's allowlist after an approval timeout, then prepare the command again.",
      };
    }
  }
  const permissionMissing = readNodePermissionError(error);
  if (code === "PERMISSION_MISSING" && permissionMissing) {
    return {
      reason: "permission-missing",
      retrySafe: false,
      code,
      message: error instanceof Error ? error.message : message,
      permissionMissing,
      nodeCommandDispatched,
      requestSent,
    };
  }

  if (code === "SYSTEM_RUN_DENIED" && message.startsWith(APPROVAL_READ_FAILED_PREFIX)) {
    return {
      reason: "approval-read-failed",
      retrySafe: false,
      code,
      message: message.slice(APPROVAL_READ_FAILED_PREFIX.length),
      nodeCommandDispatched,
      requestSent,
    };
  }
  if (code === "SYSTEM_RUN_DENIED") {
    return { reason: "policy-denied", retrySafe: false, code, message };
  }
  if (code === "NOT_CONNECTED" && nodeCommandDispatched === false) {
    return {
      reason: "not-dispatched",
      retrySafe: true,
      code,
      message,
      nodeCommandDispatched,
      ...(requestSent !== undefined ? { requestSent } : {}),
    };
  }
  return {
    reason: "outcome-unknown",
    retrySafe: false,
    ...(code ? { code } : {}),
    message,
    ...(nodeCommandDispatched !== undefined ? { nodeCommandDispatched } : {}),
    ...(requestSent !== undefined ? { requestSent } : {}),
  };
}

function formatNodeInvokeFailureText(params: {
  failure: NodeInvokeFailure;
  nodeId: string;
  command: string;
}): string {
  const summary =
    params.failure.reason === "permission-missing"
      ? [params.failure.message]
      : params.failure.reason === "outcome-unknown"
        ? [
            `Node command outcome is unknown for ${params.nodeId}.`,
            "The command may have executed. Do not rerun it automatically.",
          ]
        : params.failure.reason === "policy-denied"
          ? [
              `Node command was denied before execution on ${params.nodeId}.`,
              "Resolve the reported refusal before retrying.",
            ]
          : params.failure.reason === "approval-read-failed"
            ? [
                `The command did not start on ${params.nodeId} because the approval policy could not be read.`,
              ]
            : [
                `Node command was not dispatched to ${params.nodeId}.`,
                "It can be retried after the node reconnects.",
              ];
  return [
    ...summary,
    "",
    "Command:",
    params.command,
    "",
    `Details: ${params.failure.message}`,
  ].join("\n");
}

export function formatNodeInvokeFailureFollowup(params: {
  failure: NodeInvokeFailure;
  nodeId: string;
  approvalId: string;
  command: string;
}): string {
  const prefix =
    params.failure.reason === "permission-missing"
      ? `Exec needs permission (node=${params.nodeId} id=${params.approvalId})`
      : params.failure.reason === "outcome-unknown"
        ? `Exec outcome unknown (node=${params.nodeId} id=${params.approvalId}, outcome-unknown)`
        : params.failure.reason === "policy-denied"
          ? `Exec denied (node=${params.nodeId} id=${params.approvalId}, policy-denied)`
          : params.failure.reason === "approval-read-failed"
            ? `Exec policy unread (node=${params.nodeId} id=${params.approvalId})`
            : `Exec not dispatched (node=${params.nodeId} id=${params.approvalId}, not-dispatched)`;
  return `${prefix}\n${formatNodeInvokeFailureText(params)}`;
}

export function formatNodeInvokeFailureToolResult(params: {
  failure: NodeInvokeFailure;
  nodeId: string;
  command: string;
  startedAt: number;
  cwd: string | undefined;
  warnings?: string[];
}): AgentToolResult<ExecToolDetails> {
  const text = formatNodeInvokeFailureText(params);
  return {
    content: [
      {
        type: "text",
        text: renderExecUpdateText({ tailText: text, warnings: params.warnings ?? [] }),
      },
    ],
    details: {
      status: "failed",
      exitCode: null,
      nodeId: params.nodeId,
      failureKind: params.failure.reason,
      ...(params.failure.code === "SSH_TIMEOUT" ? { timedOut: true } : {}),
      reason: params.failure.reason,
      ...(params.failure.code === "SYSTEM_RUN_DENIED" ? { code: params.failure.code } : {}),
      ...(params.failure.reason === "permission-missing"
        ? { permissionMissing: params.failure.permissionMissing }
        : {}),
      nodeInvokeFailure: {
        ...(params.failure.code ? { failureCode: params.failure.code } : {}),
        message: params.failure.message,
        ...(params.failure.nodeCommandDispatched !== undefined
          ? { nodeCommandDispatched: params.failure.nodeCommandDispatched }
          : {}),
        ...(params.failure.requestSent !== undefined
          ? { requestSent: params.failure.requestSent }
          : {}),
      },
      durationMs: Date.now() - params.startedAt,
      aggregated: text,
      cwd: params.cwd,
      ...(params.warnings?.length ? { warningText: params.warnings.join("\n") } : {}),
    },
  };
}

export async function invokeNodeSystemRun(params: {
  invokeWaitMs: number;
  invoke: Record<string, unknown> | (() => ReturnType<typeof runSshMachineCommand>);
  signal?: AbortSignal;
  scopes?: OperatorScope[];
}): Promise<
  { ok: true; raw: unknown; ptyWarning?: string } | { ok: false; failure: NodeInvokeFailure }
> {
  try {
    if (typeof params.invoke === "function") {
      const payload = await params.invoke();
      if (payload.timedOut) {
        return {
          ok: false,
          failure: {
            reason: "outcome-unknown",
            retrySafe: false,
            code: "SSH_TIMEOUT",
            message:
              "SSH timed out. The command may still be running. Check the machine before retrying.",
          },
        };
      }
      if (payload.exitCode === null) {
        throw new Error(
          "SSH couldn’t confirm the command’s exit status. Check the machine before retrying.",
        );
      }
      return { ok: true, raw: { payload } };
    }
    const callOptions: Parameters<typeof callGatewayTool>[3] =
      params.scopes || params.signal
        ? {
            ...(params.scopes ? { scopes: params.scopes } : {}),
            ...(params.signal ? { signal: params.signal } : {}),
          }
        : undefined;
    const raw = await callGatewayTool(
      "node.invoke",
      { timeoutMs: params.invokeWaitMs },
      params.invoke,
      callOptions,
    );
    const payload = asNullableRecord(asNullableRecord(raw)?.payload);
    if (typeof payload?.success !== "boolean") {
      return {
        ok: false,
        failure: {
          reason: "outcome-unknown",
          retrySafe: false,
          message: "malformed node invoke response",
        },
      };
    }
    const ptyWarning =
      asNullableRecord(params.invoke.params)?.pty === true && payload.pty !== true
        ? "Warning: No terminal was provided on this paired device. Use a command that does not need one."
        : undefined;
    return { ok: true, raw, ptyWarning };
  } catch (error) {
    if (error instanceof SshMachineCredentialError) {
      return {
        ok: false,
        failure: {
          reason: "policy-denied",
          retrySafe: false,
          code: "SYSTEM_RUN_DENIED",
          message: error.message,
        },
      };
    }
    if (params.signal?.aborted) {
      throw error;
    }
    return { ok: false, failure: classifyNodeInvokeFailure(error, params.invoke) };
  }
}
