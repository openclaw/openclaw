import type { TemplateContext } from "../templating.js";
import { formatContextJson } from "./channel-prompt-context.js";
import {
  normalizePromptMetadataString,
  sanitizePromptBody,
  sanitizeTranscriptText,
} from "./inbound-meta.text.js";

function isTelegramInboundContext(ctx: TemplateContext): boolean {
  return [ctx.OriginatingChannel, ctx.Surface, ctx.Provider].some(
    (value) => normalizePromptMetadataString(value) === "telegram",
  );
}

export function formatTelegramReply(
  ctx: TemplateContext,
  mode: "excerpt-only" | "reply",
): string | undefined {
  if (!isTelegramInboundContext(ctx)) {
    return undefined;
  }
  const selections = ctx.BufferedQuoteTexts ?? (ctx.ReplyToIsQuote ? [ctx.ReplyToQuoteText] : []);
  const excerpts = selections.flatMap((text) => {
    const selected = sanitizePromptBody(text);
    return selected?.trim() ? [`[Quoted excerpt: ${formatContextJson(selected)}]`] : [];
  });
  if (excerpts.length) {
    return excerpts.join("\n");
  }
  if (mode === "excerpt-only") {
    return undefined;
  }
  const quote =
    sanitizeTranscriptText(ctx.ReplyToQuoteText) ?? sanitizeTranscriptText(ctx.ReplyToBody, "body");
  return quote ? `[Replying to: ${JSON.stringify(quote)}]` : undefined;
}

function formatCurrentMessageBlock(ctx: TemplateContext, stateBody: boolean): string | undefined {
  const reply = formatTelegramReply(ctx, "reply");
  if (!reply) {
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
  return ["Current message:", reply, header].filter((line) => line !== undefined).join("\n");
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
