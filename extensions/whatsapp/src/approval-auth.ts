import { createChannelApprovalAuth } from "openclaw/plugin-sdk/approval-auth-runtime";
import type { ChannelApprovalCapability } from "openclaw/plugin-sdk/channel-contract";
import { resolveWhatsAppAccount } from "./accounts.js";
import { isWhatsAppGroupJid, normalizeWhatsAppTarget } from "./normalize-target.js";

function normalizeWhatsAppApproverId(value: string | number): string | undefined {
  const normalized = normalizeWhatsAppTarget(String(value));
  if (!normalized || normalized.endsWith("@g.us")) {
    return undefined;
  }
  return normalized;
}

function normalizeWhatsAppApproverEntry(value: string | number): string | undefined {
  return String(value).trim() === "*" ? "*" : normalizeWhatsAppApproverId(value);
}

const whatsappApproval = createChannelApprovalAuth({
  channelLabel: "WhatsApp",
  resolveInputs: ({ cfg, accountId }) => {
    const account = resolveWhatsAppAccount({ cfg, accountId });
    return { allowFrom: account.allowFrom };
  },
  normalizeApprover: normalizeWhatsAppApproverEntry,
  normalizeSenderId: normalizeWhatsAppApproverId,
  isWildcardAuthorized: ({ purpose, approvers }) => purpose === "action" && approvers.includes("*"),
});

export const getWhatsAppApprovalApprovers = whatsappApproval.resolveApprovers;
type ApprovalActor = Parameters<NonNullable<ChannelApprovalCapability["authorizeActorAction"]>>[0];

function approvalConversation(input: ApprovalActor): string | undefined {
  return (
    input.conversationId ??
    (input.request?.request.turnSourceChannel === "whatsapp"
      ? (input.request.request.turnSourceTo ?? undefined)
      : undefined)
  );
}

function groupDenial(input: ApprovalActor) {
  return {
    authorized: false,
    reason: `❌ You are not authorized to approve ${input.approvalKind} requests in this WhatsApp group. Ask an authorized group approver to review the pending request.`,
  };
}

export const whatsappApprovalAuth = {
  authorizeActorAction(input: ApprovalActor) {
    const conversationId = approvalConversation(input);
    return conversationId && isWhatsAppGroupJid(conversationId)
      ? groupDenial(input)
      : whatsappApproval.approvalAuth.authorizeActorAction(input);
  },
  async authorizeActorActionAsync(input: ApprovalActor) {
    const approver = whatsappApproval.approvalAuth.authorizeActorAction(input);
    const conversationId = approvalConversation(input);
    if (!approver.authorized || !conversationId || !isWhatsAppGroupJid(conversationId)) {
      return approver;
    }
    const { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } =
      await import("./inbound-policy.js");
    const access = await resolveWhatsAppIngressAccess({
      cfg: input.cfg,
      policy: resolveWhatsAppInboundPolicy(input),
      isGroup: true,
      conversationId,
      senderId: input.senderId ? normalizeWhatsAppApproverId(input.senderId) : undefined,
    });
    return access.senderAccess.decision === "allow" ? approver : groupDenial(input);
  },
};
