import { describe, expect, it } from "vitest";
import { resolveTelegramBatchSenderId } from "./bot-handlers.debounce-key.js";

describe("resolveTelegramBatchSenderId", () => {
  const chat = { id: -100 };

  it.each([
    {
      name: "sending chat over a bot author",
      msg: { from: { id: 7 }, sender_chat: { id: -200 }, chat },
    },
    { name: "sending chat without an author", msg: { sender_chat: { id: -200 }, chat } },
  ])("matches a channel post by its $name", ({ msg }) => {
    expect(resolveTelegramBatchSenderId(msg, true)).toBe("-200");
  });

  it("falls back to the channel for a post with neither sender field", () => {
    expect(resolveTelegramBatchSenderId({ chat }, true)).toBe("-100");
  });

  it("keeps the author for an ordinary message", () => {
    expect(
      resolveTelegramBatchSenderId({ from: { id: 7 }, sender_chat: { id: -200 }, chat }, false),
    ).toBe("7");
    expect(resolveTelegramBatchSenderId({ chat }, false)).toBe("");
  });
});
