import { describe, expect, it } from "vitest";
import type { TemplateContext } from "../templating.js";
import { projectTelegramCurrentMessageCarrier } from "./inbound-meta.current-message.js";
import { buildInboundUserContext } from "./inbound-meta.js";

function buildCarrierContext(ctx: TemplateContext): string {
  return projectTelegramCurrentMessageCarrier(
    buildInboundUserContext(ctx, { timezone: "utc" }).text,
    ctx,
  );
}

describe("projectTelegramCurrentMessageCarrier — Telegram current-message carrier", () => {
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
