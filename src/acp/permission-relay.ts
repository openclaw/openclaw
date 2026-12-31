import type {
  PermissionOption,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from "@agentclientprotocol/sdk";
import { normalizeOptionalString as readNonEmptyString } from "@openclaw/normalization-core/string-coerce";
import { summarizeApprovalScope } from "../infra/approval-scope.js";
import {
  displayLoginDirectory,
  displayLoginWarning,
  type ExecApprovalLookup,
} from "../infra/exec-approvals-core.js";
import { formatToolTitle } from "./event-mapper.js";

export type GatewayExecApprovalDecision = "allow-once" | "allow-always" | "deny";

export type GatewayExecApprovalEvent = {
  approvalId: string;
  loginOperation?: string;
  runId?: string;
  command?: string;
  host?: string;
  title?: string;
  toolCallId?: string;
};

export type GatewayExecApprovalDetails = ExecApprovalLookup;

const FALLBACK_EXEC_APPROVAL_DECISIONS = ["allow-once", "deny"] as const;
const EXEC_APPROVAL_OPTIONS: readonly PermissionOption[] = [
  { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
  { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
  { optionId: "deny", name: "Deny", kind: "reject_once" },
];

function normalizeGatewayExecApprovalDecision(
  value: unknown,
): GatewayExecApprovalDecision | undefined {
  if (value === "allow-once" || value === "allow-always" || value === "deny") {
    return value;
  }
  return undefined;
}

function buildAcpPermissionOptions(value: unknown): PermissionOption[] {
  const normalized = Array.isArray(value)
    ? value.map(normalizeGatewayExecApprovalDecision).filter((decision) => decision !== undefined)
    : [];
  const decisions = new Set<string>(
    normalized.length > 0 ? normalized : FALLBACK_EXEC_APPROVAL_DECISIONS,
  );
  return EXEC_APPROVAL_OPTIONS.filter((option) => decisions.has(option.optionId)).map((option) =>
    Object.assign({}, option),
  );
}

export function parseGatewayExecApprovalEventData(
  data: Record<string, unknown>,
): GatewayExecApprovalEvent | null {
  if (data.phase !== "requested" || data.kind !== "exec" || data.status !== "pending") {
    return null;
  }
  const approvalId = readNonEmptyString(data.approvalId);
  if (!approvalId) {
    return null;
  }
  return {
    approvalId,
    loginOperation: readNonEmptyString(data.loginOperation),
    command: readNonEmptyString(data.command),
    host: readNonEmptyString(data.host),
    title: readNonEmptyString(data.title),
    toolCallId: readNonEmptyString(data.toolCallId),
  };
}

export function parseGatewayExecApprovalRequestEventPayload(
  payload: Record<string, unknown>,
): GatewayExecApprovalEvent | null {
  const approvalId = readNonEmptyString(payload.id);
  const request = payload.request;
  if (!approvalId || !request || typeof request !== "object" || Array.isArray(request)) {
    return null;
  }
  const requestRecord = request as Record<string, unknown>;
  return {
    approvalId,
    loginOperation: readNonEmptyString(requestRecord.loginOperation),
    command:
      readNonEmptyString(requestRecord.command) ?? readNonEmptyString(requestRecord.commandPreview),
    host: readNonEmptyString(requestRecord.host),
    toolCallId: readNonEmptyString(requestRecord.toolCallId),
    runId: readNonEmptyString(requestRecord.runId),
  };
}

export function buildAcpPermissionRequest(params: {
  sessionId: string;
  event: GatewayExecApprovalEvent;
  details?: GatewayExecApprovalDetails | null;
  review?: ExecApprovalLookup;
}): RequestPermissionRequest {
  const { review } = params;
  const limited = !review && (params.event.loginOperation || params.details?.loginOperation);
  const command = limited
    ? undefined
    : (review?.commandText ??
      readNonEmptyString(params.details?.commandText) ??
      readNonEmptyString(params.details?.commandPreview) ??
      params.event.command);
  const host = readNonEmptyString(params.details?.host) ?? params.event.host;
  const rawInput: Record<string, string> = {
    name: "exec",
    approvalId: params.event.approvalId,
  };
  if (command) {
    rawInput.command = command;
  }
  if (host) {
    rawInput.host = host;
  }

  const displayInput = {
    ...(command ? { command } : {}),
    ...(host ? { host } : {}),
  };
  const options = buildAcpPermissionOptions(limited ? ["deny"] : params.details?.allowedDecisions);
  const offersAlways = options.some((option) => option.optionId === "allow-always");
  const description = [
    limited && "Review the full request in OpenClaw to approve.",
    review?.warningText && displayLoginWarning(review.warningText, offersAlways),
    command && `Command: ${command}`,
    host && `Host: ${host}`,
    review?.cwd && `CWD: ${displayLoginDirectory(review.cwd)}`,
    review?.agentId && `Agent: ${review.agentId}`,
    review?.nodeId && `Node: ${review.nodeId}`,
    review?.scope && `Scope: ${summarizeApprovalScope(review.scope, offersAlways)}`,
    review?.expiresAtMs && `Expires: ${new Date(review.expiresAtMs).toISOString()}`,
  ]
    .filter(Boolean)
    .join("\n");

  return {
    sessionId: params.sessionId,
    toolCall: {
      toolCallId: params.event.toolCallId ?? `exec:${params.event.approvalId}`,
      title: description
        ? formatToolTitle("exec", displayInput)
        : (params.event.title ?? "Command approval requested"),
      content: description
        ? [{ type: "content", content: { type: "text", text: description } }]
        : undefined,
      kind: "execute",
      status: "pending",
      rawInput,
      _meta: {
        toolName: "exec",
        approvalId: params.event.approvalId,
      },
    },
    options,
  };
}

export function resolveGatewayDecisionFromPermissionOutcome(
  response: RequestPermissionResponse | undefined,
  options: readonly PermissionOption[],
): GatewayExecApprovalDecision | undefined {
  const outcome = response?.outcome;
  if (!outcome || outcome.outcome !== "selected") {
    return undefined;
  }
  const selected = options.find((option) => option.optionId === outcome.optionId);
  return normalizeGatewayExecApprovalDecision(selected?.optionId);
}
