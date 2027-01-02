import { LOGIN_STARTUP_WARNING } from "openclaw/plugin-sdk/approval-reaction-runtime";
import {
  buildTypedExecApprovalPendingReplyPayload,
  resolveExecApprovalRequestAllowedDecisions,
  resolveExecApprovalCommandDisplay,
} from "openclaw/plugin-sdk/approval-reply-runtime";
import type { ExecApprovalRequest } from "openclaw/plugin-sdk/approval-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveChunkMode } from "openclaw/plugin-sdk/reply-chunking";
import { normalizeMessageChannel } from "openclaw/plugin-sdk/routing";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";
import { isTelegramExecApprovalClientEnabled } from "./exec-approvals.js";
import { resolveTelegramRichMessages, resolveTelegramTableMode } from "./rich-messages-config.js";
import { planTelegramTextDeliveryPages } from "./telegram-text-delivery.js";
import { resolveTelegramTextChunkLimit } from "./text-chunk-limit.js";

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

export function formatTelegramLoginNotice(
  raw: string,
  cfg: OpenClawConfig,
  targetAccount?: string | null,
) {
  const text = raw.replace(/^([^\n]+\n\n)Always allow /u, "$1**Always allow** ");
  const accountId = targetAccount?.trim() || resolveDefaultTelegramAccountId(cfg);
  const maxChars = resolveTelegramTextChunkLimit({ cfg, accountId });
  if (text.length > maxChars) {
    return undefined;
  }
  const accountConfig = mergeTelegramAccountConfig(cfg, accountId);
  const formatting = { cfg, accountId, accountConfig };
  const pages = planTelegramTextDeliveryPages({
    text,
    maxChars,
    tableMode: resolveTelegramTableMode(formatting),
    chunkMode: resolveChunkMode(cfg, "telegram", accountId),
    richMessages: resolveTelegramRichMessages(formatting),
    skipEntityDetection: accountConfig.linkPreview === false,
  });
  return pages.length === 1 ? text : undefined;
}

export function buildTelegramExecApprovalPendingPayload(params: {
  cfg?: OpenClawConfig;
  target?: { accountId?: string | null };
  request: ExecApprovalRequest;
  nowMs: number;
}) {
  const loginOperation =
    params.request.request.loginOperation ?? params.request.request.systemRunPlan?.loginOperation;
  const details = {
    approvalId: params.request.id,
    approvalSlug: params.request.id.slice(0, 8),
    approvalCommandId: params.request.id,
    loginOperation,
    loginInput: params.request.request.loginInput,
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
  };
  const payload = buildTypedExecApprovalPendingReplyPayload(details);
  if (loginOperation && payload.text) {
    const text = formatTelegramLoginNotice(
      payload.text,
      params.cfg ?? {},
      params.target?.accountId,
    );
    if (!text) {
      return {
        ...buildTypedExecApprovalPendingReplyPayload({ ...details, allowedDecisions: ["deny"] }),
        text: telegramLoginFallback(params.request.id),
      };
    }
    payload.text = text;
  }
  return payload;
}
