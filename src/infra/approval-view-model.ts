import { summarizeApprovalScope } from "./approval-scope.js";
import {
  normalizeApprovalRequest,
  type ApprovalRequest,
  type ApprovalRequestInput,
} from "./approval-types.js";
import type {
  ApprovalMetadataView,
  ApprovalResolved,
  ExecApprovalViewBase,
  ExpiredApprovalView,
  PendingApprovalView,
  PluginApprovalViewBase,
  ResolvedApprovalView,
  SystemAgentApprovalViewBase,
} from "./approval-view-model.types.js";
import { resolveExecApprovalCommandDisplay } from "./exec-approval-command-display.js";
import { buildTypedApprovalActionDescriptors } from "./exec-approval-reply.js";
import { displayLoginDirectory, hasCompleteLoginReview } from "./exec-approvals-core.js";
import {
  resolveExecApprovalRequestAllowedDecisions,
  type ExecApprovalRequest,
} from "./exec-approvals.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "./plugin-approval-canonical-decisions.js";
import type { PluginApprovalRequest } from "./plugin-approvals.js";
import { SYSTEM_AGENT_APPROVAL_DECISIONS } from "./system-agent-approvals.js";

type ApprovalPhase = "pending" | "resolved" | "expired";

function buildMetadata(
  entries: [label: string, value: string | null | undefined][],
): ApprovalMetadataView[] {
  return entries.flatMap(([label, value]) => (value ? [{ label, value }] : []));
}

function buildExecMetadata(request: ExecApprovalRequest): ApprovalMetadataView[] {
  const { cwd, loginOperation, systemRunPlan } = request.request;
  const metadata = buildMetadata([
    ["Agent", request.request.agentId],
    [
      "CWD",
      cwd && (loginOperation ?? systemRunPlan?.loginOperation) ? displayLoginDirectory(cwd) : cwd,
    ],
    ["Host", request.request.host],
    ["Node", request.request.host === "node" ? request.request.nodeId : null],
  ]);
  if (Array.isArray(request.request.envKeys) && request.request.envKeys.length > 0) {
    metadata.push({ label: "Env Overrides", value: request.request.envKeys.join(", ") });
  }
  if (request.request.scope) {
    metadata.push({ label: "Scope", value: summarizeApprovalScope(request.request.scope) });
  }
  return metadata;
}

function buildPluginMetadata(request: PluginApprovalRequest): ApprovalMetadataView[] {
  const severity = request.request.severity ?? "warning";
  const metadata = buildMetadata([
    ["Severity", severity === "critical" ? "Critical" : severity === "info" ? "Info" : "Warning"],
    ["Tool", request.request.toolName],
    ["Plugin", request.request.pluginId],
    ["Agent", request.request.agentId],
  ]);
  if (request.request.scope) {
    metadata.push({ label: "Scope", value: summarizeApprovalScope(request.request.scope) });
  }
  return metadata;
}

function buildApprovalViewBase<TPhase extends ApprovalPhase>(
  request: ApprovalRequest,
  phase: TPhase,
): (ExecApprovalViewBase | PluginApprovalViewBase | SystemAgentApprovalViewBase) & {
  phase: TPhase;
} {
  if (request.approvalKind === "system-agent") {
    return {
      approvalId: request.id,
      approvalKind: "system-agent",
      phase,
      title: phase === "pending" ? "OpenClaw change requires approval" : "OpenClaw change",
      description: request.request.description,
      metadata: request.request.agentId ? [{ label: "Agent", value: request.request.agentId }] : [],
      agentId: request.request.agentId ?? null,
      commandText: request.request.description,
      commandPreview: request.request.description,
      cwd: null,
      host: "gateway",
      nodeId: null,
      sessionKey: request.request.sessionKey ?? null,
      operationSummary: request.request.description,
    };
  }
  if (request.approvalKind === "plugin") {
    return {
      approvalId: request.id,
      approvalKind: "plugin",
      phase,
      title: request.request.title,
      description: request.request.description ?? null,
      metadata: buildPluginMetadata(request),
      agentId: request.request.agentId ?? null,
      pluginId: request.request.pluginId ?? null,
      ...(request.request.scope ? { scope: request.request.scope } : {}),
      toolName: request.request.toolName ?? null,
      severity: request.request.severity ?? "warning",
    };
  }
  const { commandText, commandPreview } = resolveExecApprovalCommandDisplay(request.request);
  return {
    approvalId: request.id,
    approvalKind: "exec",
    phase,
    title: phase === "pending" ? "Exec Approval Required" : "Exec Approval",
    description: phase === "pending" ? "A command needs your approval." : null,
    metadata: buildExecMetadata(request),
    ask: request.request.ask ?? null,
    agentId: request.request.agentId ?? null,
    warningText: request.request.warningText ?? null,
    commandAnalysis: request.request.commandAnalysis ?? null,
    commandText,
    commandPreview,
    cwd: request.request.cwd ?? null,
    envKeys: request.request.envKeys ?? undefined,
    host: request.request.host ?? null,
    nodeId: request.request.nodeId ?? null,
    ...(request.request.scope ? { scope: request.request.scope } : {}),
    sessionKey: request.request.sessionKey ?? null,
  };
}

export function buildPendingApprovalView(request: ApprovalRequestInput): PendingApprovalView {
  const normalizedRequest = normalizeApprovalRequest(request);
  const exec = normalizedRequest.approvalKind === "exec" ? normalizedRequest.request : undefined;
  const loginOperation = exec?.loginOperation ?? exec?.systemRunPlan?.loginOperation;
  const base = buildApprovalViewBase(normalizedRequest, "pending");
  const complete = hasCompleteLoginReview({
    command: base.approvalKind === "exec" ? base.commandText : "",
    host: exec?.host,
    nodeId: exec?.nodeId,
    cwd: exec?.cwd,
    loginOperation,
    warningText: exec?.warningText,
    expiresAtMs: normalizedRequest.expiresAtMs,
  });
  const allowedDecisions =
    normalizedRequest.approvalKind === "system-agent"
      ? SYSTEM_AGENT_APPROVAL_DECISIONS
      : normalizedRequest.approvalKind === "plugin"
        ? resolveCanonicalPluginApprovalRequestAllowedDecisions(normalizedRequest.request)
        : resolveExecApprovalRequestAllowedDecisions(normalizedRequest.request);
  return {
    ...base,
    ...(loginOperation && !complete && base.approvalKind === "exec"
      ? {
          description: "Review the full request in OpenClaw to approve.",
          warningText: [base.warningText, "Review the full request in OpenClaw to approve."]
            .filter(Boolean)
            .join("\n"),
        }
      : {}),
    actions: buildTypedApprovalActionDescriptors({
      approvalCommandId: normalizedRequest.id,
      approvalKind: normalizedRequest.approvalKind,
      loginInput: loginOperation
        ? exec?.host === "node"
          ? "closed"
          : exec?.loginInput
        : undefined,
      allowedDecisions:
        loginOperation && !complete
          ? allowedDecisions.filter((decision) => decision === "deny")
          : allowedDecisions,
    }),
    expiresAtMs: normalizedRequest.expiresAtMs,
  };
}

export function buildResolvedApprovalView(
  request: ApprovalRequestInput,
  resolved: ApprovalResolved,
): ResolvedApprovalView {
  const view = buildApprovalViewBase(normalizeApprovalRequest(request), "resolved");
  return {
    ...view,
    decision: resolved.decision,
    resolvedBy: resolved.resolvedBy,
    ...(view.approvalKind === "system-agent"
      ? { applicationStatus: resolved.applicationStatus, terminalStatus: resolved.terminalStatus }
      : {}),
  };
}

export function buildExpiredApprovalView(request: ApprovalRequestInput): ExpiredApprovalView {
  return buildApprovalViewBase(normalizeApprovalRequest(request), "expired");
}
