// The Telegram "Current message:" block. It has two projections: the inline one
// inside the inbound user-context prefix, and the self-contained carrier one that
// get-reply-run-context.ts applies to the runtime-context conversation-data fragment.
import type { TemplateContext } from "../templating.js";
import { formatContextJson } from "./channel-prompt-context.js";
import { normalizePromptMetadataString, sanitizeTranscriptText } from "./inbound-meta.text.js";

function isTelegramInboundContext(ctx: TemplateContext): boolean {
  return [ctx.OriginatingChannel, ctx.Surface, ctx.Provider].some(
    (value) => normalizePromptMetadataString(value) === "telegram",
  );
}

export function telegramReplyPreview(ctx: TemplateContext) {
  if (!isTelegramInboundContext(ctx)) {
    return undefined;
  }
  const text = ctx.ReplyToQuoteText ?? ctx.ReplyToBody;
  return text?.trim()
    ? {
        text,
        senderLabel: ctx.ReplyToSender,
        ...(ctx.ReplyToIsQuote === true ? { isQuote: true as const } : {}),
      }
    : undefined;
}

function formatCurrentMessageBlock(ctx: TemplateContext, stateBody: boolean): string | undefined {
  const preview = telegramReplyPreview(ctx);
  if (!preview) {
    return undefined;
  }
  const messageId =
    normalizePromptMetadataString(ctx.MessageSid) ??
    normalizePromptMetadataString(ctx.MessageSidFull);
  const currentBody = stateBody
    ? (sanitizeTranscriptText(ctx.agentText, "body") ??
      sanitizeTranscriptText(ctx.BodyForAgent, "body") ??
      sanitizeTranscriptText(ctx.Body, "body"))
    : undefined;
  const header = messageId ? `#${messageId}:${currentBody ? ` ${currentBody}` : ""}` : currentBody;
  let attribution: string;
  if (preview.isQuote) {
    const sender = sanitizeTranscriptText(preview.senderLabel);
    const target = sanitizeTranscriptText(ctx.ReplyToId ?? ctx.ReplyToIdFull);
    const from = sender ? ` from ${JSON.stringify(sender)}` : "";
    const ref = target ? ` (#${target})` : "";
    attribution = `[Quoted excerpt${from}${ref}: ${formatContextJson(preview.text.replaceAll("\u0000", ""))}]`;
  } else {
    const quote = sanitizeTranscriptText(preview.text, ctx.ReplyToQuoteText ? "field" : "body");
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
