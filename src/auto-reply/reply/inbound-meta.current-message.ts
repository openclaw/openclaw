import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
// The Telegram "Current message:" block. It has two projections: the inline one
// inside the inbound user-context prefix, and the self-contained carrier one that
// get-reply-run-context.ts applies to the runtime-context conversation-data fragment.
import { cleanReplyText } from "../../sessions/reply-preview.js";
import type { TemplateContext } from "../templating.js";
import { formatContextJson } from "./channel-prompt-context.js";
import {
  MAX_UNTRUSTED_TRANSCRIPT_FIELD_CHARS,
  normalizePromptMetadataString,
  sanitizeTranscriptText,
  sanitizePromptBody,
  truncateBodyHeadTail,
} from "./inbound-meta.text.js";

export function isTelegramInboundContext(ctx: TemplateContext): boolean {
  return [ctx.OriginatingChannel, ctx.Surface, ctx.Provider].some(
    (value) => normalizePromptMetadataString(value) === "telegram",
  );
}

function boundedMetadata(value: unknown): string | undefined {
  const text = normalizePromptMetadataString(cleanReplyText(value));
  return text ? truncateUtf16Safe(text, MAX_UNTRUSTED_TRANSCRIPT_FIELD_CHARS) : undefined;
}

export function telegramReplyPreview(ctx: TemplateContext) {
  if (!isTelegramInboundContext(ctx)) {
    return undefined;
  }
  const selection = cleanReplyText(ctx.ReplyToQuoteText);
  const text = selection ?? cleanReplyText(ctx.ReplyToBody);
  return text
    ? {
        text,
        senderLabel: boundedMetadata(ctx.ReplyToSender),
        ...(selection && ctx.ReplyToIsQuote === true ? { isQuote: true as const } : {}),
      }
    : undefined;
}

function formatCurrentMessageBlock(ctx: TemplateContext, stateBody: boolean): string | undefined {
  const preview = telegramReplyPreview(ctx);
  if (!preview) {
    return undefined;
  }
  const rawId = boundedMetadata(ctx.MessageSid) ?? boundedMetadata(ctx.MessageSidFull);
  const messageId = rawId && (/^[0-9]+$/u.test(rawId) ? rawId : formatContextJson(rawId));
  const currentBody = stateBody
    ? (sanitizeTranscriptText(ctx.agentText, "body") ??
      sanitizeTranscriptText(ctx.BodyForAgent, "body") ??
      sanitizeTranscriptText(ctx.Body, "body"))
    : undefined;
  const header = messageId ? `#${messageId}:${currentBody ? ` ${currentBody}` : ""}` : currentBody;
  let attribution: string;
  if (preview.isQuote) {
    attribution = `[Quoted excerpt: ${formatContextJson({
      message_id: boundedMetadata(ctx.ReplyToId) ?? boundedMetadata(ctx.ReplyToIdFull),
      sender_label: preview.senderLabel,
      text: truncateBodyHeadTail(sanitizePromptBody(preview.text) ?? ""),
    })}]`;
  } else {
    const quote = sanitizeTranscriptText(preview.text, "body");
    if (!quote) {
      return undefined;
    }
    attribution = `[Replying to: ${JSON.stringify(quote)}]`;
  }
  return ["Current message:", attribution, header].filter((line) => line !== undefined).join("\n");
}

/**
 * Inline projection: a bare "#<id>:" header. Inline consumers (the CLI runner
 * and every other reader of `CurrentInboundPromptContext.text`) join it to the
 * complete, unsanitized user body with the " " prompt joiner, so the header must
 * not restate the body.
 */
export function formatTelegramCurrentMessageContext(ctx: TemplateContext): string | undefined {
  return formatCurrentMessageBlock(ctx, false);
}

/**
 * Carrier projection of the inbound user context. The runtime-context carrier
 * ships as its own model-facing message while the live body arrives as a
 * separate user turn, so no joiner completes the header there. This projection
 * includes the canonical body in the carrier, sanitized like every other
 * transcript projection; bodyless turns keep the bare header.
 * The block is always the last one in the prefix,
 * so only that trailing block is swapped; any other input is returned unchanged.
 */
export function projectTelegramCurrentMessageCarrier(
  inboundUserContext: string,
  ctx: TemplateContext,
): string {
  const inline = formatCurrentMessageBlock(ctx, false);
  const carrier = formatCurrentMessageBlock(ctx, true);
  if (!inline || !carrier || carrier === inline || !inboundUserContext.endsWith(inline)) {
    return inboundUserContext;
  }
  return `${inboundUserContext.slice(0, inboundUserContext.length - inline.length)}${carrier}`;
}
