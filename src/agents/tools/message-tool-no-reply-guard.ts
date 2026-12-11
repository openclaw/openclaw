/** Pre-send guard: the silent-reply control token is never channel content. */
import { isSilentReplyText } from "../../auto-reply/tokens.js";
import { hasSanitizedSendPayloadContent } from "./message-tool-visible-content.js";

/** Text fields a send may carry as its visible message body. */
const CONTROL_TOKEN_TEXT_FIELDS = ["message", "text", "content", "caption", "SendMessage"] as const;

/** Tool-result reason code for refused exact-`NO_REPLY` sends. */
export const NO_REPLY_SEND_SUPPRESSION_REASON = "no_reply_control_token";

/**
 * True when a send's only visible payload is text that is exactly the
 * silent-reply control token (whole-string, trimmed, case-insensitive).
 * Any other visible text, media, attachment, inline buffer, or rich payload
 * keeps the send deliverable: only a payload that could leak the bare token
 * is refused.
 */
export function isNoReplyOnlyTextSendPayload(params: Record<string, unknown>): boolean {
  let sawControlTokenText = false;
  for (const field of CONTROL_TOKEN_TEXT_FIELDS) {
    const value = params[field];
    if (typeof value !== "string" || value.trim().length === 0) {
      continue;
    }
    if (!isSilentReplyText(value)) {
      // Any sibling text field with real content makes this a visible send.
      return false;
    }
    sawControlTokenText = true;
  }
  if (!sawControlTokenText) {
    return false;
  }
  const textFreeParams = { ...params };
  for (const field of CONTROL_TOKEN_TEXT_FIELDS) {
    delete textFreeParams[field];
  }
  return !hasSanitizedSendPayloadContent(textFreeParams);
}
