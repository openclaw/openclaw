import { createChannelApprovalAuth } from "openclaw/plugin-sdk/approval-auth-runtime";
import { resolveIMessageAccount } from "./accounts.js";
import { normalizeIMessageHandle } from "./targets.js";

function normalizeIMessageApproverId(value: string | number): string | undefined {
  const normalized = normalizeIMessageHandle(String(value));
  if (
    !normalized ||
    normalized.startsWith("chat_id:") ||
    normalized.startsWith("chat_guid:") ||
    normalized.startsWith("chat_identifier:")
  ) {
    return undefined;
  }
  return normalized;
}

function normalizeIMessageApproverEntry(value: string | number): string | undefined {
  return String(value).trim() === "*" ? "*" : normalizeIMessageApproverId(value);
}

const imessageApproval = createChannelApprovalAuth({
  channelLabel: "iMessage",
  resolveInputs: ({ cfg, accountId }) => {
    const account = resolveIMessageAccount({ cfg, accountId });
    return { allowFrom: account.config.allowFrom };
  },
  normalizeApprover: normalizeIMessageApproverEntry,
  normalizeSenderId: normalizeIMessageApproverId,
  isWildcardAuthorized: ({ purpose, approvers }) => purpose === "action" && approvers.includes("*"),
});

export const getIMessageApprovalApprovers = imessageApproval.resolveApprovers;
export const imessageApprovalAuth = imessageApproval.approvalAuth;
