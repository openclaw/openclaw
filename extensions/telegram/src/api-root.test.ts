// Telegram tests cover api root plugin behavior.
import { describe, expect, it } from "vitest";
import {
  hasTelegramBotEndpointApiRoot,
  normalizeTelegramApiRoot,
  usesLocalTelegramMedia,
} from "./api-root.js";

const PUBLIC_TELEGRAM_API_ROOT = "https://api.telegram.org";

describe("telegram api root", () => {
  it.each(["127.0.0.1", "localhost", "[::1]", "[::ffff:7f00:1]", "[::ffff:127.0.0.1]"])(
    "extends local media deadlines only with trusted roots on %s",
    (host) => {
      const root = `http://${host}:8081`;
      expect(usesLocalTelegramMedia(root, ["/trusted"])).toBe(true);
      expect(usesLocalTelegramMedia(root, [])).toBe(false);
    },
  );
  it.each([
    undefined,
    "not a url",
    PUBLIC_TELEGRAM_API_ROOT,
    "http://[::ffff:c000:201]",
    "http://localhost.example",
    "file://localhost/path",
  ])("keeps the normal budget for %s", (root) => {
    expect(usesLocalTelegramMedia(root, ["/trusted"])).toBe(false);
  });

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
});
