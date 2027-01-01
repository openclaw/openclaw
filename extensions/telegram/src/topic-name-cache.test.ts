import { createHash } from "node:crypto";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTelegramForumTopicMetadata } from "./forum-topic-metadata.js";
import { setupTelegramTopicCacheForTest } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import { resetTelegramTopicNameCacheForTest } from "./runtime.test-support.js";
import { isTelegramTopicBotCurrent } from "./token.js";
import {
  forgetTelegramTopic,
  getTopicMetadata,
  observeTelegramTopicForDeletion,
  readTelegramSessionTopic,
  readTelegramTopicSnapshot,
  recordTopicCreation,
  resolveTelegramAccountTopicCacheScope,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

describe("topic-name-cache", () => {
  beforeEach(setupTelegramTopicCacheForTest);

  it("keeps the creator when reading cold observations fails and retries on the next message", async () => {
    const chat = {
      id: -100123,
      type: "supergroup" as const,
      title: "Chat",
      is_forum: true as const,
    };
    const scope = resolveTelegramAccountTopicCacheScope("ops", "work");
    await updateTopicMetadata(chat.id, 42, { creatorUserId: 9 }, "ops");
    await updateTopicMetadata(chat.id, 42, { name: "Builds" }, scope);
    resetTelegramTopicNameCacheForTest();
    const inbound = () =>
      resolveTelegramForumTopicMetadata({
        msg: { message_id: 7, date: 2, chat, text: "Hello" },
        scope,
        threadId: 42,
        observation: "observe",
      });
    const pluginState = getTelegramRuntime().state;
    const original = pluginState.openKeyedStoreV2.bind(pluginState);
    const open = vi.spyOn(pluginState, "openKeyedStoreV2");
    const failNextRead = () =>
      open.mockImplementationOnce((options) => {
        const store = original(options);
        vi.spyOn(store, "entries").mockRejectedValueOnce(new Error("Read unavailable"));
        return store;
      });
    try {
      await readTelegramTopicSnapshot(String(chat.id), "ops");
      failNextRead();
      await expect(inbound()).resolves.toMatchObject({ creatorUserId: 9, topicName: undefined });
      await expect(inbound()).resolves.toMatchObject({ creatorUserId: 9, topicName: "Builds" });
      expect(
        (await readTelegramTopicSnapshot(String(chat.id), scope)).get(42)?.observedAt,
      ).toBeGreaterThan(0);
      resetTelegramTopicNameCacheForTest();
      await readTelegramTopicSnapshot(String(chat.id), scope);
      failNextRead();
      await expect(inbound()).rejects.toThrow("Read unavailable");
    } finally {
      open.mockRestore();
    }
  });

  it("serializes confirmed changes behind a delayed failed rename", async () => {
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    const snapshot = () => readTelegramTopicSnapshot("123", "ops");
    const wait = createDeferred<void>();
    const started = createDeferred<void>();
    try {
      await snapshot();
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing topic store");
      }
      const register = vi.spyOn(opened.value, "register").mockImplementationOnce(async () => {
        started.resolve();
        await wait.promise;
        throw new Error("Write unavailable");
      });
      const first = expect(updateTopicMetadata(123, 42, { name: "Builds" }, "ops")).rejects.toThrow(
        "Write unavailable",
      );
      await started.promise;
      const second = updateTopicMetadata(123, 42, { name: "Releases" }, "ops");
      await updateTopicMetadata(123, 42, { name: "Elsewhere" }, "work");
      const beforeRelease = register.mock.calls.length;
      wait.resolve();
      await Promise.all([first, second]);
      expect(beforeRelease).toBe(1);
      expect((await snapshot()).get(42)?.name).toBe("Releases");
      resetTelegramTopicNameCacheForTest();
      expect((await snapshot()).get(42)?.name).toBe("Releases");
    } finally {
      wait.resolve();
      open.mockRestore();
    }
  });

  it("keeps inbound messages routable when writing an observation fails", async () => {
    const chat = {
      id: -100123,
      type: "supergroup" as const,
      title: "Chat",
      is_forum: true as const,
    };
    const scope = resolveTelegramAccountTopicCacheScope("ops", "work");
    const inbound = () =>
      resolveTelegramForumTopicMetadata({
        msg: { message_id: 7, date: 2, chat, text: "Hello" },
        scope,
        threadId: 42,
        observation: "observe",
      });
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    try {
      const snapshot = () => readTelegramTopicSnapshot(String(chat.id), scope);
      await snapshot();
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing topic store");
      }
      const write = vi.spyOn(opened.value, "register");
      const failed = new Error("Write unavailable");
      write.mockRejectedValueOnce(failed);
      await expect(inbound()).resolves.toMatchObject({ topicName: undefined });
      expect((await snapshot()).has(42)).toBe(false);
      await updateTopicMetadata(chat.id, 42, { name: "Builds" }, scope);
      write.mockRejectedValueOnce(failed);
      await expect(inbound()).resolves.toMatchObject({ topicName: "Builds" });
      expect((await snapshot()).get(42)?.observedAt).toBeUndefined();
      await inbound();
      expect((await snapshot()).get(42)?.observedAt).toBeGreaterThan(0);
      write.mockRejectedValueOnce(failed);
      await expect(updateTopicMetadata(chat.id, 42, { name: "Releases" }, scope)).rejects.toThrow(
        "Write unavailable",
      );
    } finally {
      open.mockRestore();
    }
  });

  it.each(["forum", "dm"] as const)(
    "keeps %s topic owners independent across root changes, restart and deletion replay",
    async (kind) => {
      const forum = kind === "forum";
      const chat = forum ? "-100123" : "456";
      const owner = (apiRoot: string, botUserId: number) =>
        resolveTelegramTopicNameCacheScope({
          cfg: { channels: { telegram: { apiRoot } } },
          ownerAgentId: "main",
          accountId: "work",
          botUserId,
        });
      const first = owner("https://api.telegram.org", 123456);
      const other = owner("https://example.org/test", 123456);
      const rotated = owner("https://api.telegram.org/", 654321);
      await recordTopicCreation(chat, 77, { name: "First", creatorUserId: 7 }, first, "outbound");
      await recordTopicCreation(chat, 77, { name: "Other", creatorUserId: 8 }, other, "outbound");
      if (!forum) {
        await recordTopicCreation(
          chat,
          77,
          { name: "Rotated", creatorUserId: 9 },
          rotated,
          "outbound",
        );
      }
      const read = async (scope: typeof first, name: string, creatorUserId: number) => {
        const details = { name, observedAt: expect.any(Number) };
        expect(await readTelegramSessionTopic(chat, 77, scope, kind)).toMatchObject(details);
        expect((await readTelegramTopicSnapshot(chat, scope, kind)).get(77)).toMatchObject(details);
        expect(await getTopicMetadata(chat, 77, scope)).toMatchObject({
          ...details,
          creatorUserId,
        });
      };
      await read(first, "First", 7);
      await read(rotated, forum ? "First" : "Rotated", forum ? 7 : 9);
      resetTelegramTopicNameCacheForTest();
      await read(other, "Other", 8);
      const captured = await observeTelegramTopicForDeletion(chat, 77, other);
      for (let attempt = 0; attempt < 2; attempt++) {
        await forgetTelegramTopic(chat, 77, captured, other.topicEndpoint, other.botUserId);
        resetTelegramTopicNameCacheForTest();
        expect(await readTelegramSessionTopic(chat, 77, other, kind)).toBeUndefined();
        expect((await readTelegramTopicSnapshot(chat, other, kind)).has(77)).toBe(false);
        expect(await getTopicMetadata(chat, 77, other)).toBeUndefined();
        await read(first, "First", 7);
        await read(rotated, forum ? "First" : "Rotated", forum ? 7 : 9);
      }
    },
  );

  it("isolates a failed private observation from the previous bot and retries cleanly", async () => {
    const original = resolveTelegramTopicNameCacheScope({
      cfg: {},
      ownerAgentId: "main",
      accountId: "work",
      botUserId: 123456,
    });
    const current = { ...original, botUserId: 654321 };
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    try {
      await updateTopicMetadata(456, 77, { name: "Original" }, original);
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing topic store");
      }
      const register = vi
        .spyOn(opened.value, "register")
        .mockRejectedValueOnce(new Error("write unavailable"));
      expect(await getTopicMetadata(456, 77, current, "observe")).toBeUndefined();
      expect(register).toHaveBeenCalledTimes(1);
      expect((await readTelegramTopicSnapshot("456", original)).get(77)?.name).toBe("Original");
      const entry = await getTopicMetadata(456, 77, current, "observe");
      expect(entry).toMatchObject({ botUserId: 654321, observedAt: expect.any(Number) });
      expect(entry?.name).toBeUndefined();
    } finally {
      open.mockRestore();
    }
  });

  it.each([false, true])(
    "rejects a delayed label when the receiving bot changes (replacement observed %s)",
    async (observe) => {
      const telegram = { botToken: "123456:original" };
      const cfg = { channels: { telegram } };
      const scope = () => resolveTelegramTopicNameCacheScope({ cfg, ownerAgentId: "main" });
      const original = scope();
      const isCurrentBot = () =>
        isTelegramTopicBotCurrent(cfg, original.accountId, original.botUserId);
      const replace = () => {
        telegram.botToken = "654321:replacement";
        return scope();
      };
      const current = observe ? replace() : undefined;
      const replacement = current
        ? await updateTopicMetadata(456, 77, {}, current, "edit", "observe")
        : undefined;
      const pending = updateTopicMetadata(
        456,
        77,
        { name: "Late", nameSource: "automatic" },
        original,
        {
          generatedFrom: undefined,
          isCurrentBot,
        },
      );
      if (!current) {
        replace();
      }
      expect(await pending).toBeUndefined();
      expect(await getTopicMetadata(456, 77, original)).toBeUndefined();
      if (current) {
        expect(replacement?.botUserId).toBe(654321);
        expect((await readTelegramTopicSnapshot("456", current)).get(77)).toEqual(replacement);
      }
    },
  );

  it("keeps healthy private topics available when a cached retirement is malformed", async () => {
    const scope = resolveTelegramTopicNameCacheScope({ cfg: {}, botUserId: 123456 });
    const cache = createPluginStateKeyedStoreForTests("telegram", {
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2_048,
    });
    const earlier = { name: "Earlier", updatedAt: 17 };
    const healthy = {
      name: "Visible",
      updatedAt: 23,
      topicEndpoint: "telegram",
      botUserId: 123456,
    };
    await cache.register("456:77", { ...earlier, retiredOn: "telegram" });
    await cache.register("telegram.123456/456:78", healthy);
    await cache.register("456:79", { ...earlier, retiredOn: [null] });
    for (let pass = 0; pass < 2; pass++) {
      resetTelegramTopicNameCacheForTest();
      resetPluginStateStoreForTests();
      const read = (id: number) => readTelegramSessionTopic("456", id, scope, "dm");
      expect(await read(78)).toEqual(healthy);
      await expect(readTelegramTopicSnapshot("456", scope, "dm")).resolves.toEqual(
        new Map([[78, healthy]]),
      );
      expect(await read(77)).toBeUndefined();
      expect(await read(79)).toBeUndefined();
      const captured = await observeTelegramTopicForDeletion("456", 77, scope);
      expect(captured[0]?.privateTopic).toMatchObject({ stored: null, memory: null });
      await forgetTelegramTopic("456", 77, captured, scope.topicEndpoint, scope.botUserId);
    }
  });

  it("keeps damaged ownership from exposing an older private title", async () => {
    const scope = resolveTelegramTopicNameCacheScope({ cfg: {}, botUserId: 123456 });
    const cache = createPluginStateKeyedStoreForTests("telegram", {
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2_048,
    });
    const damaged = [
      { botUserId: 0 },
      { observedByBotId: false },
      { observedByBotId: 123456, botUserId: 123456 },
      { topicEndpoint: "unknown" },
      { contentRevision: 17 },
    ];
    const older = { name: "Earlier", updatedAt: 17 };
    for (const [id, patch] of damaged.entries()) {
      await cache.register("456:" + (id + 1), older);
      await cache.register("telegram.123456/456:" + (id + 1), { ...older, ...patch });
    }
    resetTelegramTopicNameCacheForTest();
    for (let id = 1; id <= damaged.length; id++) {
      expect(await readTelegramSessionTopic("456", id, scope, "dm")).toBeUndefined();
    }
    expect(await readTelegramTopicSnapshot("456", scope, "dm")).toEqual(new Map());
    for (let id = 1; id <= damaged.length; id++) {
      expect(await getTopicMetadata(456, id, scope)).toBeUndefined();
      const [capture] = await observeTelegramTopicForDeletion("456", id, scope);
      expect(capture?.privateTopic?.owned).toEqual({ stored: null, memory: null });
    }
  });

  it("distinguishes a quoted group creation from the current forum title", async () => {
    const chat = { id: -1001, type: "supergroup" as const, title: "Team", is_forum: true as const };
    const threadId = 7;
    const scope = "group-quotes";
    const quote = {
      message_id: 8,
      date: 2,
      chat,
      reply_to_message: {
        message_id: threadId,
        date: 1,
        chat,
        reply_to_message: undefined,
        from: { id: 42, is_bot: true, first_name: "Assistant" },
        forum_topic_created: { name: "Budget", icon_color: 7322096 },
      },
    };
    const read = () => resolveTelegramForumTopicMetadata({ msg: quote, scope, threadId });
    expect(await read()).toMatchObject({
      creatorUserId: 42,
      topicName: "Budget",
      nameSource: "quoted",
    });
    await resolveTelegramForumTopicMetadata({
      msg: { date: 3, message_id: 9, chat, forum_topic_edited: { name: "Invoices" } },
      scope,
      threadId,
    });
    resetTelegramTopicNameCacheForTest();
    expect(await read()).toMatchObject({
      creatorUserId: 42,
      topicName: "Invoices",
      nameSource: "explicit",
    });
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
            reply_to_message: undefined,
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
            reply_to_message: undefined,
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
            reply_to_message: undefined,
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

  it("isolates forum status and activity without relocating a legacy title", async () => {
    const owner = (apiRoot: string) =>
      resolveTelegramTopicNameCacheScope({
        cfg: { channels: { telegram: { apiRoot } } },
        accountId: "work",
        ownerAgentId: "main",
      });
    const original = owner("https://api.telegram.org");
    const other = owner("https://example.org/test");
    const cache = createPluginStateKeyedStoreForTests("telegram", {
      namespace: `telegram.topic-name-cache.${original.cacheId}`,
      maxEntries: 2048,
    });
    const legacy = { name: "Builds", updatedAt: 17 };
    const chat = "-1001";
    await cache.register("-1001:77", legacy);
    const read = (scope: typeof original) => readTelegramSessionTopic(chat, 77, scope, "forum");
    const list = async (scope: typeof original) =>
      (await readTelegramTopicSnapshot(chat, scope, "forum")).get(77);
    for (const closed of [true, false]) {
      await updateTopicMetadata(chat, 77, { closed }, other, "edit", "observe");
      resetTelegramTopicNameCacheForTest();
      const status = { name: "Builds", closed, observedAt: expect.any(Number) };
      expect(await read(other)).toMatchObject(status);
      expect(await list(other)).toMatchObject(status);
      expect(await read(original)).toEqual(legacy);
      expect(await list(original)).toEqual(legacy);
    }
    const captured = await observeTelegramTopicForDeletion(chat, 77, other);
    for (let attempt = 0; attempt < 2; attempt++) {
      await forgetTelegramTopic(chat, 77, captured, other.topicEndpoint, other.botUserId);
      resetTelegramTopicNameCacheForTest();
      expect(await read(original)).toEqual(legacy);
      expect(await cache.lookup("-1001:77")).toEqual(legacy);
    }
    await getTopicMetadata(chat, 77, other, "observe");
    expect((await list(other))?.observedAt).toBeGreaterThan(0);
    expect(await list(original)).toEqual(legacy);
  });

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
          reply_to_message: undefined,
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

  it("refreshes an active forum creator across eviction without sharing legacy metadata", async () => {
    const owner = "/state/sessions.json";
    const scope = resolveTelegramAccountTopicCacheScope(owner, "work");
    await updateTopicMetadata(
      -100000,
      1,
      { name: "Previous", closed: true, creatorUserId: 7 },
      owner,
    );
    await updateTopicMetadata(-100000, 1, { name: "Current" }, scope);
    for (let id = 2; id <= 2048; id++) {
      await updateTopicMetadata(-100000, id, { creatorUserId: 8 }, owner);
    }
    await getTopicMetadata(-100000, 1, scope, "observe");
    await updateTopicMetadata(-100000, 2049, { creatorUserId: 9 }, owner);
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const active = await getTopicMetadata(-100000, 1, scope);
    expect(active).toMatchObject({ name: "Current", creatorUserId: 7 });
    expect(active).not.toHaveProperty("closed");
    await expect(getTopicMetadata(-100000, 2, scope)).resolves.toBeUndefined();
    await expect(getTopicMetadata(-100000, 2049, scope)).resolves.toMatchObject({
      creatorUserId: 9,
    });
  });

  it("isolates identical private bot topic coordinates by Telegram account", async () => {
    const sharedStore = "/state/sessions.json";
    const firstAccount = resolveTelegramAccountTopicCacheScope(sharedStore, "first-account");
    const secondAccount = resolveTelegramAccountTopicCacheScope(sharedStore, "second-account");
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
