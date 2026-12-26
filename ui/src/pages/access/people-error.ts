import { isRecord } from "@openclaw/normalization-core/record-coerce";

export type PeopleErrorAction = "load" | "update" | "approve";

export type PeopleError = { message: string; diagnostic: string; approvalUncertain?: boolean };

export type PeopleOperationError = PeopleError & {
  target: "invite" | "nodes" | `request:${string}` | `member:${string}`;
};

const OWNER_BROWSER =
  "This browser cannot manage access to this claw. Use an approved owner browser.";
const MESSAGES: Readonly<Record<string, string>> = {
  no_owner_key: OWNER_BROWSER,
  not_owner:
    "Only the owner can see who has access. Open this page from an approved owner browser.",
  not_direct: "Use an approved owner browser to change access.",
  missing_capability: OWNER_BROWSER,
  device_keys_unusable:
    "This browser cannot approve access changes, so nothing was changed. Use another browser that is already set up for your account, such as one on a computer.",
  not_linked: "Turn on remote access on the computer that runs this claw before inviting people.",
  unconfigured:
    "Remote access is not set up for this claw. Ask the person who manages it to finish setup.",
  role_changed:
    "This role’s administrator access changed. Review the current role before continuing.",
  role_invalid:
    "Use a role name of 1–64 lowercase letters, digits, - or _, starting with a letter. Rename the role in config.",
  role_undefined:
    "That role is no longer defined on this claw. Refresh this page and choose another role.",
  sandbox_unavailable:
    "This role requires a sandbox that is not set up on this claw. Refresh this page to see what to set up.",
  membership_changed:
    "Access changed or could not be updated. Refresh this page and review the current access before trying again.",
  seq_conflict:
    "Access changed while you were making this update. Refresh this page and review the current access before trying again.",
  invite_signin_unavailable: "No invite link was created. Try again when OpenClaw ID is available.",
  invite_not_pending:
    "This request is no longer waiting for approval. Refresh this page to see its status.",
  invite_unknown: "This invitation is no longer available. Refresh this page to see its status.",
  invite_used:
    "This invitation is already in use or has been used. Refresh this page to see its status.",
  target_mismatch:
    "This update does not match the current access or invitation. Refresh this page and review the request and its allowed access before making changes.",
  expired:
    "This access approval expired. Refresh this page and review the current access before continuing.",
  not_an_owner:
    "This browser's owner access was removed. Use another approved owner browser or your recovery kit.",
  caps_escalation:
    "This browser can't give another device more owner permissions than it has. Use your recovery kit to grant them.",
  limit_reached:
    "This access request exceeds a limit. Review the error details before changing access.",
  not_yet_valid:
    "This access approval is not valid yet. Check the date and time on your device and the computer running this claw.",
};

const VERIFICATION_CODES = new Set([
  "bad_signature",
  "wrong_signer",
  "root_mismatch",
  "wrong_claw",
  "host_mismatch",
  "rollback",
  "bad_proof",
  "audience_mismatch",
]);

function stringField(value: unknown, key: string): string | undefined {
  if (isRecord(value)) {
    const field = value[key];
    return typeof field === "string" ? field : undefined;
  }
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  const details = isRecord(error) ? error.details : undefined;
  return (
    stringField(details, "code") ?? stringField(error, "code") ?? stringField(error, "gatewayCode")
  );
}

function diagnosticText(
  error: unknown,
  code: string | undefined,
  redact: (text: string) => string,
): string {
  const message = typeof error === "string" ? error : (stringField(error, "message") ?? "");
  const raw = [code, message].filter(Boolean).join(": ");
  const safe = redact(
    raw
      .replace(/\b(?:https?|wss?|openclaw-node):\/\/[^\s<>"'`]+/gi, "[redacted URL]")
      .replace(/\bOCK1(?:[\s-]*[0-9A-Z]){31,}/gi, "[redacted recovery code]")
      .replace(/[\p{Cc}\p{Cf}]/gu, " "),
  )
    .replace(/[A-Za-z0-9_+/=-]{32,}/g, "[redacted value]")
    .trim();
  return safe.length > 1200 ? `${safe.slice(0, 1199)}…` : safe;
}

export function peopleError(
  error: unknown,
  action: PeopleErrorAction,
  redact: (text: string) => string,
): PeopleError {
  const code = errorCode(error);
  const fallback =
    action === "load"
      ? "Could not load people. Refresh this page to try again."
      : action === "approve"
        ? "Could not confirm whether access was approved. Refresh this page and check the person's access before approving again."
        : "Could not confirm the access update. Refresh this page and check who has access before making another change.";
  const message =
    code && Object.hasOwn(MESSAGES, code)
      ? MESSAGES[code]!
      : code && VERIFICATION_CODES.has(code)
        ? "Access could not be verified. Do not continue with this request. Use an approved owner browser to review access to this claw."
        : fallback;
  return {
    message,
    diagnostic: diagnosticText(error, code, redact),
    ...(action === "approve" && message === fallback ? { approvalUncertain: true } : {}),
  };
}
