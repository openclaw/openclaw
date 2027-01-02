import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Static } from "typebox";
import type { ApprovalScopeSchema } from "../../packages/gateway-protocol/src/schema/approvals.js";
import {
  exceedsApprovalTextLimit,
  sanitizeExecApprovalDisplayText,
} from "./exec-approval-text-sanitize.js";

export type ApprovalScope = Static<typeof ApprovalScopeSchema>;

export type StandingGrantScope = Extract<ApprovalScope, { kind: "standing-grant" }>;

export function readStandingGrantScope(value: unknown): StandingGrantScope | undefined {
  if (!isRecord(value) || value.kind !== "standing-grant") {
    return undefined;
  }
  const { automation, command, expiresInDays } = value;
  if (
    typeof automation !== "string" ||
    !automation.trim() ||
    typeof command !== "string" ||
    !command.trim() ||
    (expiresInDays !== undefined &&
      (typeof expiresInDays !== "number" ||
        !Number.isInteger(expiresInDays) ||
        expiresInDays < 1 ||
        expiresInDays > 3650))
  ) {
    return undefined;
  }
  const scope = sanitizeApprovalScope({
    kind: "standing-grant",
    automation,
    command,
    expiresInDays,
  });
  return scope?.kind === "standing-grant" ? scope : undefined;
}

export function summarizeApprovalScope(scope: ApprovalScope, offersAlways = true): string {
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
      const days = scope.expiresInDays;
      const duration = days === undefined ? "until revoked" : `${days} days`;
      if (!offersAlways) {
        return `Job “${scope.automation}” · Standing grant term: ${duration}${days === undefined ? "" : " (revocable)"}`;
      }
      const term = days === undefined ? duration : `for ${duration}`;
      return `Always allow runs this exact command for "${scope.automation}" without asking, ${term} (revocable)`;
    }
  }
  scope satisfies never;
  throw new Error("Unsupported approval scope");
}

export function sanitizeApprovalScope(scope: ApprovalScope): ApprovalScope | null {
  if (scope.kind === "standing-grant") {
    const automation = sanitizeExecApprovalDisplayText(scope.automation);
    const command = sanitizeExecApprovalDisplayText(scope.command);
    return exceedsApprovalTextLimit(automation, 128) || exceedsApprovalTextLimit(command, 256)
      ? null
      : { ...scope, automation, command };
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
