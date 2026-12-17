import { createHash } from "node:crypto";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  getTopicMetadata,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

describe("topic-name-cache", () => {
  let state: OpenClawTestState;

  beforeEach(async () => {
    state = await createOpenClawTestState({
      prefix: "telegram-topic-names-",
      layout: "state-only",
      applyEnv: true,
    });
    setTelegramPluginStateRuntimeForTests();
    resetTelegramTopicNameCacheForTest();
  });

  afterEach(async () => {
    resetTelegramTopicNameCacheForTest();
    clearTelegramRuntimeForTest();
    resetPluginStateStoreForTests();
    await state.cleanup();
  });

  it("retains status while waiting for a topic name", async () => {
    await updateTopicMetadata(-100123, 42, { name: "Deployments", creatorUserId: 7 });
    await updateTopicMetadata(-100123, 42, { name: "CI/CD" });
    await updateTopicMetadata(-100123, 42, { closed: true });
    await updateTopicMetadata(-100123, 43, { closed: true });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicMetadata(-100123, 42)).resolves.toMatchObject({
      name: "CI/CD",
      creatorUserId: 7,
      closed: true,
    });
    const unnamed = await getTopicMetadata(-100123, 43);
    expect(unnamed?.closed).toBe(true);
    expect(unnamed?.name).toBeUndefined();
  });

  it.each(["", "789"])(
    "retains an icon edit %j received before the title across restart",
    async (icon) => {
      const chat = { id: 42, type: "private" as const, first_name: "User" };
      const params = { scope: "partial", threadId: 7 };
      await resolveTelegramForumTopicMetadata({
        ...params,
        msg: { message_id: 8, date: 2, chat, forum_topic_edited: { icon_custom_emoji_id: icon } },
      });
      resetTelegramTopicNameCacheForTest();
      resetPluginStateStoreForTests();
      const recovered = await resolveTelegramForumTopicMetadata({
        ...params,
        msg: {
          message_id: 9,
          date: 3,
          chat,
          reply_to_message: {
            message_id: 7,
            date: 1,
            chat,
            forum_topic_created: {
              name: "Builds",
              icon_color: 7322096,
              icon_custom_emoji_id: "123",
            },
          },
        },
      });
      expect(recovered.topicName).toBe("Builds");
      const topic = await getTopicMetadata(42, 7, params.scope);
      expect(topic?.iconCustomEmojiId).toBe(icon || undefined);
      expect(topic?.iconColor).toBe(7322096);
    },
  );

  it.each([
    { chatId: 42, messageId: 8, implicit: false },
    { chatId: 42, messageId: 8, implicit: true },
    { chatId: 43, messageId: 7, implicit: false },
    { chatId: 43, messageId: 8, replyThreadId: 7, implicit: false },
    { chatId: 42, messageId: 7, replyThreadId: 8, implicit: false },
    { chatId: 42, messageId: 7, replyThreadId: 8, implicit: true },
  ])(
    "ignores a foreign creation reply ($chatId, $messageId, thread $replyThreadId, implicit $implicit)",
    async ({ chatId, messageId, replyThreadId, implicit }) => {
      const chat = { id: 42, type: "private" as const, first_name: "User" };
      const scope = "current";
      await updateTopicMetadata(chat.id, 7, { closed: true, iconCustomEmojiId: "456" }, scope);
      const result = await resolveTelegramForumTopicMetadata({
        scope,
        threadId: 7,
        msg: {
          message_id: 9,
          date: 2,
          chat,
          text: "Continue",
          reply_to_message: {
            message_id: messageId,
            message_thread_id: replyThreadId,
            date: 1,
            chat: { ...chat, id: chatId },
            from: { id: 55, is_bot: false, first_name: "Other" },
            forum_topic_created: {
              name: "Elsewhere",
              icon_color: 7322096,
              icon_custom_emoji_id: "123",
              ...(implicit ? { is_name_implicit: true as const } : {}),
            },
          },
        },
      });
      expect(result).toEqual({
        topicName: undefined,
        nameSource: undefined,
        creatorUserId: undefined,
      });
      resetTelegramTopicNameCacheForTest();
      const current = await getTopicMetadata(chat.id, 7, scope);
      expect(current).toMatchObject({ closed: true, iconCustomEmojiId: "456" });
      expect(current?.iconColor).toBeUndefined();
      expect(current?.name).toBeUndefined();
    },
  );

  it.each([
    { message_id: 7 },
    { message_id: 8, message_thread_id: 7, is_topic_message: true as const },
  ])(
    "does not revive an old automatic DM name from creation message $message_id after eviction",
    async (service) => {
      const chat = { id: 42, type: "private" as const, first_name: "User" };
      const recovered = await resolveTelegramForumTopicMetadata({
        msg: {
          message_id: 9,
          date: 2,
          chat,
          text: "follow up",
          reply_to_message: {
            ...service,
            date: 1,
            chat,
            forum_topic_created: { name: "Old draft", icon_color: 7322096, is_name_implicit: true },
          },
        },
        scope: "expired",
        threadId: 7,
      });
      expect(recovered.topicName).toBeUndefined();
      expect(recovered.nameSource).toBe("quoted");
      expect(await getTopicMetadata(42, 7, "expired")).toBeUndefined();
    },
  );

  it("keeps existing General metadata across a visibility update and store reopen", async () => {
    const scope = "general-upgrade";
    const chat = { id: -1001, type: "supergroup" as const, title: "Build" };
    // Use the previous store API and key format so the reader cannot seed its own fixture.
    const hash = createHash("sha256").update(scope).digest("hex").slice(0, 16);
    const cache = createPluginStateKeyedStoreForTests("telegram", {
      namespace: `telegram.topic-name-cache.${hash}`,
      maxEntries: 2048,
    });
    const saved = {
      name: "Builds",
      creatorUserId: 42,
      iconColor: 7322096,
      iconCustomEmojiId: "123",
      closed: true,
    };
    await cache.register("-1001:1", { ...saved, updatedAt: 1 });
    resetPluginStateStoreForTests();
    await resolveTelegramForumTopicMetadata({
      scope,
      threadId: 1,
      msg: { message_id: 2, date: 1, chat, general_forum_topic_hidden: {} },
    });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    expect(await getTopicMetadata(chat.id, 1, scope)).toMatchObject({ ...saved, hidden: true });
  });

  it("records General visibility and closure independently from Telegram service events", async () => {
    const chat = { id: -1001, type: "supergroup" as const, title: "Build" };
    const params = { threadId: 1, scope: "general" };
    for (const [event, expected] of [
      [{ forum_topic_reopened: {} }, { hidden: false, closed: false }],
      [{ general_forum_topic_unhidden: {} }, { hidden: false, closed: true }],
      [{ general_forum_topic_hidden: {} }, { hidden: true, closed: true }],
      [{ general_forum_topic_unhidden: {} }, { hidden: false, closed: true }],
      [{ forum_topic_reopened: {} }, { hidden: false, closed: false }],
      [{ forum_topic_closed: {} }, { hidden: false, closed: true }],
    ] as const) {
      await resolveTelegramForumTopicMetadata({
        ...params,
        msg: { message_id: 2, date: 1, chat, ...event },
      });
      resetTelegramTopicNameCacheForTest();
      expect(await getTopicMetadata(chat.id, 1, params.scope)).toMatchObject(expected);
    }
  });

  it("applies icon removal after learning a topic from its creation reply", async () => {
    const chat = { id: 42, type: "private" as const, first_name: "User" };
    await resolveTelegramForumTopicMetadata({
      msg: {
        message_id: 10,
        date: 2,
        chat,
        forum_topic_edited: { icon_custom_emoji_id: "" },
        reply_to_message: {
          message_id: 7,
          date: 1,
          chat,
          forum_topic_created: { name: "Builds", icon_color: 7322096, icon_custom_emoji_id: "123" },
        },
      },
      scope: "cold",
      threadId: 7,
    });
    const topic = await getTopicMetadata(42, 7, "cold");
    expect(topic?.name).toBe("Builds");
    expect(topic).not.toHaveProperty("iconCustomEmojiId");
  });

  it("keeps edits through delayed creation and icon-only service messages across reopen", async () => {
    const scope = "private";
    const chat = { id: 42, type: "private" as const, first_name: "User" };
    const msg = { message_id: 10, date: 1, chat };
    await updateTopicMetadata(42, 7, { name: "Chosen", iconCustomEmojiId: "123" }, scope);
    await resolveTelegramForumTopicMetadata({
      msg: { ...msg, forum_topic_edited: { icon_custom_emoji_id: "" } },
      scope,
      threadId: 7,
    });
    await resolveTelegramForumTopicMetadata({
      msg: {
        ...msg,
        message_id: 7,
        forum_topic_created: {
          name: "Original",
          icon_color: 7322096,
          icon_custom_emoji_id: "123",
          is_name_implicit: true,
        },
      },
      scope,
      threadId: 7,
    });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const reopened = await getTopicMetadata(42, 7, scope);
    expect(reopened).toMatchObject({ name: "Chosen", nameSource: "explicit" });
    expect(reopened).not.toHaveProperty("iconCustomEmojiId");
  });

  it("retains active topics and evicts the inactive oldest topic across database reopen", async () => {
    await updateTopicMetadata(-100000, 1, { name: "Active" });
    for (let id = 2; id <= 2048; id++) {
      await updateTopicMetadata(-100000, id, { name: `Topic ${id}`, creatorUserId: 7 });
    }
    await getTopicMetadata(-100000, 1);
    await updateTopicMetadata(-100000, 9999, { name: "Newcomer" });
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicMetadata(-100000, 2)).resolves.toBeUndefined();
    await expect(getTopicMetadata(-100000, 1)).resolves.toMatchObject({ name: "Active" });
    await expect(getTopicMetadata(-100000, 9999)).resolves.toMatchObject({ name: "Newcomer" });
  });

  it("isolates identical private bot topic coordinates by Telegram account", async () => {
    const sharedStore = "/state/sessions.json";
    const firstAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "first-account");
    const secondAccount = resolveTelegramDirectTopicNameCacheScope(sharedStore, "second-account");
    await updateTopicMetadata(42001, 77, { name: "Work" }, firstAccount);
    await updateTopicMetadata(42001, 77, { name: "Personal" }, secondAccount);
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicMetadata(42001, 77, firstAccount)).resolves.toMatchObject({
      name: "Work",
    });
    await expect(getTopicMetadata(42001, 77, secondAccount)).resolves.toMatchObject({
      name: "Personal",
    });
  });

  it("isolates identical topic coordinates in separate persisted scopes", async () => {
    await updateTopicMetadata(-100123, 42, { name: "Deployments" }, "first");
    await updateTopicMetadata(-100123, 42, { name: "Incidents" }, "second");
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    await expect(getTopicMetadata(-100123, 42, "first")).resolves.toMatchObject({
      name: "Deployments",
    });
    await expect(getTopicMetadata(-100123, 42, "second")).resolves.toMatchObject({
      name: "Incidents",
    });
  });
});
