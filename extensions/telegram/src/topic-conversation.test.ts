import { describe, expect, it } from "vitest";
import { parseTelegramTopicConversation } from "./topic-conversation.js";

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
