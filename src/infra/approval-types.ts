import type { ExecApprovalRequest, ExecApprovalResolved } from "./exec-approvals-core.js";
import type { PluginApprovalRequest, PluginApprovalResolved } from "./plugin-approvals.js";
import type {
  SystemAgentApprovalRequest,
  SystemAgentApprovalResolved,
} from "./system-agent-approvals.js";

export type ChannelApprovalKind = "exec" | "plugin" | "system-agent";
export type ApprovalRequestChannelRouteClass = "bound-or-explicit" | "unbound";

export type ApprovalRequestInput =
  | ExecApprovalRequest
  | PluginApprovalRequest
  | SystemAgentApprovalRequest;

export type ApprovalResolved =
  | ExecApprovalResolved
  | PluginApprovalResolved
  | SystemAgentApprovalResolved;

export type ApprovalRequest =
  | (ExecApprovalRequest & { approvalKind: "exec" })
  | (PluginApprovalRequest & { approvalKind: "plugin" })
  | (Omit<SystemAgentApprovalRequest, "approvalKind"> & { approvalKind: "system-agent" });

export type NormalizedApprovalRequest<TRequest extends ApprovalRequestInput> =
  TRequest extends ExecApprovalRequest
    ? TRequest & { approvalKind: "exec" }
    : TRequest extends PluginApprovalRequest
      ? TRequest & { approvalKind: "plugin" }
      : TRequest extends SystemAgentApprovalRequest
        ? TRequest & { approvalKind: "system-agent" }
        : never;

export function resolveApprovalRequestKind(request: { request: object }): ChannelApprovalKind {
  const isSystemAgent = "proposalHash" in request.request && "sessionId" in request.request;
  if (isSystemAgent) {
    return "system-agent";
  }
  const isExec = "command" in request.request;
  const isPlugin = "title" in request.request && "description" in request.request;
  if (isExec === isPlugin) {
    throw new Error("approval request payload does not identify exactly one owner");
  }
  return isExec ? "exec" : "plugin";
}

export function isApprovalRequestKind(
  request: Pick<ApprovalRequestInput, "id" | "request" | "createdAtMs" | "expiresAtMs">,
  kind: ChannelApprovalKind,
): request is ApprovalRequestInput {
  return resolveApprovalRequestKind(request) === kind;
}

function isExecApprovalRequest(request: ApprovalRequestInput): request is ExecApprovalRequest {
  return resolveApprovalRequestKind(request) === "exec";
}

export function isPluginApprovalRequest(request: {
  request: object;
}): request is PluginApprovalRequest {
  return resolveApprovalRequestKind(request) === "plugin";
}

function hasExecApprovalKind(
  request: ExecApprovalRequest,
): request is ExecApprovalRequest & { approvalKind: "exec" } {
  return request.approvalKind === "exec";
}

function hasPluginApprovalKind(
  request: PluginApprovalRequest,
): request is PluginApprovalRequest & { approvalKind: "plugin" } {
  return request.approvalKind === "plugin";
}

export function normalizeApprovalRequest<TRequest extends ApprovalRequestInput>(
  request: TRequest,
): NormalizedApprovalRequest<TRequest>;
export function normalizeApprovalRequest(request: ApprovalRequestInput): ApprovalRequest {
  if (isExecApprovalRequest(request)) {
    if (hasExecApprovalKind(request)) {
      return request;
    }
    return { ...request, approvalKind: "exec" };
  }
  if (isPluginApprovalRequest(request)) {
    return hasPluginApprovalKind(request) ? request : { ...request, approvalKind: "plugin" };
  }
  return { ...request, approvalKind: "system-agent" };
}
