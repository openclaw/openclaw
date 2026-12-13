import { describe, expect, it } from "vitest";
import type { TemplateContext } from "../templating.js";
import {
  formatTelegramCurrentMessageContext,
  telegramReplyPreview,
  projectTelegramCurrentMessageCarrier,
} from "./inbound-meta.current-message.js";
import { buildInboundUserContext } from "./inbound-meta.js";

// The carrier projection of the inbound user-context prefix, as reply preparation
// (get-reply-run-context.ts) builds it for the separate runtime-context carrier.
function buildCarrierContext(ctx: TemplateContext): string {
  return projectTelegramCurrentMessageCarrier(
    buildInboundUserContext(ctx, { timezone: "utc" }).text,
    ctx,
  );
}

describe("projectTelegramCurrentMessageCarrier — Telegram current-message carrier", () => {
  it.each([undefined, "", "  \n\t", "\0"])(
    "falls back to an ordinary Telegram reply without selected text (%j)",
    (selected) => {
      const ctx = {
        Provider: "telegram",
        ReplyToIsQuote: true,
        ReplyToQuoteText: selected,
        ReplyToBody: "Original message",
      };
      expect(telegramReplyPreview(ctx)).toMatchObject({ text: "Original message" });
      expect(telegramReplyPreview(ctx)).not.toHaveProperty("isQuote");
      expect(formatTelegramCurrentMessageContext(ctx)).toContain(
        '[Replying to: "Original message"]',
      );
    },
  );

  it("bounds a quoted selection on Unicode boundaries and represents anonymous replies without a sender", () => {
    const text = "🦞".repeat(1500) + "end";
    const block = formatTelegramCurrentMessageContext({
      Provider: "telegram",
      ReplyToIsQuote: true,
      ReplyToQuoteText: text,
      ReplyToId: "section ]\nB",
    });
    const data = JSON.parse(block!.split("\n")[1]!.slice("[Quoted excerpt: ".length, -1));
    expect(data).toMatchObject({ message_id: "section ]\nB" });
    expect(data).not.toHaveProperty("sender_label");
    expect(data.text.length).toBeLessThanOrEqual(2000);
    expect(data.text.isWellFormed()).toBe(true);
    expect(data.text.endsWith("end")).toBe(true);
  });
  it("states the current message body inside the Telegram current-message block", () => {
    const body = "What's the end result?";
    const text = buildCarrierContext({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      MessageSid: "34974",
      ReplyToId: "34971",
      ReplyToBody: "The full message should not be preferred.",
      ReplyToQuoteText: " selected quote\n",
      SenderName: "obviyus",
      Timestamp: Date.UTC(2026, 4, 10, 17, 8),
      agentText: body,
      Body: body,
      BodyForAgent: body,
    } as TemplateContext);

    // The carrier is separate from the live user body. Check that this block
    // contains both the quoted reply target and the canonical current body.
    // This assertion checks the projected text, not the model's response.
    expect(text).toContain(`Current message:\n[Replying to: "selected quote"]\n#34974: ${body}`);
    const currentMessageBlock = text.split("Current message:").at(-1) ?? "";
    expect(currentMessageBlock.trimEnd().endsWith("#34974:")).toBe(false);
  });
  it("preserves the bare Telegram current-message header when the turn has no body", () => {
    const text = buildCarrierContext({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      MessageSid: "34974",
      ReplyToId: "34971",
      ReplyToQuoteText: " selected quote\n",
      SenderName: "obviyus",
    } as TemplateContext);

    expect(text).toContain('Current message:\n[Replying to: "selected quote"]\n#34974:');
    expect(text.trimEnd().endsWith("#34974:")).toBe(true);
  });

  it("states the current body without a header when the Telegram turn has no message id", () => {
    // Before the carrier fix this block rendered as quote-only: no header line and
    // no body. The body now stands where the header would be, so a turn without a
    // message id is still self-contained rather than silently bodyless.
    const text = buildCarrierContext({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      ReplyToId: "34971",
      ReplyToQuoteText: " selected quote\n",
      SenderName: "obviyus",
      Body: "ship it",
    } as TemplateContext);

    expect(text).toContain('Current message:\n[Replying to: "selected quote"]\nship it');
    expect(text).not.toMatch(/#\S*:/);
  });

  it("prefers agentText and collapses whitespace for the Telegram current-message body", () => {
    const text = buildCarrierContext({
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      ChatType: "group",
      MessageSid: "34974",
      ReplyToId: "34971",
      ReplyToQuoteText: " selected quote\n",
      SenderName: "obviyus",
      agentText: "agent\n\n  text",
      BodyForAgent: "body for agent",
      Body: "raw body",
    } as TemplateContext);

    expect(text).toContain('Current message:\n[Replying to: "selected quote"]\n#34974: agent text');
    expect(text).not.toContain("body for agent");
    expect(text).not.toContain("raw body");
  });
});
