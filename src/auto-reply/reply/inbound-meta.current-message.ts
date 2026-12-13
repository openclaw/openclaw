import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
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

export function formatTelegramCurrentMessageContext(ctx: TemplateContext): string | undefined {
  return formatCurrentMessageBlock(ctx, false);
}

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
