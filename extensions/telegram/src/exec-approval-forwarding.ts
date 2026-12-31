import {
  LOGIN_STARTUP_WARNING,
  buildTypedExecApprovalPendingReplyPayload,
  resolveExecApprovalRequestAllowedDecisions,
  resolveExecApprovalCommandDisplay,
} from "openclaw/plugin-sdk/approval-reply-runtime";
import type { ExecApprovalRequest } from "openclaw/plugin-sdk/approval-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { normalizeMessageChannel } from "openclaw/plugin-sdk/routing";
import { isTelegramExecApprovalClientEnabled } from "./exec-approvals.js";

export function shouldSuppressTelegramExecApprovalForwardingFallback(params: {
  cfg: OpenClawConfig;
  target: { channel: string; accountId?: string | null };
  request: ExecApprovalRequest;
}): boolean {
  const channel = normalizeMessageChannel(params.target.channel) ?? params.target.channel;
  if (
    channel !== "telegram" ||
    normalizeMessageChannel(params.request.request.turnSourceChannel ?? "") !== "telegram"
  ) {
    return false;
  }
  const accountId =
    params.target.accountId?.trim() || params.request.request.turnSourceAccountId?.trim();
  return isTelegramExecApprovalClientEnabled({ cfg: params.cfg, accountId });
}

export function telegramLoginFallback(id: string) {
  return `${LOGIN_STARTUP_WARNING}\nReview the full request in OpenClaw to approve. ID: ${id}`;
}

export function formatTelegramLoginNotice(text: string) {
  return text.replace(/^([^\n]+\n\n)Always allow /u, "$1**Always allow** ");
}

export function buildTelegramExecApprovalPendingPayload(params: {
  request: ExecApprovalRequest;
  nowMs: number;
}) {
  const loginOperation =
    params.request.request.loginOperation ?? params.request.request.systemRunPlan?.loginOperation;
  const payload = buildTypedExecApprovalPendingReplyPayload({
    approvalId: params.request.id,
    approvalSlug: params.request.id.slice(0, 8),
    approvalCommandId: params.request.id,
    loginOperation,
    agentId: loginOperation ? params.request.request.agentId : undefined,
    warningText: params.request.request.warningText ?? undefined,
    command: resolveExecApprovalCommandDisplay(params.request.request).commandText,
    cwd: params.request.request.cwd ?? undefined,
    host: params.request.request.host,
    nodeId: params.request.request.nodeId ?? undefined,
    scope: params.request.request.scope ?? undefined,
    allowedDecisions: resolveExecApprovalRequestAllowedDecisions(params.request.request),
    expiresAtMs: params.request.expiresAtMs,
    nowMs: params.nowMs,
  });
  if (loginOperation && payload.text) {
    const text = formatTelegramLoginNotice(payload.text);
    payload.text = text.length > 4096 ? telegramLoginFallback(params.request.id) : text;
  }
  return payload;
}
