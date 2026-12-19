import { describe, expect, it } from "vitest";
import {
  hasTelegramBotEndpointApiRoot,
  normalizeTelegramApiRoot,
  telegramApiEndpointId,
  telegramTopicDeliveryOwner,
  telegramTopicOwnerId,
} from "./api-root.js";

const PUBLIC_TELEGRAM_API_ROOT = "https://api.telegram.org";

describe("telegram api root", () => {
  it("defaults to the public Telegram Bot API root", () => {
    expect(normalizeTelegramApiRoot()).toBe(PUBLIC_TELEGRAM_API_ROOT);
    expect(normalizeTelegramApiRoot("  ")).toBe(PUBLIC_TELEGRAM_API_ROOT);
  });

  it("preserves public and custom topic owners without encoding the private server URL", () => {
    for (const endpoint of ["telegram", telegramApiEndpointId("https://example.org/proxy")]) {
      expect(
        telegramTopicDeliveryOwner(telegramTopicOwnerId("forum", endpoint) ?? null, false),
      ).toEqual({
        expectedApiEndpointId: endpoint,
      });
      expect(telegramTopicDeliveryOwner(telegramTopicOwnerId("dm", endpoint, 123), true)).toEqual({
        expectedApiEndpointId: endpoint,
        expectedBotUserId: 123,
      });
    }
    for (const invalid of [null, "123.telegram", "42.broken", "123.extra.segment", "00123", "0"]) {
      expect(() => telegramTopicDeliveryOwner(invalid, true)).toThrow(/topic owner/);
    }
    for (const invalid of ["123", "telegram"]) {
      expect(() => telegramTopicDeliveryOwner(invalid, false)).toThrow(/topic owner/);
    }
  });

  it("keeps custom Bot API roots without a bot-token endpoint", () => {
    expect(normalizeTelegramApiRoot("https://telegram.internal:8443/custom-bot-api/")).toBe(
      "https://telegram.internal:8443/custom-bot-api",
    );
    expect(hasTelegramBotEndpointApiRoot("https://telegram.internal:8443/custom-bot-api/")).toBe(
      false,
    );
  });

  it("keeps bot-prefixed route names without a token", () => {
    expect(normalizeTelegramApiRoot("https://proxy.example.com/bot123456")).toBe(
      "https://proxy.example.com/bot123456",
    );
  });
});
