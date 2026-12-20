import type { TemplateContext } from "../templating.js";
import { normalizePromptMetadataString, sanitizeTranscriptText } from "./inbound-meta.text.js";

function isTelegramInboundContext(ctx: TemplateContext): boolean {
  return [ctx.OriginatingChannel, ctx.Surface, ctx.Provider].some(
    (value) => normalizePromptMetadataString(value) === "telegram",
  );
}

function formatCurrentMessageBlock(ctx: TemplateContext, stateBody: boolean): string | undefined {
  if (!isTelegramInboundContext(ctx)) {
    return undefined;
  }
  const quote =
    sanitizeTranscriptText(ctx.ReplyToQuoteText) ?? sanitizeTranscriptText(ctx.ReplyToBody, "body");
  if (!quote) {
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
  return ["Current message:", `[Replying to: ${JSON.stringify(quote)}]`, header]
    .filter((line) => line !== undefined)
    .join("\n");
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
