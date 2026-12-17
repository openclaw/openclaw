import { describe, expect, it } from "vitest";
import {
  parseTelegramTopicConversation,
  resolveTelegramStoredConversation,
  telegramTargetForAccount,
} from "./topic-conversation.js";

it.each([
  ["channel:-1001", "-1001"],
  ["CHANNEL:-1001:77", "-1001:77"],
  ["tg:work:channel:-1001:Topic:77", "-1001:topic:77"],
  ["telegram:work:channel:-1001:direct-topic:77", "-1001:direct-topic:77"],
  ["telegram:other:channel:-1001:topic:77", undefined],
  ["work:work:channel:-1001:77", undefined],
  ["channel:77", "channel:77"],
  ["channel:topic:77", "channel:topic:77"],
  ["tg:work:channel:77", "channel:77"],
  ["tg:other:channel:77", undefined],
  ["channel:42001:topic:77", undefined],
  ["channel:@other:77", undefined],
  ["@channel:77", "@channel:77"],
] as const)("normalizes channel addresses within one Telegram account for %s", (input, target) => {
  expect(telegramTargetForAccount(input, "work")).toBe(target);
});

it.each(["builds:77", "builds:topic:77", "tg:builds:Topic:77", "telegram:builds:77"])(
  "preserves a bare username as the topic parent in %s",
  (target) => {
    for (const accountId of ["builds", "work"]) {
      expect(resolveTelegramStoredConversation({ target }, accountId, false)).toMatchObject({
        chatId: "builds",
        threadSpec: { scope: "forum", id: 77 },
      });
    }
    expect(telegramTargetForAccount("builds:-1001:topic:77", "work")).toBeUndefined();
    expect(telegramTargetForAccount("builds:456:topic:77", "builds")).toBe("456:topic:77");
    expect(telegramTargetForAccount("builds:@other:77", "work")).toBeUndefined();
  },
);

it("keeps channel as the account for qualified private peers", () => {
  expect(telegramTargetForAccount("channel:42001:topic:77", "channel")).toBe("42001:topic:77");
  expect(telegramTargetForAccount("channel:@other:77", "channel")).toBe("@other:77");
});

describe("parseTelegramTopicConversation", () => {
  it.each([
    { conversationId: "-1001234567890:topic:42" },
    { conversationId: "42", parentConversationId: "-1001234567890" },
  ])("parses forum topic %j", (input) => {
    expect(parseTelegramTopicConversation(input)).toEqual({
      chatId: "-1001234567890",
      thread: { id: 42, scope: "forum" },
      canonicalConversationId: "-1001234567890:topic:42",
    });
  });

  it.each([
    { conversationId: "456:topic:42" },
    { conversationId: "42", parentConversationId: "456" },
  ])("keeps private bot topics distinct from forum and channel inbox topics for %j", (input) => {
    expect(parseTelegramTopicConversation(input)).toEqual({
      chatId: "456",
      thread: { id: 42, scope: "dm" },
      canonicalConversationId: "456:topic:42",
    });
  });

  it("keeps direct-message and forum topics with the same numeric id distinct", () => {
    expect(
      parseTelegramTopicConversation({
        conversationId: "-1001234567890:direct-topic:42",
      }),
    ).toEqual({
      chatId: "-1001234567890",
      thread: { id: 42, scope: "direct-messages" },
      canonicalConversationId: "-1001234567890:direct-topic:42",
    });
  });

  it("returns null when neither shape matches", () => {
    expect(
      parseTelegramTopicConversation({
        conversationId: "not-a-topic",
      }),
    ).toBeNull();
  });
});
