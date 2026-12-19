import { buildApprovalResolutionRef } from "openclaw/plugin-sdk/approval-reference-runtime";
import type { MessagePresentationAction } from "openclaw/plugin-sdk/interactive-runtime";

export const TELEGRAM_CALLBACK_DATA_MAX_BYTES = 64;
const TELEGRAM_APPROVAL_CALLBACK_PREFIX = "tga1:";

export type TelegramApprovalCallback = Extract<MessagePresentationAction, { type: "approval" }>;

const APPROVAL_KINDS = [
  ["exec", "e"],
  ["plugin", "p"],
  ["system-agent", "s"],
] as const;
const APPROVAL_DECISIONS = [
  ["allow-once", "o"],
  ["allow-always", "a"],
  ["deny", "d"],
] as const;

const TELEGRAM_APPROVE_ALLOW_ALWAYS_PATTERN =
  /^\/approve(?:@[^\s]+)?\s+[A-Za-z0-9][A-Za-z0-9._:-]*\s+allow-always(?![\s\S])/i;

export function fitsTelegramCallbackData(value: string): boolean {
  return Buffer.byteLength(value, "utf8") <= TELEGRAM_CALLBACK_DATA_MAX_BYTES;
}

export function hasTelegramApprovalCallbackPrefix(data?: string | null): boolean {
  return data?.startsWith(TELEGRAM_APPROVAL_CALLBACK_PREFIX) === true;
}

export function buildTelegramApprovalCallbackData(
  action: TelegramApprovalCallback,
): string | undefined {
  const approvalKind = action.approvalKind;
  const kind = APPROVAL_KINDS.find(([value]) => value === approvalKind)?.[1];
  const decision = APPROVAL_DECISIONS.find(([value]) => value === action.decision)?.[1];
  if (!action.approvalId || !kind || !decision) {
    return undefined;
  }
  const encode = (approvalId: string) =>
    `${TELEGRAM_APPROVAL_CALLBACK_PREFIX}${kind}:${decision}:${approvalId}`;
  const exact = encode(action.approvalId);
  if (fitsTelegramCallbackData(exact)) {
    return exact;
  }
  return encode(buildApprovalResolutionRef({ approvalId: action.approvalId, approvalKind }));
}

export function parseTelegramApprovalCallbackData(
  data?: string | null,
): TelegramApprovalCallback | null {
  if (!hasTelegramApprovalCallbackPrefix(data) || !data || !fitsTelegramCallbackData(data)) {
    return null;
  }
  const encoded = data.slice(TELEGRAM_APPROVAL_CALLBACK_PREFIX.length);
  if (encoded.length < 5 || encoded[1] !== ":" || encoded[3] !== ":") {
    return null;
  }
  const approvalKind = APPROVAL_KINDS.find(([, code]) => code === encoded[0])?.[0];
  const decision = APPROVAL_DECISIONS.find(([, code]) => code === encoded[2])?.[0];
  const approvalId = encoded.slice(4);
  if (!approvalKind || !decision) {
    return null;
  }
  return { type: "approval", approvalId, approvalKind, decision };
}

export function rewriteTelegramApprovalDecisionAlias(value: string): string {
  return TELEGRAM_APPROVE_ALLOW_ALWAYS_PATTERN.test(value)
    ? value.slice(0, -"allow-always".length) + "always"
    : value;
}

export function sanitizeTelegramCallbackData(value: string): string | undefined {
  const rewritten = rewriteTelegramApprovalDecisionAlias(value);
  return fitsTelegramCallbackData(rewritten) ? rewritten : undefined;
}
