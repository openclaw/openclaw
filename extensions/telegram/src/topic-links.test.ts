import { describe, expect, it } from "vitest";
import { parseTelegramTopicImport } from "./topic-links.js";

describe("Telegram topic links", () => {
  const chat = "-1012345678901";
  it.each([
    "42",
    "https://t.me/c/12345678901/42",
    "t.me/c/12345678901/42/99",
    "https://t.me/c/12345678901/99?thread=42",
    "https://t.me/PublicForum/42",
    "t.me/publicforum/42/99",
    "https://t.me/PUBLICFORUM/99?thread=42",
  ])("resolves %s within the selected forum", (input) => {
    expect(parseTelegramTopicImport(input, chat, "PublicForum")).toBe(42);
  });

  it.each([
    "0",
    "01",
    "4.2",
    "42:topic:7",
    "9007199254740992",
    "https://t.me/c/12345678900/42",
    "t.me/anotherforum/42",
    "https://t.me/c/12345678901/42/99?thread=72",
    "https://t.me/publicforum/99?comment=42",
    "https://t.me/publicforum/99?thread=42&thread=71",
    "https://t.me.example/publicforum/42",
    "https://t.me/publicforum/99?thread=0",
    "https://t.me/publicforum/42/9007199254740992",
  ])("rejects malformed or unrelated addresses %s", (input) => {
    expect(parseTelegramTopicImport(input, chat, "PublicForum")).toBeUndefined();
  });

  it("requires a verified username for public links", () => {
    expect(parseTelegramTopicImport("https://t.me/publicforum/42", chat)).toBeUndefined();
  });

  it("accepts only IDs for private bot chats", () => {
    expect(parseTelegramTopicImport("42", "123")).toBe(42);
    expect(
      parseTelegramTopicImport("https://t.me/publicforum/42", "123", "PublicForum"),
    ).toBeUndefined();
  });
});
