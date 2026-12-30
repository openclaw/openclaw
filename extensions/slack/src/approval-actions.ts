import { buildApprovalResolutionRef } from "openclaw/plugin-sdk/approval-reference-runtime";
import { createNativeApprovalControlRegistry } from "openclaw/plugin-sdk/approval-runtime";
import type { MessagePresentationAction } from "openclaw/plugin-sdk/interactive-runtime";
import { SLACK_BUTTON_VALUE_MAX } from "./presentation.js";

const SLACK_APPROVAL_VALUE_PREFIX = "openclaw:approval:v1:";
export const SLACK_APPROVAL_HEADER_BLOCK_ID = "openclaw_approval_header";

export type SlackApprovalAction = Extract<MessagePresentationAction, { type: "approval" }> & {
  loginControl?: true;
};

function isApprovalDecision(value: unknown): value is SlackApprovalAction["decision"] {
  return value === "allow-once" || value === "allow-always" || value === "deny";
}

export function encodeSlackApprovalAction(action: SlackApprovalAction): string {
  const encode = (approvalId: string) =>
    `${SLACK_APPROVAL_VALUE_PREFIX}${JSON.stringify({
      approvalId,
      approvalKind: action.approvalKind,
      decision: action.decision,
    })}`;
  const exact = encode(action.approvalId);
  return exact.length <= SLACK_BUTTON_VALUE_MAX
    ? exact
    : encode(
        buildApprovalResolutionRef({
          approvalId: action.approvalId,
          approvalKind: action.approvalKind,
        }),
      );
}

export function decodeSlackApprovalAction(value: unknown): SlackApprovalAction | null {
  const login =
    typeof value === "string"
      ? /^openclaw:approval:login:(allow-once|allow-always):([a-zA-Z0-9_-]{24})$/.exec(value)
      : null;
  if (login && isApprovalDecision(login[1]) && login[2]) {
    return {
      type: "approval",
      approvalKind: "exec",
      approvalId: login[2],
      decision: login[1],
      loginControl: true,
    };
  }
  if (typeof value !== "string" || !value.startsWith(SLACK_APPROVAL_VALUE_PREFIX)) {
    return null;
  }
  try {
    const decoded: unknown = JSON.parse(value.slice(SLACK_APPROVAL_VALUE_PREFIX.length));
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return null;
    }
    const record = decoded as Record<string, unknown>;
    if (
      Object.keys(record).length !== 3 ||
      typeof record.approvalId !== "string" ||
      record.approvalId.length === 0 ||
      (record.approvalKind !== "exec" &&
        record.approvalKind !== "plugin" &&
        record.approvalKind !== "system-agent") ||
      !isApprovalDecision(record.decision)
    ) {
      return null;
    }
    return {
      type: "approval",
      approvalId: record.approvalId,
      approvalKind: record.approvalKind,
      decision: record.decision,
    };
  } catch {
    return null;
  }
}

export const slackLoginControls = createNativeApprovalControlRegistry<{
  token: string;
  approvalId: string;
  expiresAtMs: number;
}>({ releaseClaimOnLookupExpiry: false });

export function slackLoginKey(
  nonce: string,
  accountId: string | undefined,
  channel: string | undefined,
  message: string | undefined,
  decision: string,
) {
  return JSON.stringify([nonce, accountId, channel, message, decision]);
}
