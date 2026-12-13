import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { ReplyToPreview } from "./user-turn-input.types.js";

const REPLY_PREVIEW_TEXT_MAX_CHARS = 2000;
const REPLY_PREVIEW_SENDER_MAX_CHARS = 200;

export function cleanReplyText(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const text = value.replace(/\p{Cc}/gu, (ch) => (ch === "\n" || ch === "\t" ? ch : ""));
  return text.trim() ? text : undefined;
}

export function readReplyToPreview(value: unknown): ReplyToPreview | undefined {
  const preview = asOptionalRecord(value);
  const text = cleanReplyText(preview?.text);
  if (!text) {
    return undefined;
  }
  const isQuote = preview?.isQuote === true;
  const sender = cleanReplyText(preview?.senderLabel)?.trim();
  return {
    text: truncateUtf16Safe(isQuote ? text : text.trim(), REPLY_PREVIEW_TEXT_MAX_CHARS),
    ...(isQuote ? { isQuote: true } : {}),
    ...(sender ? { senderLabel: truncateUtf16Safe(sender, REPLY_PREVIEW_SENDER_MAX_CHARS) } : {}),
  };
}
