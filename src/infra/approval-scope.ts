import type { Static } from "typebox";
import type {
  ApprovalScopeSchema,
  PluginApprovalPresentationScopeSchema,
} from "../../packages/gateway-protocol/src/schema/approvals.js";
import {
  exceedsApprovalTextLimit,
  sanitizeExecApprovalDisplayText,
} from "./exec-approval-text-sanitize.js";

export type ApprovalScope = Static<typeof ApprovalScopeSchema>;
export type PluginApprovalPresentationScope = Static<typeof PluginApprovalPresentationScopeSchema>;

export function summarizeApprovalScope(scope: PluginApprovalPresentationScope): string {
  switch (scope.kind) {
    case "message-send": {
      const recipientLabel = scope.recipientCount === 1 ? "recipient" : "recipients";
      const audience = scope.audience ? ` (${scope.audience})` : "";
      const recipients = scope.recipients ?? [];
      const remaining = scope.recipientCount - recipients.length;
      const preview = recipients.length
        ? `: ${[...recipients, ...(remaining > 0 ? [`+${remaining} more`] : [])].join(", ")}`
        : "";
      return `Send to ${scope.recipientCount} ${recipientLabel} via ${scope.target}${audience}${preview}`;
    }
    case "payment":
      return `Pay ${scope.amount} ${scope.currency} to ${scope.target}`;
    case "external-post":
      return `Post ${scope.visibility === "public" ? "publicly" : "restricted"} to ${scope.target}`;
    case "standing-grant": {
      const term =
        scope.expiresInDays !== undefined ? `for ${scope.expiresInDays} days` : "until revoked";
      return `Always allow runs this exact command for "${scope.automation}" without asking, ${term} (revocable)`;
    }
    case "participant-session-grant":
      return `Allow for this session lets ${scope.participant} use ${scope.tool} on their later messages in this session, until revoked or the session is reset`;
  }
  scope satisfies never;
  throw new Error("Unsupported approval scope");
}

export function sanitizeApprovalScope(scope: ApprovalScope): ApprovalScope | null;
export function sanitizeApprovalScope(
  scope: PluginApprovalPresentationScope,
): PluginApprovalPresentationScope | null;
export function sanitizeApprovalScope(
  scope: PluginApprovalPresentationScope,
): PluginApprovalPresentationScope | null {
  if (scope.kind === "standing-grant") {
    const automation = sanitizeExecApprovalDisplayText(scope.automation);
    const command = sanitizeExecApprovalDisplayText(scope.command);
    return exceedsApprovalTextLimit(automation, 128) || exceedsApprovalTextLimit(command, 256)
      ? null
      : { ...scope, automation, command };
  }
  if (scope.kind === "participant-session-grant") {
    const participant = sanitizeExecApprovalDisplayText(scope.participant);
    const tool = sanitizeExecApprovalDisplayText(scope.tool);
    return exceedsApprovalTextLimit(participant, 128) || exceedsApprovalTextLimit(tool, 128)
      ? null
      : { ...scope, participant, tool };
  }
  const target = sanitizeExecApprovalDisplayText(scope.target);
  if (exceedsApprovalTextLimit(target, 128)) {
    return null;
  }

  switch (scope.kind) {
    case "message-send": {
      const recipients = scope.recipients
        ?.slice(0, scope.recipientCount)
        .map(sanitizeExecApprovalDisplayText);
      if (recipients?.some((recipient) => exceedsApprovalTextLimit(recipient, 128))) {
        return null;
      }
      return { ...scope, target, ...(recipients ? { recipients } : {}) };
    }
    case "payment": {
      const amount = sanitizeExecApprovalDisplayText(scope.amount);
      const currency = sanitizeExecApprovalDisplayText(scope.currency);
      return exceedsApprovalTextLimit(amount, 40) || exceedsApprovalTextLimit(currency, 12)
        ? null
        : { ...scope, amount, currency, target };
    }
    case "external-post":
      return { ...scope, target };
  }
  scope satisfies never;
  return null;
}
