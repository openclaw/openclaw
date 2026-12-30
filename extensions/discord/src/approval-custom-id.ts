import { buildApprovalResolutionRef } from "openclaw/plugin-sdk/approval-reference-runtime";
import { createNativeApprovalControlRegistry } from "openclaw/plugin-sdk/approval-runtime";
import type { MessagePresentationAction } from "openclaw/plugin-sdk/interactive-runtime";
import type { ComponentData } from "./internal/components.base.js";

type DiscordApprovalAction = Extract<MessagePresentationAction, { type: "approval" }>;

export const DISCORD_APPROVAL_DECISIONS = {
  "allow-once": { label: "Allowed (once)", color: "#57F287" },
  "allow-always": { label: "Allowed (always)", color: "#5865F2" },
  deny: { label: "Denied", color: "#ED4245" },
};

const DISCORD_APPROVAL_CUSTOM_ID_MAX_CHARS = 100;

function encodeDiscordApprovalCustomId(action: DiscordApprovalAction): string {
  return `execapproval:kind=${action.approvalKind};id=${encodeURIComponent(action.approvalId)};action=${action.decision}`;
}

function encodeBoundedDiscordApprovalCustomId(action: DiscordApprovalAction): string {
  const exact = encodeDiscordApprovalCustomId(action);
  if (exact.length <= DISCORD_APPROVAL_CUSTOM_ID_MAX_CHARS) {
    return exact;
  }
  return encodeDiscordApprovalCustomId({
    ...action,
    approvalId: buildApprovalResolutionRef({
      approvalId: action.approvalId,
      approvalKind: action.approvalKind,
    }),
  });
}

export function buildDiscordApprovalCustomId(action: DiscordApprovalAction): string | undefined {
  if (
    !action.approvalId ||
    (action.approvalKind !== "exec" &&
      action.approvalKind !== "plugin" &&
      action.approvalKind !== "system-agent") ||
    (action.decision !== "allow-once" &&
      action.decision !== "allow-always" &&
      action.decision !== "deny")
  ) {
    return undefined;
  }
  return encodeBoundedDiscordApprovalCustomId(action);
}

export function buildExecApprovalCustomId(
  approvalId: string,
  approvalKind: DiscordApprovalAction["approvalKind"],
  decision: DiscordApprovalAction["decision"],
  loginNonce?: string,
): string {
  if (loginNonce && approvalKind === "exec" && decision !== "deny") {
    return `execapproval:kind=login;id=${loginNonce};action=${decision}`;
  }
  return encodeBoundedDiscordApprovalCustomId({
    type: "approval",
    approvalId,
    approvalKind,
    decision,
  });
}

export function parseExecApprovalData(data: ComponentData): {
  approvalId: string;
  approvalKind: DiscordApprovalAction["approvalKind"];
  action: DiscordApprovalAction["decision"];
  loginControl?: true;
} | null {
  if (!data || typeof data !== "object") {
    return null;
  }
  const coerce = (value: unknown) =>
    typeof value === "string" || typeof value === "number" ? String(value) : "";
  const rawId = coerce(data.id);
  const rawKind = coerce(data.kind);
  const rawAction = coerce(data.action);
  if (
    rawKind === "login" &&
    /^[a-zA-Z0-9_-]{24}$/.test(rawId) &&
    (rawAction === "allow-once" || rawAction === "allow-always")
  ) {
    return { approvalId: rawId, approvalKind: "exec", action: rawAction, loginControl: true };
  }
  if (!rawId || (rawKind !== "exec" && rawKind !== "plugin" && rawKind !== "system-agent")) {
    return null;
  }
  if (rawAction !== "allow-once" && rawAction !== "allow-always" && rawAction !== "deny") {
    return null;
  }
  let approvalId: string;
  try {
    approvalId = decodeURIComponent(rawId);
  } catch {
    return null;
  }
  if (!approvalId) {
    return null;
  }
  return {
    approvalId,
    approvalKind: rawKind,
    action: rawAction,
  };
}

export const discordLoginControls = createNativeApprovalControlRegistry<{
  token: string;
  approvalId: string;
  expiresAtMs: number;
}>({ releaseClaimOnLookupExpiry: false });

export function discordLoginKey(
  nonce: string,
  accountId: string | undefined,
  channel: string | undefined,
  message: string | undefined,
  decision: string,
) {
  return JSON.stringify([nonce, accountId, channel, message, decision]);
}
