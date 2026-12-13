import type { ApprovalScope } from "../infra/approval-scope.js";
import type { ExecApprovalDecision } from "../infra/exec-approvals-core.js";

export type PluginHookApprovalRenderSurface = "card" | "receipt";

export type PluginHookApprovalRenderAction = {
  decision: ExecApprovalDecision;
  label: string;
};

export type PluginHookApprovalRenderEvent = {
  approvalId: string;
  approvalKind: "exec" | "plugin";
  phase: "pending" | "resolved" | "expired";
  surface: PluginHookApprovalRenderSurface;
  channel: string;
  accountId?: string;
  agentId?: string;
  scope?: ApprovalScope;
  commandText?: string;
  commandPreview?: string;
  warningText?: string;
  host?: string;
  nodeId?: string;
  cwd?: string;
  title?: string;
  description?: string;
  severity?: "info" | "warning" | "critical";
  pluginId?: string;
  toolName?: string;
  expiresAtMs?: number;
  actions?: PluginHookApprovalRenderAction[];
  decision?: ExecApprovalDecision;
  resolvedBy?: string;
  applied?: boolean;
};

export type PluginHookApprovalRenderContext = {
  channelId: string;
  accountId?: string;
  agentId?: string;
  sessionKey?: string;
};

export type PluginHookApprovalRenderResult = {
  text?: string;
  actionLabels?: Partial<Record<ExecApprovalDecision, string>>;
};
