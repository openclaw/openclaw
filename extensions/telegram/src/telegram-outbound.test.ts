// Telegram tests cover telegram outbound plugin behavior.
import { describe, expect, it } from "vitest";
import { telegramOutbound } from "./outbound-adapter.js";
import { clearTelegramRuntimeForTest as clearTelegramRuntime } from "./runtime.test-support.js";

describe("telegramPlugin outbound", () => {
  const limit = (
    cfg: Parameters<NonNullable<typeof telegramOutbound.resolveEffectiveTextChunkLimit>>[0]["cfg"],
    accountId = "default",
  ) => telegramOutbound.resolveEffectiveTextChunkLimit?.({ cfg, accountId, fallbackLimit: 4000 });
  it("resolves the rich-message delivery limit", () => {
    expect(limit({})).toBe(4000);
    expect(limit({ channels: { telegram: { richMessages: true } } })).toBe(32768);
  });

  it("preserves a selected account's lower rich-message limit", () => {
    const rich = { richMessages: true, textChunkLimit: 1200 };
    expect(limit({ channels: { telegram: { accounts: { rich } } } }, "rich")).toBe(1200);
  });

  it("strips GLM arg_key shadow XML and keeps a finished literal marker", () => {
    clearTelegramRuntime();
    const shadow =
      "Visible\n<tool_call>exec<arg_key>command</arg_key><arg_value>echo redacted</arg_value></tool_call>\nDone.";
    const literal = "Use <tool_call>exec<arg_key> literally. Example: `</arg_key>`.";
    const cfg = { channels: { telegram: { richMessages: true } } };
    expect(telegramOutbound.sanitizeText?.({ text: shadow, payload: { text: shadow } })).toBe(
      "Visible\n\nDone.",
    );
    expect(
      telegramOutbound.sanitizeText?.({
        text: literal,
        payload: { text: literal },
        cfg,
        accountId: "default",
      }),
    ).toBe(literal);
  });
});
