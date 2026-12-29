import { normalizeOptionalString } from "../../packages/normalization-core/src/string-coerce.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import {
  buildApprovalButtonPresentation,
  buildTypedApprovalPresentation,
  type ExecApprovalReplyDecision,
} from "../infra/exec-approval-reply.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../infra/plugin-approval-canonical-decisions.js";
import {
  buildPluginApprovalRequestMessage,
  buildPluginApprovalResolvedMessage,
  resolvePluginApprovalRequestAllowedDecisions,
  type PluginApprovalRequest,
  type PluginApprovalResolved,
} from "../infra/plugin-approvals.js";
import type { ReplyPayload } from "./reply-payload.js";

const DEFAULT_ALLOWED_DECISIONS = ["allow-once", "allow-always", "deny"] as const;

type BuildApprovalPendingReplyPayloadParams = {
  approvalId: string;
  approvalSlug: string;
  text: string;
  agentId?: string | null;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  sessionKey?: string | null;
  channelData?: Record<string, unknown>;
};

export function buildApprovalPendingReplyPayload(
  params: BuildApprovalPendingReplyPayloadParams & { approvalKind?: ChannelApprovalKind },
): ReplyPayload {
  const allowedDecisions = params.allowedDecisions ?? DEFAULT_ALLOWED_DECISIONS;
  return {
    text: params.text,
    presentation: buildApprovalButtonPresentation({
      approvalId: params.approvalId,
      allowedDecisions,
    }),
    channelData: {
      execApproval: {
        approvalId: params.approvalId,
        approvalSlug: params.approvalSlug,
        approvalKind: params.approvalKind ?? "exec",
        agentId: normalizeOptionalString(params.agentId),
        allowedDecisions,
        sessionKey: normalizeOptionalString(params.sessionKey),
        state: "pending",
      },
      ...params.channelData,
    },
  };
}

export function buildTypedApprovalPendingReplyPayload(
  params: BuildApprovalPendingReplyPayloadParams & { approvalKind: ChannelApprovalKind },
): ReplyPayload {
  const payload = buildApprovalPendingReplyPayload(params);
  return {
    ...payload,
    presentation: buildTypedApprovalPresentation({
      approvalId: params.approvalId,
      approvalKind: params.approvalKind,
      allowedDecisions: params.allowedDecisions ?? DEFAULT_ALLOWED_DECISIONS,
    }),
  };
}

export function buildApprovalResolvedReplyPayload(params: {
  approvalId: string;
  approvalSlug: string;
  text: string;
  channelData?: Record<string, unknown>;
}): ReplyPayload {
  return {
    text: params.text,
    channelData: {
      execApproval: {
        approvalId: params.approvalId,
        approvalSlug: params.approvalSlug,
        state: "resolved",
      },
      ...params.channelData,
    },
  };
}

type BuildPluginApprovalPendingReplyPayloadParams = {
  request: PluginApprovalRequest;
  nowMs: number;
  text?: string;
  approvalSlug?: string;
  allowedDecisions?: readonly ExecApprovalReplyDecision[];
  channelData?: Record<string, unknown>;
};

export function buildPluginApprovalPendingReplyPayload(
  params: BuildPluginApprovalPendingReplyPayloadParams,
): ReplyPayload {
  return buildApprovalPendingReplyPayload({
    approvalKind: "plugin",
    approvalId: params.request.id,
    approvalSlug: params.approvalSlug ?? params.request.id.slice(0, 8),
    text: params.text ?? buildPluginApprovalRequestMessage(params.request, params.nowMs),
    allowedDecisions:
      params.allowedDecisions ??
      resolvePluginApprovalRequestAllowedDecisions(params.request.request),
    channelData: params.channelData,
  });
}

export function buildTypedPluginApprovalPendingReplyPayload(
  params: BuildPluginApprovalPendingReplyPayloadParams,
): ReplyPayload {
  return buildTypedApprovalPendingReplyPayload({
    approvalKind: "plugin",
    approvalId: params.request.id,
    approvalSlug: params.approvalSlug ?? params.request.id.slice(0, 8),
    text: params.text ?? buildPluginApprovalRequestMessage(params.request, params.nowMs),
    allowedDecisions: resolveCanonicalPluginApprovalRequestAllowedDecisions({
      allowedDecisions: params.allowedDecisions ?? params.request.request.allowedDecisions,
    }),
    channelData: params.channelData,
  });
}

export function buildPluginApprovalResolvedReplyPayload(params: {
  resolved: PluginApprovalResolved;
  text?: string;
  approvalSlug?: string;
  channelData?: Record<string, unknown>;
}): ReplyPayload {
  return buildApprovalResolvedReplyPayload({
    approvalId: params.resolved.id,
    approvalSlug: params.approvalSlug ?? params.resolved.id.slice(0, 8),
    text: params.text ?? buildPluginApprovalResolvedMessage(params.resolved),
    channelData: params.channelData,
  });
}
