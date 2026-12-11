// Telegram tests cover api root plugin behavior.
import { describe, expect, it } from "vitest";
import {
  hasTelegramBotEndpointApiRoot,
  isSelfHostedTelegramApiRequest,
  normalizeTelegramApiRoot,
} from "./api-root.js";

const PUBLIC_TELEGRAM_API_ROOT = "https://api.telegram.org";

describe("telegram api root", () => {
  it("defaults to the public Telegram Bot API root", () => {
    expect(normalizeTelegramApiRoot()).toBe(PUBLIC_TELEGRAM_API_ROOT);
    expect(normalizeTelegramApiRoot("  ")).toBe(PUBLIC_TELEGRAM_API_ROOT);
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

  it("recognizes self-hosted Bot API requests", () => {
    expect(isSelfHostedTelegramApiRequest("https://api.telegram.org/bot123:abc/getFile")).toBe(
      false,
    );
    expect(isSelfHostedTelegramApiRequest(new URL("https://api.telegram.org/bot1:x/getMe"))).toBe(
      false,
    );
    expect(isSelfHostedTelegramApiRequest("http://127.0.0.1:8081/bot123:abc/getFile")).toBe(true);
    expect(
      isSelfHostedTelegramApiRequest(new Request("https://telegram.internal:8443/custom/getFile")),
    ).toBe(true);
    // An input without a host cannot be attributed to a self-hosted server.
    expect(isSelfHostedTelegramApiRequest("/bot123:abc/getFile")).toBe(false);
    expect(isSelfHostedTelegramApiRequest(null)).toBe(false);
  });
});
