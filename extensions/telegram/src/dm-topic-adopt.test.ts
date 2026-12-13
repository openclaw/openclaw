// Covers the edge cases of adopting a root DM message into the topic a client just created.
import type { Message } from "grammy/types";
import { describe, expect, it } from "vitest";
import { resolveTelegramMessageThreadSpec, withResolvedTelegramForumFlag } from "./bot/helpers.js";
import { adoptTelegramDmTopicUpdate, createTelegramDmTopicAdoptState } from "./dm-topic-adopt.js";

const user = { id: 1001, is_bot: false, first_name: "User" };
const privateChat = { id: 1001, type: "private" as const, first_name: "User" };

function topicCreated(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 500,
    date: 1_760_000_000,
    chat: privateChat,
    from: user,
    message_thread_id: 500,
    is_topic_message: true,
    forum_topic_created: { name: "hello", icon_color: 0, is_name_implicit: true },
    ...overrides,
  } as Message;
}

function rootMessage(overrides: Partial<Message> = {}): Message {
  return {
    message_id: 501,
    date: 1_760_000_000,
    chat: privateChat,
    from: user,
    text: "hello",
    ...overrides,
  } as Message;
}

function adoption() {
  const state = createTelegramDmTopicAdoptState();
  const deliver = (message: Message) => adoptTelegramDmTopicUpdate({ message }, state);
  return { state, deliver };
}

describe("adoptTelegramDmTopicUpdate", () => {
  it("keeps the adopted topic on normalized message copies but not in serialized JSON", () => {
    const { deliver } = adoption();
    deliver(topicCreated());
    const message = rootMessage();
    expect(deliver(message)).toBe(500);
    // Inbound normalization spreads a private message without `is_forum` into a copy.
    const normalized = withResolvedTelegramForumFlag(message, false);
    expect(normalized).not.toBe(message);
    expect(resolveTelegramMessageThreadSpec(normalized)).toEqual({ id: 500, scope: "dm" });
    // Durable rows carry the fact as explicit payload metadata, never as message state.
    expect(JSON.stringify(message)).toBe(JSON.stringify(rootMessage()));
    expect(resolveTelegramMessageThreadSpec(structuredClone(message))).toEqual({ scope: "dm" });
  });

  it("does not adopt when the first message arrives inside the topic", () => {
    const { state, deliver } = adoption();
    deliver(topicCreated());
    expect(
      deliver(rootMessage({ message_thread_id: 500, is_topic_message: true })),
    ).toBeUndefined();
    // The service message is spent: a redelivered copy must not rearm the window.
    deliver(topicCreated());
    expect(state.pending.size).toBe(0);
    expect(deliver(rootMessage({ message_id: 502 }))).toBeUndefined();
  });

  it("adopts within the window and ignores later root messages", () => {
    const { deliver } = adoption();
    deliver(topicCreated());
    expect(deliver(rootMessage({ date: 1_760_000_000 + 4 }))).toBeUndefined();
    expect(deliver(rootMessage({ message_id: 502, date: 1_760_000_000 + 3 }))).toBe(500);
  });

  it("ignores messages older than the topic creation", () => {
    const { deliver } = adoption();
    deliver(topicCreated());
    expect(deliver(rootMessage({ message_id: 499 }))).toBeUndefined();
    expect(deliver(rootMessage({ date: 1_760_000_000 - 1 }))).toBeUndefined();
  });

  it("ignores topics created by the bot or another user", () => {
    const { deliver } = adoption();
    deliver(topicCreated({ from: { id: 42, is_bot: true, first_name: "Bot" } }));
    expect(deliver(rootMessage())).toBeUndefined();

    deliver(topicCreated());
    expect(
      deliver(rootMessage({ from: { id: 2002, is_bot: false, first_name: "Other" } })),
    ).toBeUndefined();
  });

  it("leaves group chats alone", () => {
    const { state, deliver } = adoption();
    const groupChat = {
      id: -100123,
      type: "supergroup" as const,
      title: "Group",
      is_forum: true as const,
    };
    deliver(topicCreated({ chat: groupChat }));
    expect(deliver(rootMessage({ chat: groupChat }))).toBeUndefined();
    expect(state.pending.size).toBe(0);
  });

  it("does not rearm the window when the consumed service message is resolved again", () => {
    const { state, deliver } = adoption();
    const created = topicCreated();
    deliver(created);
    expect(deliver(rootMessage())).toBe(500);
    // Drain inspection resolves the same service update again.
    deliver(created);
    deliver(topicCreated());
    expect(state.pending.size).toBe(0);
    expect(deliver(rootMessage({ message_id: 502 }))).toBeUndefined();
  });

  it("bounds the pending and consumed caches", () => {
    const { state, deliver } = adoption();
    for (let i = 0; i < 600; i += 1) {
      const chat = { id: 10_000 + i, type: "private" as const, first_name: "U" };
      const from = { id: 10_000 + i, is_bot: false, first_name: "U" };
      deliver(topicCreated({ chat, from }));
      deliver(rootMessage({ chat, from }));
    }
    expect(state.pending.size).toBe(0);
    expect(state.consumed.size).toBeLessThanOrEqual(512);
    expect(state.adopted.size).toBeLessThanOrEqual(512);
  });
});
