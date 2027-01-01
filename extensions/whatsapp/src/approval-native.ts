import { createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutesAsync } from "openclaw/plugin-sdk/approval-delivery-runtime";
import { createLazyChannelApprovalNativeRuntimeAdapterAsync } from "openclaw/plugin-sdk/approval-handler-adapter-runtime";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import { buildApprovalReactionPromptPayloadForRequest } from "openclaw/plugin-sdk/approval-reaction-runtime";
import { buildTypedApprovalPresentation } from "openclaw/plugin-sdk/approval-reply-runtime";
import {
  buildApprovalResolvedReplyPayload,
  formatApprovalDecisionLabel,
  type ExecApprovalRequest,
  type PluginApprovalRequest,
} from "openclaw/plugin-sdk/approval-runtime";
import type { ChannelApprovalCapability } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  listWhatsAppAccountIds,
  resolveDefaultWhatsAppAccountId,
  resolveWhatsAppAccount,
} from "./accounts.js";
import { getWhatsAppApprovalApprovers, whatsappApprovalAuth } from "./approval-auth.js";
import { formatWhatsAppApprovalFallback, isWhatsAppExecShortcut } from "./approval-buttons.js";
import { isWhatsAppGroupJid, normalizeWhatsAppMessagingTarget } from "./normalize-target.js";

function isWhatsAppApprovalTransportEnabled(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): boolean {
  return resolveWhatsAppAccount({ cfg: params.cfg, accountId: params.accountId }).enabled;
}

const whatsappApproval = createApproverRestrictedNativeApprovalCapabilityFromForwardingRoutesAsync({
  channel: "whatsapp",
  channelLabel: "WhatsApp",
  authorizeActorAction: (params) => whatsappApprovalAuth.authorizeActorAction(params),
  authorizeActorActionAsync: (params) => whatsappApprovalAuth.authorizeActorActionAsync(params),
  routing: {
    defaultForwardingMode: "session",
    isTransportEnabled: isWhatsAppApprovalTransportEnabled,
    listAccountIds: listWhatsAppAccountIds,
    resolveDefaultAccountId: resolveDefaultWhatsAppAccountId,
    normalizeTo: normalizeWhatsAppMessagingTarget,
    resolveApprovers: getWhatsAppApprovalApprovers,
    isOriginTargetAllowed: ({ cfg, accountId, target }) =>
      !isWhatsAppGroupJid(target.to) || getWhatsAppApprovalApprovers({ cfg, accountId }).length > 0,
  },
  describeExecApprovalSetup: ({ accountId }) => {
    const prefix =
      accountId && accountId !== "default"
        ? `channels.whatsapp.accounts.${accountId}`
        : "channels.whatsapp";
    return `WhatsApp supports native exec approvals for this account when \`approvals.exec.enabled\` is true and the route allows WhatsApp. Link WhatsApp and keep the gateway running; configure \`${prefix}.allowFrom\` to restrict approvers.`;
  },
  render: {
    exec: {
      buildPendingPayload: ({ request, nowMs }) =>
        buildWhatsAppPendingPayload({ request, nowMs }, "exec"),
      buildResolvedPayload: ({ resolved }) =>
        buildApprovalResolvedReplyPayload({
          approvalId: resolved.id,
          approvalSlug: resolved.id.slice(0, 8),
          text: `${formatApprovalDecisionLabel(resolved.decision)}. ID: ${resolved.id}`,
        }),
    },
    plugin: {
      buildPendingPayload: ({ request, nowMs }) =>
        buildWhatsAppPendingPayload({ request, nowMs }, "plugin"),
    },
  },
  createNativeRuntime: (routing) =>
    createLazyChannelApprovalNativeRuntimeAdapterAsync({
      capabilityBoundary: true,
      eventKinds: ["exec", "plugin", "system-agent"],
      isConfigured: ({ cfg, accountId, context }) =>
        Boolean(context) &&
        routing.canAnyApprovalPotentiallyRouteToChannel({
          cfg,
          accountId,
          nativeSessionOnly: true,
        }),
      shouldHandle: async ({ cfg, accountId, context, approvalKind, request }) =>
        Boolean(context) &&
        routing.shouldHandleApprovalRequest({ cfg, accountId, approvalKind, request }),
      load: async () =>
        (await import("./approval-handler.runtime.js")).whatsappApprovalNativeRuntime,
    }),
});

function buildWhatsAppPendingPayload(
  params: { request: ExecApprovalRequest | PluginApprovalRequest; nowMs: number },
  approvalKind: ChannelApprovalKind,
) {
  const payload = buildApprovalReactionPromptPayloadForRequest({
    ...params,
    isExecReactionAllowed: isWhatsAppExecShortcut,
    formatCompactExecFallback: formatWhatsAppApprovalFallback,
  });
  return {
    ...payload,
    presentation: buildTypedApprovalPresentation({
      approvalId: params.request.id,
      approvalKind,
      allowedDecisions: payload.allowedDecisions,
    }),
  };
}

export const whatsappApprovalCapability: ChannelApprovalCapability = whatsappApproval.capability;
