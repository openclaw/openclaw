import type { ExecApprovalDecision } from "../infra/exec-approvals-core.js";

/**
 * Reviewer-facing approval surface a plugin may re-render.
 *
 * `card` is the native approval message (pending, then edited after a decision or
 * expiry). `receipt` is the confirmation shown to the reviewer who pressed a button.
 */
export type PluginHookApprovalRenderSurface = "card" | "receipt";

/** One decision button on a pending approval card. */
export type PluginHookApprovalRenderAction = {
  decision: ExecApprovalDecision;
  /** Default OpenClaw label, e.g. "Allow Once". */
  label: string;
};

/**
 * Reviewer-safe approval facts for `approval_render`.
 *
 * Only exec and plugin approvals are rendered through this hook. OpenClaw system
 * changes (`system-agent`) keep core text so a plugin cannot reword them.
 */
export type PluginHookApprovalRenderEvent = {
  approvalId: string;
  approvalKind: "exec" | "plugin";
  phase: "pending" | "resolved" | "expired";
  surface: PluginHookApprovalRenderSurface;
  channel: string;
  accountId?: string;
  agentId?: string;
  /** Exec approvals: the command as shown to the reviewer. */
  commandText?: string;
  commandPreview?: string;
  warningText?: string;
  host?: string;
  nodeId?: string;
  cwd?: string;
  /** Plugin approvals: reviewer text supplied by the requesting plugin. */
  title?: string;
  description?: string;
  severity?: "info" | "warning" | "critical";
  pluginId?: string;
  toolName?: string;
  /** Pending only. */
  expiresAtMs?: number;
  /** Pending only: buttons in display order. Callback data stays owned by core. */
  actions?: PluginHookApprovalRenderAction[];
  /** Resolved only. */
  decision?: ExecApprovalDecision;
  resolvedBy?: string;
  /** Receipt only: false when another reviewer already answered first. */
  applied?: boolean;
};

export type PluginHookApprovalRenderContext = {
  channelId: string;
  accountId?: string;
  agentId?: string;
  sessionKey?: string;
};

/**
 * Replacement text and button labels. Omitted fields keep OpenClaw's default.
 * Labels only change what people read; decisions and callback data never change.
 */
export type PluginHookApprovalRenderResult = {
  text?: string;
  actionLabels?: Partial<Record<ExecApprovalDecision, string>>;
};
