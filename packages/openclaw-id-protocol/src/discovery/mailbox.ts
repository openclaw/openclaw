import { isKeyFingerprint, isRandomId, type KeyFingerprint } from "../keys.js";
import type { SignedStatement, UnixSeconds } from "../statements/types.js";

export type MailboxRecipient = "gateway" | "owners" | "self" | KeyFingerprint;

export const ENROLLMENT_STEPS = ["start", "accept", "key", "sealed", "abort"] as const;
/** One of {@link ENROLLMENT_STEPS}. */
export type EnrollmentStep = (typeof ENROLLMENT_STEPS)[number];

export const MAILBOX_NOTICE_EVENTS = [
  "kit_used",
  "redemption_pending",
  "redemption_resolved",
  "seq_conflict",
  "rebind",
  "member_device_added",
] as const;
/** One of {@link MAILBOX_NOTICE_EVENTS}. */
export type MailboxNoticeEvent = (typeof MAILBOX_NOTICE_EVENTS)[number];

export const MAILBOX_NOTICE_REF_MAX_LENGTH = 128;

export const MEMBER_BROWSER_REQUEST_TTL_SECONDS = 1800;

export type MemberBrowserRequestPayload = {
  kind: "member_browser_request";
  request_id: string;
  action: "request" | "cancel";
  member_account_id: string;
  label: string;
  expires_at: UnixSeconds;
};

export function isMemberBrowserRequestPayload(
  value: unknown,
): value is MemberBrowserRequestPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  // SAFETY: the guard above establishes an object; each field remains unknown until checked below.
  const payload = value as Record<string, unknown>;
  return (
    Object.keys(payload).every((key) =>
      ["kind", "request_id", "action", "member_account_id", "label", "expires_at"].includes(key),
    ) &&
    payload.kind === "member_browser_request" &&
    isRandomId(payload.request_id) &&
    (payload.action === "request" || payload.action === "cancel") &&
    typeof payload.member_account_id === "string" &&
    payload.member_account_id.trim().length > 0 &&
    payload.member_account_id.length <= 256 &&
    typeof payload.label === "string" &&
    payload.label.trim().length > 0 &&
    payload.label.length <= 256 &&
    typeof payload.expires_at === "number" &&
    Number.isSafeInteger(payload.expires_at) &&
    payload.expires_at > 0
  );
}

export type MailboxPayload =
  | MemberBrowserRequestPayload
  | { kind: "node_redemption"; redemption: SignedStatement<"NodeRedemption"> }
  | { kind: "invite_redemption"; redemption: SignedStatement<"InviteRedemption"> }
  | { kind: "root_statement"; statements: SignedStatement[] }
  | { kind: "member_recovery"; statement: SignedStatement<"MembershipChange"> }
  | { kind: "revocation"; revocation: SignedStatement<"Revocation"> }
  | { kind: "enrollment"; request_id: string; step: EnrollmentStep; data: Record<string, unknown> }
  | { kind: "notice"; event: MailboxNoticeEvent; ref: string };

export function noticeRecipientAllowed(event: MailboxNoticeEvent, to: MailboxRecipient): boolean {
  if (to === "gateway" || to === "self") {
    return false;
  }
  if (event === "rebind") {
    return to === "owners";
  }
  return event === "seq_conflict" ? isKeyFingerprint(to) : true;
}

export function isValidNotice(event: unknown, ref: unknown): event is MailboxNoticeEvent {
  // SAFETY: widening a literal tuple to its element supertype only for the membership test.
  if (!(MAILBOX_NOTICE_EVENTS as readonly unknown[]).includes(event) || typeof ref !== "string") {
    return false;
  }
  if (ref.length === 0 || ref.length > MAILBOX_NOTICE_REF_MAX_LENGTH) {
    return false;
  }
  return (event !== "seq_conflict" && event !== "rebind") || parseSeqConflictRef(ref) !== undefined;
}

export function parseSeqConflictRef(ref: string): number | undefined {
  return /^(0|[1-9][0-9]{0,14})$/.test(ref) ? Number(ref) : undefined;
}

export const GATEWAY_MAILBOX_KINDS = [
  "member_browser_request",
  "invite_redemption",
  "node_redemption",
  "root_statement",
  "member_recovery",
  "revocation",
] as const;

export type ReportedSender = {
  account_id: string;
  email: string | null;
  display_name: string | null;
  device_fp: KeyFingerprint | null;
  reported_by: "openclaw-id";
};

export type ReportedNodeSender = {
  account_id: null;
  email: null;
  display_name: null;
  device_fp: KeyFingerprint;
  reported_by: "openclaw-id";
};

export type MailboxMessage = {
  message_id: string;
  claw_id: string;
  to: MailboxRecipient;
  from: ReportedSender | ReportedNodeSender;
  location_hint: string | null;
  payload: MailboxPayload;
  received_at: UnixSeconds;
  expires_at: UnixSeconds;
};

export const MAILBOX_MAX_PAYLOAD_BYTES = 64 * 1024;
export const MAILBOX_TTL_SECONDS = 7 * 86400;
export const MAILBOX_MAX_WAIT_SECONDS = 30;
