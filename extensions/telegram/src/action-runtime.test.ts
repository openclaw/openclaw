import path from "node:path";
import type { Message } from "grammy/types";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  addChannelAllowFromStoreEntry,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createTestRegistry,
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { awaitGateBeforeSettlement, withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { telegramPlugin } from "./channel.js";
import {
  isTelegramMessageCacheSourceMessage,
  resolveTelegramMessageCacheScope,
} from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { getTelegramRuntime } from "./runtime.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramMessageCacheForTest,
  resetTelegramTopicNameCacheForTest,
} from "./runtime.test-support.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";
import {
  acknowledgeTelegramThreadNotice,
  prepareTelegramThreadListing,
} from "./thread-directory.js";
import * as topicProgress from "./topic-discovery-state.js";
import {
  getTopicMetadata,
  observeTelegramTopic,
  readTelegramTopicSnapshot,
  recordTopicCreation,
  resolveTelegramAccountTopicCacheScope,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

describe("Telegram registered action authority and input contracts", () => {
  const fixture = useTelegramHttpFixture();
  const { requests, endpoints, rejections } = fixture;
  let state: OpenClawTestState;
  let env = captureEnv([]);
  let cfg: OpenClawConfig;
  const trusted = {
    conversationReadOrigin: "delegated" as const,
    requesterAccountId: "default",
    toolContext: {
      currentChannelProvider: "telegram" as const,
      currentChannelId: "telegram:-1001:topic:77",
      currentMessageId: "456",
    },
  };
  const invoke = (
    action: ChannelMessageActionContext["action"],
    params: Record<string, unknown>,
    context: Partial<ChannelMessageActionContext> = {},
  ) =>
    telegramPlugin.actions!.handleAction!({
      channel: "telegram",
      action,
      params,
      cfg,
      conversationReadOrigin: "direct-operator",
      ...context,
    });

  beforeEach(async () => {
    env = captureEnv(["TELEGRAM_BOT_TOKEN"]);
    delete process.env.TELEGRAM_BOT_TOKEN;
    state = await createOpenClawTestState({
      layout: "state-only",
      prefix: "telegram-actions-http-",
    });
    cfg = {
      ...fixture.cfg,
      channels: { telegram: { ...fixture.cfg.channels.telegram, reactionLevel: "minimal" } },
      session: { store: path.join(state.stateDir, "{agentId}", "sessions.json") },
    };
    resetTelegramMessageCacheForTest();
    setTelegramPluginStateRuntimeForTests();
  });
  afterEach(async () => {
    clearTelegramRuntimeForTest();
    resetTelegramMessageCacheForTest();
    env.restore();
    await state.cleanup();
  });

  const pollInput = { question: "Ready?", answers: ["Yes", "No"] };
  const sendInput = { to: "123", message: "Shipped" };
  const nativeButtons = '[[{"text":"Yes","callback_data":"yes"}]]';
  const conflictingPoll = { to: "123", ...pollInput, pollAnonymous: true, pollPublic: true };
  const customEmojis = (length: number) =>
    Array.from({ length }, (_, id) => ({
      type: "custom_emoji",
      custom_emoji_id: String(9000 + id),
    }));

  it.each([
    ["messageThreadId", 77],
    ["message_thread_id", 77],
    ["messageThreadId", "-1002:topic:77"],
    ["message_thread_id", "-1002:77"],
  ] as const)(
    "delivers a native Telegram poll using %s before threadId %s",
    async (key, threadId) => {
      await invoke("poll", { ...pollInput, to: "-1001:topic:77", threadId, [key]: "88" });
      expect(requests).toEqual([
        {
          method: "sendPoll",
          fields: expect.objectContaining({ chat_id: "-1001", message_thread_id: 88 }),
        },
      ]);
    },
  );

  it("uploads media using the selected agent without a producing session", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
    cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "default" } }];
    const context = { agentId: "ops", mediaAccess: { localRoots: [fixture.mediaDir] } };
    const previousRegistry = getActivePluginRegistry();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    try {
      await invoke("send", sendInput, context);
      await invoke("send", { ...sendInput, media: fixture.photoPath }, context);
      expect(requests.map(({ method }) => method)).toEqual(["sendMessage", "sendPhoto"]);
      const fields = requests[1]!.fields;
      expect(fields).toMatchObject({ chat_id: "123", caption: "Shipped" });
      expect(resolveTelegramTestUpload(fields, "photo").size).toBe(68);
    } finally {
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    }
  });
  it.each([
    { label: "true", params: { silent: true }, notification: { disable_notification: true } },
    { label: "false", params: { silent: false }, notification: {} },
    { label: "omitted", params: {}, notification: {} },
  ])("preserves silent sticker delivery ($label)", async ({ params, notification }) => {
    cfg.channels!.telegram!.actions = { sticker: true };
    await invoke("sticker", { to: "-1001", stickerId: ["sticker-file"], ...params });
    const fields = { chat_id: "-1001", sticker: "sticker-file", ...notification };
    expect(requests).toEqual([{ method: "sendSticker", fields }]);
  });

  it.for([
    { action: "poll", params: pollInput, method: "sendPoll", revoke: false },
    { action: "poll", params: pollInput, method: "sendPoll", revoke: true },
    { action: "sticker", params: { fileId: "fixture-sticker" }, revoke: true },
    { action: "topic-create", params: { name: "Guarded topic" }, revoke: true },
    { action: "topic-edit", params: { threadId: 77, name: "Guarded topic" }, revoke: true },
    { action: "react", params: { messageId: 456, emoji: "👍" }, revoke: true },
  ] as const)(
    "retains host authority after $action chat lookup (revoked: $revoke)",
    async (testCase, { signal }) => {
      cfg.channels!.telegram!.actions = {
        sticker: true,
        createForumTopic: true,
        editForumTopic: true,
      };
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", title: "Fixture forum", is_forum: true }
          : method === "createForumTopic"
            ? { message_thread_id: 77, name: "Guarded topic" }
            : undefined;
      const held = { arrived: createDeferred<void>(), release: createDeferred<void>() };
      fixture.requestHold = held;
      let current = true;
      const pending = invoke(
        testCase.action,
        { to: "@retirement_fixture", ...testCase.params },
        {
          assertDirectAdapterHandoff: () => {
            signal.throwIfAborted();
            if (!current) {
              throw new Error("Telegram action owner retired");
            }
          },
        },
      );
      try {
        await withinTest(
          awaitGateBeforeSettlement(held.arrived.promise, pending, "Action skipped chat lookup"),
          signal,
        );
        expect(requests).toEqual([
          { method: "getChat", fields: { chat_id: "@retirement_fixture" } },
        ]);
        current = !testCase.revoke;
        held.release.resolve();
        if (!testCase.revoke) {
          await expect(pending).resolves.toMatchObject({ details: { ok: true } });
          expect(requests.map(({ method }) => method)).toEqual(["getChat", testCase.method]);
        } else {
          await pending.catch(() => undefined);
          if (testCase.action === "react") {
            await expect(pending).resolves.toMatchObject({
              details: { ok: false, reason: "error", hint: "Reaction failed. Do not retry." },
            });
          } else {
            await expect(pending).rejects.toThrow("Telegram action owner retired");
          }
          expect(requests.map(({ method }) => method)).toEqual(["getChat"]);
        }
      } finally {
        current = false;
        held.release.resolve();
        if (fixture.requestHold === held) {
          fixture.requestHold = undefined;
        }
        await pending.catch(() => undefined);
      }
    },
  );

  it.each(["123", "-1001"])(
    "records topic creation and edits in the metadata owner's scope for %s",
    async (chatId) => {
      cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
      cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "alerts" } }];
      cfg.channels!.telegram!.defaultAccount = "alerts";
      cfg.channels!.telegram!.accounts = {
        alerts: { botToken: "654321:topic-edit-fixture" },
        other: { botToken: "789012:topic-create-fixture" },
      };
      cfg.channels!.telegram!.actions = { createForumTopic: true, editForumTopic: true };
      cfg.bindings.push({ agentId: "ops", match: { channel: "telegram", accountId: "other" } });
      fixture.responseFor = (method, fields) =>
        method === "createForumTopic"
          ? { message_thread_id: 77, name: fields.name, icon_color: 7322096 }
          : undefined;
      await invoke("topic-create", { chatId, name: "Initial topic title" });
      if (chatId === "123") {
        await invoke("topic-create", { chatId, name: "Other bot" }, { accountId: "other" });
      }
      resetTelegramTopicNameCacheForTest();
      const ownerStore = resolveStorePath(cfg.session?.store, { agentId: "ops" });
      const scope = resolveTelegramAccountTopicCacheScope(ownerStore, "alerts");
      expect(await getTopicMetadata(chatId, 77, scope)).toMatchObject({
        name: "Initial topic title",
        creatorUserId: 654321,
      });
      if (chatId === "123") {
        expect(await getTopicMetadata(chatId, 77, ownerStore)).toBeUndefined();
      }
      await invoke("topic-edit", { chatId, threadId: 77, name: "Explicit topic title" });
      expect(await getTopicMetadata(chatId, 77, scope)).toMatchObject({
        name: "Explicit topic title",
      });
      const otherScope = resolveTelegramAccountTopicCacheScope(ownerStore, "other");
      expect((await getTopicMetadata(chatId, 77, otherScope))?.name).toBe(
        chatId === "123" ? "Other bot" : undefined,
      );
      expect(
        await getTopicMetadata(
          chatId,
          77,
          resolveStorePath(cfg.session?.store, { agentId: "main" }),
        ),
      ).toBeUndefined();
    },
  );

  it.each([
    { chatId: "-1001:direct-topic:77" },
    { chatId: "-1001", directMessagesTopicId: 77 },
    { chatId: "-1001", direct_messages_topic_id: 77 },
  ])("rejects inbox addresses for topic edits before calling Telegram %j", async (params) => {
    await expect(invoke("topic-edit", { ...params, threadId: 88, name: "Builds" })).rejects.toThrow(
      "channel inbox",
    );
    expect(requests).toEqual([]);
  });

  it("requires enabled topic controls and an unambiguous, authorized forum target", async () => {
    const target = { to: "-1001:topic:77" };
    await expect(invoke("thread-close", target)).rejects.toThrow(/manageForumTopics/);
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    for (const params of [
      { to: "-1001:direct-topic:77" },
      { ...target, directMessagesTopicId: 77 },
      { to: "-1001" },
      { to: "123:topic:77" },
      { to: "@forum:topic:77" },
      { ...target, threadId: 88 },
      { ...target, chatId: "-1002" },
      { ...target, channelId: "-1001:topic:78" },
      { ...target, threadId: 77, thread_id: 88 },
      { ...target, chatId: "-1001", chat_id: "-1002" },
      { ...target, direct_messages_topic_id: 77 },
      { ...target, threadId: 77, messageThreadId: 88 },
    ]) {
      await expect(invoke("thread-close", params)).rejects.toThrow(/forum topic/);
    }
    await expect(invoke("thread-hide", target)).rejects.toThrow(/General/);
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      {
        ...trusted,
        toolContext: {
          ...trusted.toolContext,
          currentChannelId: "telegram:-1001:direct-topic:77",
          currentThreadTs: "77",
        },
      },
      { ...trusted, toolContext: { ...trusted.toolContext, currentThreadTs: "88" } },
      {
        ...trusted,
        toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1002:topic:77" },
      },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1001" } },
    ]) {
      await expect(
        invoke(
          "thread-close",
          {
            ...target,
            conversationReadOrigin: "direct-operator",
            requesterAccountId: "default",
          },
          context,
        ),
      ).rejects.toThrow(/current topic and account/);
    }
    expect(requests).toEqual([]);
  });

  it("stops a revoked topic change before sending it to Telegram", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    await expect(
      invoke(
        "thread-close",
        { to: "-1001:topic:77" },
        {
          ...trusted,
          assertDirectAdapterHandoff: () => {
            throw new Error("Owner changed");
          },
        },
      ),
    ).rejects.toThrow(/Owner changed/);
    expect(requests).toEqual([]);
  });

  it("keeps a confirmed topic discoverable when the shared creator write fails", async () => {
    cfg.channels!.telegram!.actions = { createForumTopic: true };
    fixture.responseFor = (method, fields) =>
      method === "createForumTopic"
        ? { message_thread_id: 77, name: fields.name, icon_color: 7322096 }
        : undefined;
    const owner = resolveStorePath(cfg.session?.store, { agentId: "main" });
    const snapshot = (accountId: string) =>
      readTelegramTopicSnapshot("-1001", resolveTelegramAccountTopicCacheScope(owner, accountId));
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    try {
      await readTelegramTopicSnapshot("-1001", owner);
      const opened = open.mock.results[0];
      if (opened?.type !== "return") {
        throw new Error("Missing creator store");
      }
      vi.spyOn(opened.value, "register").mockRejectedValueOnce(new Error("Write unavailable"));
      const result = await invoke("topic-create", { chatId: "-1001", name: "Builds" });
      expect(result.details).toMatchObject({
        ok: true,
        topicId: 77,
        warning: expect.stringContaining("Check the topic in Telegram before retrying"),
      });
      expect(requests.map(({ method }) => method)).toEqual(["createForumTopic"]);
      resetTelegramTopicNameCacheForTest();
      const observed = (await snapshot("default")).get(77);
      expect(observed?.name).toBe("Builds");
      expect(observed?.observedAt).toBeGreaterThan(0);
      expect(observed?.creatorUserId).toBeUndefined();
      expect((await readTelegramTopicSnapshot("-1001", owner)).has(77)).toBe(false);
      expect((await snapshot("other")).has(77)).toBe(false);
    } finally {
      open.mockRestore();
    }
  });

  it("reports confirmed changes once and gives a recovery step on a local state failure", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true };
    resetTelegramTopicNameCacheForTest();
    const storage = vi
      .spyOn(getTelegramRuntime().state, "openKeyedStoreV2")
      .mockImplementationOnce(() => {
        throw new Error("state unavailable");
      });
    try {
      const result = await invoke("thread-close", { to: "-1001:topic:77" }, trusted);
      expect(result.details).toMatchObject({
        ok: true,
        closed: true,
        threadId: 77,
        warning: expect.stringContaining("Check the topic in Telegram before retrying"),
      });
      expect(requests.map(({ method }) => method)).toEqual(["closeForumTopic"]);
    } finally {
      storage.mockRestore();
    }
  });

  it("calls dedicated General methods and persists only confirmed states after reopening the store", async () => {
    cfg.channels!.telegram!.actions = { manageForumTopics: true, sendMessage: false };
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    for (const [action, threadId, method, expected] of [
      ["thread-close", 77, "closeForumTopic", { closed: true }],
      ["thread-reopen", 77, "reopenForumTopic", { closed: false }],
      ["thread-unhide", 1, "unhideGeneralForumTopic", { closed: true, hidden: false }],
      ["thread-close", 1, "closeGeneralForumTopic", { closed: true }],
      ["thread-hide", 1, "hideGeneralForumTopic", { closed: true, hidden: true }],
      ["thread-unhide", 1, "unhideGeneralForumTopic", { closed: true, hidden: false }],
      ["thread-hide", 1, "hideGeneralForumTopic", { hidden: true }],
      ["thread-reopen", 1, "reopenGeneralForumTopic", { closed: false, hidden: false }],
    ] as const) {
      const result = await invoke(
        action,
        threadId === 1 ? { chatId: "-1001", threadId } : { to: "-1001:topic:77" },
        threadId === 1 ? {} : trusted,
      );
      expect(result.details).toMatchObject({ ok: true, threadId, ...expected });
      expect(requests.at(-1)).toEqual({
        method,
        fields: { chat_id: "-1001", ...(threadId !== 1 ? { message_thread_id: threadId } : {}) },
      });
      resetTelegramTopicNameCacheForTest();
      expect(await getTopicMetadata("-1001", threadId, scope)).toMatchObject(expected);
    }
    rejections.push("Bad Request: not enough rights");
    await expect(invoke("thread-close", { to: "-1001:topic:77" }, trusted)).rejects.toThrow(
      /not enough rights/,
    );
    expect((await getTopicMetadata("-1001", 77, scope))?.closed).toBe(false);
  });

  it("requires host-owned current-message authority for reactions, edits and deletes", async () => {
    const params = {
      chatId: "telegram:-1001:topic:77",
      messageId: 456,
      emoji: "👍",
      message: "updated",
    };
    for (const action of ["react", "edit", "delete"] as const) {
      const denied = invoke(
        action,
        {
          ...params,
          conversationReadOrigin: "direct-operator",
          requesterAccountId: "default",
          toolContext: trusted.toolContext,
        },
        { ...trusted, toolContext: { ...trusted.toolContext, currentMessageId: "999" } },
      );
      if (action === "react") {
        await expect(denied).resolves.toMatchObject({ details: { ok: false, reason: "error" } });
      } else {
        await expect(denied).rejects.toThrow(/provider-observed binding/);
      }
    }
    expect(requests).toEqual([]);
    for (const action of ["react", "edit", "delete"] as const) {
      await invoke(action, params, trusted);
    }
    expect(
      requests.map(({ method, fields }) => [method, fields.chat_id, fields.message_id]),
    ).toEqual([
      ["setMessageReaction", "-1001", 456],
      ["editMessageText", "-1001", 456],
      ["deleteMessage", "-1001", 456],
    ]);
    rejections.push("Bad Request: message can't be deleted");
    const refused = await invoke("delete", params, trusted);
    expect(refused.details).toMatchObject({
      ok: false,
      deleted: false,
      warning: expect.stringContaining("message can't be deleted"),
    });
  });

  it.each([
    ["after a lost delete response", [{ resetConnection: true } as const]],
    ["when it is already gone", []],
  ])("reports a delete as done %s", async (_case, before) => {
    rejections.push(...before, "Bad Request: message to delete not found");
    const params = { chatId: "telegram:-1001:topic:77", messageId: 456 };
    const result = await invoke("delete", params, trusted);
    expect(result.details).toEqual({ ok: true, deleted: true });
    expect(requests.map(({ method }) => method)).toEqual(
      Array.from({ length: before.length + 1 }, () => "deleteMessage"),
    );
  });

  it.each(["77"])(
    "binds a topicless reaction to trusted topic %s without borrowing another chat",
    async (thread) => {
      const context = {
        ...trusted,
        toolContext: {
          ...trusted.toolContext,
          currentChannelId: "telegram:-1001",
          currentThreadTs: thread,
        },
      };
      await expect(
        invoke("react", { chatId: "-1002", emoji: "👍" }, context),
      ).resolves.toMatchObject({ details: { ok: false, reason: "error" } });
      expect(requests).toEqual([]);
      await invoke("react", { chatId: "-1001", emoji: "👍" }, context);
      expect(requests).toEqual([
        {
          method: "setMessageReaction",
          fields: { chat_id: "-1001", message_id: 456, reaction: [{ type: "emoji", emoji: "👍" }] },
        },
      ]);
    },
  );

  it("rejects conflicting host authority, including threadless and missing-origin invocations", async () => {
    const params = { chatId: "-1001:topic:77", messageId: 456 };
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      { ...trusted, requesterAccountId: " !!! " },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelProvider: "slack" } },
      { ...trusted, toolContext: { ...trusted.toolContext, currentThreadTs: "88" } },
      {
        ...trusted,
        toolContext: { ...trusted.toolContext, currentMessagingTarget: "-1002:topic:77" },
      },
      { conversationReadOrigin: undefined },
    ] satisfies Partial<ChannelMessageActionContext>[]) {
      await expect(invoke("delete", params, context)).rejects.toThrow(/provider-observed binding/);
    }
    await expect(
      invoke(
        "delete",
        { chatId: "-1002", messageId: 456 },
        {
          ...trusted,
          toolContext: { ...trusted.toolContext, currentChannelId: "telegram:-1001" },
        },
      ),
    ).rejects.toThrow(/provider-observed binding/);
    expect(requests).toEqual([]);
    await invoke("delete", params, trusted);
    expect(requests.map(({ method }) => method)).toEqual(["deleteMessage"]);
  });

  const directoryContext = { inputError: Error, assertCurrent: () => {} };

  it("discovers an enabled topic from an account-specific Telegram peer binding alone", async () => {
    cfg.channels!.telegram!.accounts = {
      ops: { botToken: "789013:topic-list-fixture" },
      alerts: { botToken: "654321:topic-list-fixture" },
      other: { botToken: "789012:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "34": { enabled: false } } } };
    cfg.bindings = (
      [
        ["alerts", "-1001:topic:33"],
        ["alerts", "-1001:33"],
        ["alerts", "-1001:topic:34"],
        ["alerts", "-1002:topic:35"],
        ["alerts", "-1001:direct-topic:36"],
        ["alerts", "-1001:Direct-Topic:40"],
        ["alerts", "*"],
        ["*", "-1001:topic:38"],
        ["other", "telegram:group:-1001:37"],
      ] as const
    ).map(([accountId, id]) => ({
      agentId: "main",
      match: { channel: "telegram", accountId, peer: { kind: "group" as const, id } },
    }));
    cfg.bindings.push({
      type: "acp",
      agentId: "main",
      match: {
        channel: "telegram",
        accountId: "ops",
        peer: { kind: "group", id: "-1001:Topic:77" },
      },
    });
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    for (const [accountId, target] of [
      ["ops", "-1001:topic:77"],
      ["alerts", "-1001:topic:33"],
      ["other", "-1001:topic:37"],
    ] as const) {
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "-1001",
        ...directoryContext,
      });
      expect(page.entries).toEqual([{ kind: "group", id: target, name: undefined }]);
      expect(page.resolve({ target })).toMatchObject({ source: "binding", observedAt: undefined });
    }
  });

  it("keeps observed inbox topics separate from forum labels after restart", async () => {
    const args = {
      cfg,
      accountId: "default",
      agentId: "main",
      parent: "-1001",
      ...directoryContext,
    };
    const scope = resolveTelegramTopicNameCacheScope(args);
    await updateTopicMetadata(
      args.parent,
      77,
      { name: "Forum only", closed: true },
      scope,
      "edit",
      "observe",
    );
    const list = (inbox: boolean) => {
      fixture.responseFor = (method) =>
        method === "getChat"
          ? { id: -1001, type: "supergroup", is_forum: !inbox, is_direct_messages: inbox }
          : undefined;
      return prepareTelegramThreadListing(args);
    };
    expect((await list(true)).entries).toEqual([]);
    await observeTelegramTopic({
      cfg,
      accountId: args.accountId,
      chatId: args.parent,
      thread: { scope: "direct-messages", id: 77 },
    });
    resetTelegramTopicNameCacheForTest();
    const inbox = await list(true);
    const target = "-1001:direct-topic:77";
    expect(inbox.entries.map((entry) => entry.id)).toEqual([target]);
    expect(inbox.resolve({ target })).toMatchObject({
      target,
      threadId: "77",
      source: "observed",
      observedAt: expect.any(Number),
      name: undefined,
      closed: undefined,
    });
    expect(inbox.resolve({ target: "-1001:topic:77" })).toBeUndefined();
    const forum = await list(false);
    expect(forum.resolve({ target })).toBeUndefined();
    expect(forum.resolve({ target: "-1001:topic:77" })).toMatchObject({
      name: "Forum only",
      closed: true,
    });
  });

  it("keeps a split forum address out of the inbox when the same ID has different owners", async () => {
    const forum = "-1001:topic:77";
    const inbox = "-1001:direct-topic:77";
    cfg.bindings = [
      { agentId: "news", match: { channel: "telegram", peer: { kind: "group", id: forum } } },
      { agentId: "support", match: { channel: "telegram", peer: { kind: "group", id: inbox } } },
    ];
    fixture.responseFor = (method) =>
      method === "getChat"
        ? { id: -1001, type: "supergroup", is_direct_messages: true }
        : undefined;
    const page = await prepareTelegramThreadListing({
      cfg,
      accountId: "default",
      agentId: "support",
      parent: "-1001",
      ...directoryContext,
    });
    expect(page.resolve({ target: "telegram:-1001", threadId: "77" })).toBeUndefined();
    expect(page.resolve({ target: forum })).toBeUndefined();
    expect(page.resolve({ target: inbox, threadId: "77" })).toMatchObject({
      target: inbox,
      source: "binding",
    });
    expect(page.entries.map((entry) => entry.id)).toEqual([inbox]);
  });

  it("resolves account-qualified Telegram topics only for their owning account", async () => {
    cfg.channels!.telegram!.accounts = {
      staff: { botToken: "789013:topic-list-fixture" },
      other: { botToken: "789014:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "34": { enabled: false } } } };
    cfg.bindings = [
      "tg:staff:group:-1001:7",
      "channel:-1001:topic:9",
      "tg:staff:channel:-1001:10",
      "tg:other:channel:-1001:11",
      "telegram:other:-1001:topic:8",
      "telegram:staff:-1001:topic:34",
    ].map((id) => ({
      agentId: "main",
      match: { channel: "telegram", accountId: "staff", peer: { kind: "group" as const, id } },
    }));
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    const scope = { cfg, accountId: "staff", agentId: "main", ...directoryContext };
    const forum = await prepareTelegramThreadListing({ ...scope, parent: "-1001" });
    expect
      .soft(forum.entries.map((e) => e.id))
      .toEqual(["-1001:topic:7", "-1001:topic:9", "-1001:topic:10"]);
    for (const target of [
      "telegram:staff:-1001:topic:7",
      "tg:STAFF:group:-1001:7",
      "channel:-1001",
      "channel:-1001:topic:7",
      "tg:staff:channel:-1001:7",
      "group:telegram:staff:-1001:Topic:7",
      "telegram:staff:-1001",
    ]) {
      expect
        .soft(forum.resolve({ target, threadId: "7" }))
        .toMatchObject({ target: "-1001:topic:7", threadId: "7", source: "binding" });
    }
    for (const target of [
      "telegram:other:-1001:topic:7",
      "telegram:staff:other:-1001:topic:7",
      "tg:other:channel:-1001:7",
      "channel:-1001:direct-topic:7",
      "tg:*:-1001:7",
      "tg:staff:-1001:direct-topic:7",
      "tg:staff:-1001:topic:34",
      "tg:staff:-1002:topic:7",
      "tg:staff:-1001:8",
    ]) {
      expect(forum.resolve({ target, threadId: "7" })).toBeUndefined();
    }
    const dm = await prepareTelegramThreadListing({ ...scope, parent: "12345" });
    expect(dm.resolve({ target: "telegram:staff:12345:topic:7" })).toMatchObject({
      target: "12345:topic:7",
    });
    expect(dm.resolve({ target: "telegram:other:12345:topic:7" })).toBeUndefined();
    expect(dm.resolve({ target: "12345:7" })).toMatchObject({ target: "12345:topic:7" });
  });

  it.each([
    ["-100123", false],
    ["456", false],
    ["-100123", true],
    ["456", true],
  ] as const)(
    "lists an explicitly owned topic without a channel-wide binding for %s with system owner %s",
    async (parent, systemOwner) => {
      cfg.agents = {
        ownership: "explicit",
        entries: { main: {}, invoices: {} },
        ...(systemOwner && { defaults: { systemAgent: { agentId: "main" } } }),
      };
      const accountId = "staff";
      const agentId = "invoices";
      const chat = { topics: { "7": { agentId } } };
      cfg.channels!.telegram!.accounts = {
        staff: {
          botToken: "654321:staff",
          dmPolicy: "allowlist",
          allowFrom: ["456"],
          groups: { "-100123": chat },
          direct: { "456": chat },
        },
      };
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: -100123, type: "supergroup", is_forum: true } : undefined;
      const scope = resolveTelegramAccountTopicCacheScope(
        resolveStorePath(cfg.session?.store, { agentId }),
        accountId,
      );
      await updateTopicMetadata(
        parent,
        7,
        { name: systemOwner ? "Old name" : "Invoices" },
        scope,
        "edit",
        "observe",
      );
      if (systemOwner) {
        cfg.channels!.telegram!.actions = { editForumTopic: true };
        await invoke(
          "topic-edit",
          { chatId: parent, threadId: 7, name: "Invoices" },
          { accountId },
        );
        expect(requests).toEqual([
          {
            method: "editForumTopic",
            fields: { chat_id: parent, message_thread_id: 7, name: "Invoices" },
          },
        ]);
        resetTelegramTopicNameCacheForTest();
        resetPluginStateStoreForTests();
        expect((await getTopicMetadata(parent, 7, scope))?.name).toBe("Old name");
      }
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId,
        parent,
        ...directoryContext,
      });
      expect(page.entries).toEqual([
        { id: `${parent}:topic:7`, kind: parent === "456" ? "user" : "group", name: "Invoices" },
      ]);
      expect(requests.map(({ method }) => method)).toEqual([
        ...(systemOwner ? ["editForumTopic"] : []),
        ...(parent === "456" ? [] : ["getChat"]),
      ]);
      if (parent === "456") {
        const current = await invoke(
          "thread-list",
          {},
          {
            ...trusted,
            accountId,
            requesterAccountId: accountId,
            requesterSenderId: parent,
            sessionKey: "agent:invoices:telegram:staff:direct:456:topic:7",
            toolContext: {
              currentChannelProvider: "telegram",
              currentChannelId: "telegram:456:topic:7",
              currentChatType: "direct",
            },
          },
        );
        expect(current.details).toMatchObject({
          threads: [{ target: "456:topic:7", label: "Invoices" }],
        });
      }
    },
  );

  it("keeps the account cache owner when a different agent lists its topic", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, invoices: {} } };
    cfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
    cfg.channels!.telegram!.direct = { "456": { topics: { "7": { agentId: "invoices" } } } };
    for (const agentId of ["main", "invoices"]) {
      const scope = resolveTelegramAccountTopicCacheScope(
        resolveStorePath(cfg.session?.store, { agentId }),
        "default",
      );
      await updateTopicMetadata("456", 7, { name: agentId }, scope, "edit", "observe");
    }
    const page = await prepareTelegramThreadListing({
      cfg,
      agentId: "invoices",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    });
    expect(page.entries.map(({ name }) => name)).toEqual(["main"]);
  });

  it("keeps forum metadata separate when two accounts share a configured topic and store", async () => {
    cfg.channels!.telegram!.accounts = {
      alerts: { botToken: "654321:topic-list-fixture" },
      other: { botToken: "789012:topic-list-fixture" },
    };
    cfg.channels!.telegram!.groups = { "-1001": { topics: { "33": {} } } };
    cfg.channels!.telegram!.actions = { editForumTopic: true, manageForumTopics: true };
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
    const list = (accountId: string) =>
      prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId,
        parent: "-1001",
        ...directoryContext,
      });
    const topic = { chatId: "-1001", threadId: 33 };
    const address = { target: "-1001:topic:33" };
    await invoke("topic-edit", { ...topic, name: "Other account" }, { accountId: "other" });
    await invoke("thread-close", topic, { accountId: "other" });
    resetTelegramTopicNameCacheForTest();
    const first = await list("alerts");
    expect(first.entries).toEqual([{ kind: "group", id: address.target, name: undefined }]);
    expect(first.resolve(address)).toMatchObject({
      source: "configured",
      name: undefined,
      closed: undefined,
      observedAt: undefined,
    });
    await invoke("topic-edit", { ...topic, name: "Alerts" }, { accountId: "alerts" });
    resetTelegramTopicNameCacheForTest();
    expect((await list("other")).resolve(address)).toMatchObject({
      source: "observed",
      name: "Other account",
      closed: true,
      observedAt: expect.any(Number),
    });
    expect((await list("alerts")).resolve(address)).toMatchObject({
      source: "observed",
      name: "Alerts",
      closed: undefined,
      observedAt: expect.any(Number),
    });
  });

  it.each([
    ["a topic suffix", "-1001:topic:7", false],
    ["a malformed acknowledgement", "not-a-chat", true],
    ["a disabled chat", "-1002", false],
    ["a disabled chat acknowledgement", "-1002", true],
    ["a group without topics", "-1003", false],
  ] as const)("uses the caller's input error for %s", async (_, parent, acknowledge) => {
    cfg.channels!.telegram!.groups = { "-1002": { enabled: false } };
    fixture.responseFor = (method) =>
      method === "getChat" ? { id: -1003, type: "supergroup", is_forum: false } : undefined;
    const args = {
      cfg,
      accountId: "default",
      parent,
      ...directoryContext,
      inputError: RangeError,
    };
    await expect(
      acknowledge
        ? acknowledgeTelegramThreadNotice({ ...args, operatorId: "operator" })
        : prepareTelegramThreadListing({ ...args, agentId: "main" }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(requests.map(({ method }) => method)).toEqual(parent === "-1003" ? ["getChat"] : []);
  });

  it("guides the operator to an enabled chat before probing a disabled Telegram directory", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { enabled: false } };
    await expect(
      prepareTelegramThreadListing({
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "-1001",
        ...directoryContext,
      }),
    ).rejects.toThrow(/Check the account or choose an enabled chat/);
    expect(requests).toEqual([]);
  });

  it("uses account-attributed forum evidence, skips disabled topics, and does not touch the cache when listing", async () => {
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    cfg.channels!.telegram!.groups = {
      "-1001": { topics: { "11": {}, "34": { enabled: false } } },
    };
    fixture.responseFor = () => ({ id: -1001, type: "supergroup", is_forum: true });
    await updateTopicMetadata(
      "-1001",
      22,
      { name: "Seen", closed: true },
      scope,
      "edit",
      "observe",
    );
    const otherScope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "other",
    );
    await updateTopicMetadata(
      "-1001",
      33,
      { name: "Other account" },
      otherScope,
      "edit",
      "observe",
    );
    await updateTopicMetadata("-1001", 34, { name: "Disabled" }, scope, "edit", "observe");
    await updateTopicMetadata("-1002", 55, { name: "Elsewhere" }, scope, "edit", "observe");
    const before = await readTelegramTopicSnapshot("-1001", scope);
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "-1001",
      ...directoryContext,
    };
    const page = await prepareTelegramThreadListing(input);
    expect(page.entries.map((entry) => entry.id)).toEqual(["-1001:topic:11", "-1001:topic:22"]);
    expect(page.resolve({ target: "telegram:-1001", threadId: "22" })).toMatchObject({
      source: "observed",
      target: "-1001:topic:22",
      name: "Seen",
      closed: true,
      observedAt: expect.any(Number),
    });
    expect(page.resolve({ target: "telegram:-1001", threadId: "1" })?.target).toBe("-1001:topic:1");
    expect(page.resolve({ target: "telegram:-1001:topic:34" })).toBeUndefined();
    expect(page.resolve({ target: "telegram:-1001:topic:22", threadId: "23" })).toBeUndefined();
    expect(page.resolve({ target: "telegram:-1001:direct-topic:22" })).toBeUndefined();
    expect(page.resolve({ target: "-1002:topic:55" })).toBeUndefined();
    expect(await readTelegramTopicSnapshot("-1001", scope)).toEqual(before);
    await page.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    const reopened = await prepareTelegramThreadListing(input);
    expect(reopened.onRegistered).toBeUndefined();
    expect(reopened.entries.map((entry) => entry.id)).toEqual(["-1001:topic:11", "-1001:topic:22"]);
  });

  it("scopes topic backfill to the stores without repeating the operator notice", async () => {
    const input = { agentId: "main", accountId: "default", parent: "456", ...directoryContext };
    const view = { operatorId: "operator-a" };
    const storeConfig = (name: string) => ({
      ...cfg,
      session: { store: path.join(state.stateDir, name, "{agentId}", "sessions.json") },
    });
    const stores = [storeConfig("first"), storeConfig("second")];
    for (const [index, config] of stores.entries()) {
      const scope = resolveTelegramAccountTopicCacheScope(
        resolveStorePath(config.session.store, { agentId: input.agentId }),
        input.accountId,
      );
      await updateTopicMetadata("456", 77 + index, { name: "Prior DM" }, scope);
    }
    for (const [index, config] of stores.entries()) {
      resetTelegramTopicNameCacheForTest();
      const request = { ...input, cfg: config };
      const page = await prepareTelegramThreadListing(request);
      expect(page.entries.map(({ id }) => id)).toEqual([`456:topic:${77 + index}`]);
      await page.onRegistered?.();
      if (index === 0) {
        expect(await page.notice?.(view)).toContain("known Telegram topics");
        await acknowledgeTelegramThreadNotice({ ...request, ...view });
      } else {
        expect(await page.notice?.(view)).toBeUndefined();
      }
    }
    for (const config of stores) {
      const page = await prepareTelegramThreadListing({ ...input, cfg: config });
      expect(page.entries).toEqual([]);
      expect(await page.notice?.(view)).toBeUndefined();
    }
  });

  it("distinguishes imported names from configured and bound topics across pages", async () => {
    const accountId = "default";
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      accountId,
    );
    cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
    cfg.bindings = [
      {
        agentId: "main",
        match: { channel: "telegram", accountId, peer: { kind: "direct", id: "456:topic:79" } },
      },
    ];
    for (const id of [76, 77, 78, 79]) {
      await updateTopicMetadata("456", id, { name: "Saved " + id }, scope);
    }
    const list = () =>
      prepareTelegramThreadListing({
        cfg,
        accountId,
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
    const first = await list();
    expect(first.entries.map(({ id }) => id).toSorted()).toEqual([
      "456:topic:76",
      "456:topic:77",
      "456:topic:78",
      "456:topic:79",
    ]);
    const expected = [
      [76, "imported"],
      [77, "imported"],
      [78, "configured"],
      [79, "binding"],
    ] as const;
    const checkSources = (page: typeof first) => {
      for (const [id, source] of expected) {
        expect(page.resolve({ target: "456:topic:" + id })).toMatchObject({
          name: "Saved " + id,
          source,
          observedAt: undefined,
        });
      }
    };
    checkSources(first);
    await first.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    const second = await list();
    checkSources(second);
    expect(second.entries.map(({ id }) => id).toSorted()).toEqual(["456:topic:78", "456:topic:79"]);
    expect(second.onRegistered).toBeUndefined();
  });

  it("retains skipped private topics until they are eligible for backfill", async () => {
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    await updateTopicMetadata("456", 77, { name: "Paused" }, scope);
    await updateTopicMetadata("456", 78, { name: "Open" }, scope);
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": { enabled: false } } } };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const page = await prepareTelegramThreadListing(input);
    expect(page.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
    await page.onRegistered?.();
    resetTelegramTopicNameCacheForTest();
    delete cfg.channels!.telegram!.direct;
    const enabled = await prepareTelegramThreadListing(input);
    expect(enabled.entries.map(({ id }) => id).toSorted()).toEqual([
      "456:topic:77",
      "456:topic:78",
    ]);
    await enabled.onRegistered?.();
    const restored = await prepareTelegramThreadListing(input);
    expect(restored.entries).toEqual([]);
    expect(
      restored.resolve({ target: "telegram:456", peerId: "456:topic:77", threadId: "77" })?.name,
    ).toBe("Paused");
  });

  it.each([false, true])(
    "keeps private topics available after a checkpoint read fails unless cancelled (%s)",
    async (cancel) => {
      const cache = resolveTelegramAccountTopicCacheScope(
        resolveStorePath(cfg.session?.store, { agentId: "main" }),
        "default",
      );
      await updateTopicMetadata("456", 77, { name: "Prior DM" }, cache);
      cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
      let current = true;
      const assertCurrent = () => {
        if (!current) {
          throw new Error("Listing cancelled");
        }
      };
      const input = {
        cfg,
        agentId: "main",
        accountId: "default",
        parent: "456",
        inputError: Error,
        assertCurrent,
      };
      const progress = topicProgress.openTelegramTopicProgress(assertCurrent);
      const lookup = vi.spyOn(progress, "lookup").mockImplementationOnce(async () => {
        current = !cancel;
        throw new Error("Checkpoint unavailable");
      });
      const open = vi
        .spyOn(topicProgress, "openTelegramTopicProgress")
        .mockReturnValueOnce(progress);
      try {
        const pending = prepareTelegramThreadListing(input);
        if (cancel) {
          await expect(pending).rejects.toThrow("Listing cancelled");
          return;
        }
        const listing = await pending;
        expect(listing.entries.map(({ id }) => id).toSorted()).toEqual([
          "456:topic:77",
          "456:topic:78",
        ]);
        expect(listing.resolve({ target: "456:topic:77" })?.name).toBe("Prior DM");
        await listing.onRegistered?.();
        const reopened = await prepareTelegramThreadListing(input);
        expect(reopened.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
        expect(reopened.onRegistered).toBeUndefined();
        expect(reopened.resolve({ target: "456:topic:77", threadId: "77" })?.name).toBe("Prior DM");
      } finally {
        open.mockRestore();
        lookup.mockRestore();
      }
    },
  );

  it("keeps configured listings independent of progress reads while the runtime is active", async () => {
    cfg.channels!.telegram!.direct = { "456": { topics: { "78": {} } } };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const progress = topicProgress.openTelegramTopicProgress(input.assertCurrent);
    const lookup = vi.spyOn(progress, "lookup");
    const observe = vi.spyOn(progress, "observe");
    const open = vi.spyOn(topicProgress, "openTelegramTopicProgress").mockReturnValueOnce(progress);
    try {
      const listing = await prepareTelegramThreadListing(input);
      expect(listing.entries.map(({ id }) => id)).toEqual(["456:topic:78"]);
      expect(listing.onRegistered).toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
      expect(observe).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
      lookup.mockRestore();
      observe.mockRestore();
    }

    // A warm snapshot must not outlive the plugin that authorized it.
    clearTelegramRuntimeForTest();
    try {
      await expect(prepareTelegramThreadListing(input)).rejects.toThrow(/runtime not initialized/i);
    } finally {
      setTelegramPluginStateRuntimeForTests();
    }
  });

  it("keeps the prepared notice store and checks request authority outside the plugin call", async () => {
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    await updateTopicMetadata("456", 77, { name: "Prior DM" }, scope);
    let current = true;
    const assertCurrent = () => {
      if (!current) {
        throw new Error("Request cancelled");
      }
    };
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      inputError: Error,
      assertCurrent,
    };
    const listing = await prepareTelegramThreadListing(input);
    const view = { operatorId: "operator-a" };
    clearTelegramRuntimeForTest();
    try {
      await expect(listing.notice?.(view)).resolves.toContain("known Telegram topics");
      current = false;
      await expect(listing.onRegistered?.()).rejects.toThrow(/cancelled/);
      await expect(listing.notice?.({ ...view, operatorId: "operator-b" })).rejects.toThrow(
        /cancelled/,
      );
    } finally {
      setTelegramPluginStateRuntimeForTests();
    }
    await expect(acknowledgeTelegramThreadNotice({ ...input, ...view })).rejects.toThrow(
      /cancelled/,
    );
    current = true;
    const reopened = await prepareTelegramThreadListing(input);
    expect(reopened.onRegistered).toBeDefined();
    expect(await reopened.notice?.({ ...view, operatorId: "operator-b" })).toContain(
      "known Telegram topics",
    );
  });

  it.each(["-1001", "456"])(
    "keeps the notice pending while chat %s is disabled",
    async (parent) => {
      fixture.responseFor = (method) =>
        method === "getChat" ? { id: -1001, type: "supergroup", is_forum: true } : undefined;
      const input = {
        cfg,
        accountId: "default",
        agentId: "main",
        parent,
        ...directoryContext,
        inputError: RangeError,
      };
      const view = { operatorId: "operator" };
      const notice = async (elapsedMs = 0) => {
        const page = await prepareTelegramThreadListing(input);
        if (!elapsedMs) {
          return page.notice?.(view);
        }
        // Keep getChat on real time or its shared rate limiter delays later requests.
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + elapsedMs);
        try {
          return await page.notice?.(view);
        } finally {
          clock.mockRestore();
        }
      };
      expect(await notice()).toContain("known Telegram topics");

      const telegram = cfg.channels!.telegram!;
      telegram.groups = { "-1001": { enabled: false } };
      telegram.direct = { "*": { enabled: false } };
      const before = requests.length;
      const open = vi.spyOn(topicProgress, "openTelegramTopicProgress");
      try {
        await expect(acknowledgeTelegramThreadNotice({ ...input, ...view })).rejects.toBeInstanceOf(
          RangeError,
        );
        expect(open).not.toHaveBeenCalled();
        expect(requests).toHaveLength(before);
      } finally {
        open.mockRestore();
      }

      telegram.groups = { "-1001": { enabled: true } };
      telegram.direct = { "*": { enabled: false }, "456": { enabled: true } };
      resetPluginStateStoreForTests();
      expect(await notice(61_000)).toContain("known Telegram topics");
      const after = requests.length;
      await acknowledgeTelegramThreadNotice({ ...input, ...view });
      expect(requests).toHaveLength(after);
      resetPluginStateStoreForTests();
      expect(await notice(122_000)).toBeUndefined();
    },
  );

  it("acknowledges the operator notice independently of backfill, by account, user and chat", async () => {
    const scope = resolveTelegramAccountTopicCacheScope(
      resolveStorePath(cfg.session?.store, { agentId: "main" }),
      "default",
    );
    await updateTopicMetadata("456", 77, { name: "Prior DM" }, scope);
    const input = {
      cfg,
      agentId: "main",
      accountId: "default",
      parent: "456",
      ...directoryContext,
    };
    const first = await prepareTelegramThreadListing(input);
    expect(first.entries.map((entry) => entry.id)).toEqual(["456:topic:77"]);
    const view = { operatorId: "operator-a" };
    await acknowledgeTelegramThreadNotice({ ...input, ...view });
    const competing = await prepareTelegramThreadListing(input);
    const displayed = await Promise.all([first.notice?.(view), competing.notice?.(view)]);
    expect(displayed.filter(Boolean)).toEqual([expect.stringContaining("known Telegram topics")]);
    await first.onRegistered?.();
    const next = await prepareTelegramThreadListing(input);
    expect(next.entries).toEqual([]);
    expect(await next.notice?.(view)).toBeUndefined();
    const interruptedDisplay = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    try {
      expect(await next.notice?.(view)).toContain("known Telegram topics");
    } finally {
      interruptedDisplay.mockRestore();
    }
    await acknowledgeTelegramThreadNotice({ ...input, ...view });
    resetTelegramTopicNameCacheForTest();
    const reopened = await prepareTelegramThreadListing(input);
    expect(await reopened.notice?.(view)).toBeUndefined();
    expect(await reopened.notice?.({ ...view, operatorId: "operator-b" })).toContain(
      "known Telegram topics",
    );
    for (const override of [{ parent: "457" }, { accountId: "other" }]) {
      const other = await prepareTelegramThreadListing({ ...input, ...override });
      expect(await other.notice?.(view)).toContain("known Telegram topics");
      expect(other.entries).toEqual([]);
    }
  });

  it("names the requested action when the Telegram account is unavailable", async () => {
    cfg.channels!.telegram!.enabled = false;
    const current = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:telegram:group:-1001:topic:77",
      toolContext: { ...trusted.toolContext, currentChatType: "group" as const },
    };
    await expect(invoke("thread-list", {}, current)).rejects.toThrow(
      /thread listing is unavailable.*enabled and configured/,
    );
    await expect(invoke("read", {}, current)).rejects.toThrow(
      "Telegram history is unavailable for the current account.",
    );
    expect(requests).toEqual([]);
  });

  it("lists only the authenticated inbox topic without exposing forum history or metadata", async () => {
    cfg.channels!.telegram!.groups = { "-1001": { allowFrom: ["456"] } };
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("-1001", 77, { name: "Forum only" }, scope, "inbound");
    const target = "-1001:direct-topic:77";
    const current = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:telegram:group:" + target,
      toolContext: {
        ...trusted.toolContext,
        currentChannelId: "telegram:" + target,
        currentMessagingTarget: "-1001",
        currentChatType: "group" as const,
        currentThreadTs: "77",
      },
    };
    const page = await invoke("thread-list", { target, threadId: "77" }, current);
    expect(page.details).toMatchObject({
      parent: "-1001",
      scope: "current",
      threads: [{ target, threadId: "77" }],
    });
    expect(JSON.stringify(page.details)).not.toContain("Forum only");
    await observeTelegramTopic({
      cfg,
      accountId: "default",
      chatId: "-1001",
      thread: { scope: "direct-messages", id: 77 },
    });
    const observedAt = (await readTelegramTopicSnapshot("-1001", scope, "direct-messages")).get(
      77,
    )?.observedAt;
    expect(observedAt).toEqual(expect.any(Number));
    resetTelegramTopicNameCacheForTest();
    resetPluginStateStoreForTests();
    const reopened = await invoke("thread-list", { target, threadId: "77" }, current);
    expect(reopened.details).toHaveProperty("threads", [
      { target, threadId: "77", thread: { source: "session", observedAt } },
    ]);
    for (const args of [
      { target: "-1001:topic:77" },
      { target: "-1001:direct-topic:78" },
      { directMessagesTopicId: "78" },
      { messageThreadId: "77" },
    ]) {
      await expect(invoke("thread-list", args, current)).rejects.toThrow(/exact topic/);
    }
    await expect(
      invoke(
        "thread-list",
        {},
        {
          ...current,
          toolContext: { ...current.toolContext, currentMessagingTarget: "-1001:topic:77" },
        },
      ),
    ).rejects.toThrow(/exact topic/);
    await expect(
      invoke("thread-list", {}, { ...current, requesterSenderId: "999" }),
    ).rejects.toThrow(/thread listing.*group policy.*allowed chat or topic/);
    await expect(invoke("read", {}, current)).rejects.toThrow(
      /authenticated current group session.*exact topic/,
    );
    expect(requests).toEqual([]);
  });

  it("requires an addressed private conversation even when the reply ID matches a known topic", async () => {
    const input = {
      cfg,
      accountId: "default",
      agentId: "main",
      parent: "456",
      ...directoryContext,
    };
    const bare = { target: "telegram:456", threadId: "77" };
    const topic = { ...bare, peerId: "456:topic:77" };
    const page = await prepareTelegramThreadListing(input);
    expect(page.resolve(bare)).toBeUndefined();
    expect(page.resolve({ ...bare, target: "tg:default:456" })).toBeUndefined();
    expect(page.resolve({ ...bare, target: "456:77" })?.target).toBe("456:topic:77");
    expect(page.resolve({ ...bare, target: "456:topic:78" })).toBeUndefined();

    cfg.channels!.telegram!.direct = { "456": { topics: { "77": {} } } };
    const configured = await prepareTelegramThreadListing(input);
    expect(configured.resolve(bare)).toBeUndefined();
    expect(configured.resolve(topic)).toMatchObject({
      target: "456:topic:77",
      source: "configured",
    });
    delete cfg.channels!.telegram!.direct;
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Confirmed" }, scope, "inbound");
    const observed = await prepareTelegramThreadListing(input);
    expect(observed.resolve(bare)).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "456:topic:78" })).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "tg:other:456:77" })).toBeUndefined();
    expect(observed.resolve({ ...topic, peerId: "654:topic:77" })).toBeUndefined();
    const addressed = { target: "telegram:456:topic:77", threadId: "77" };
    expect(observed.resolve({ ...addressed, peerId: "456" })?.target).toBe("456:topic:77");
    expect.soft(observed.resolve({ ...addressed, peerId: "654" })).toBeUndefined();
    expect.soft(observed.resolve({ ...addressed, peerId: "tg:other:456" })).toBeUndefined();
    expect.soft(observed.resolve({ ...addressed, peerId: "@default:456" })).toBeUndefined();
    const qualified = observed.resolve({ ...addressed, peerId: "telegram:DEFAULT:456" });
    expect.soft(qualified?.target).toBe("456:topic:77");
    expect.soft(observed.resolve({ ...addressed, peerId: "456:direct-topic:77" })).toBeUndefined();
    expect(observed.resolve(topic)).toMatchObject({ target: "456:topic:77", name: "Confirmed" });
    expect(observed.resolve({ ...bare, threadId: "78" })).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it("keeps ordinary private replies out of delegated listings even with a cached title", async () => {
    cfg.channels!.telegram!.dmPolicy = "open";
    cfg.channels!.telegram!.allowFrom = ["*"];
    const context = {
      ...trusted,
      requesterSenderId: "456",
      sessionKey: "agent:main:main",
      toolContext: {
        ...trusted.toolContext,
        currentChannelId: "telegram:456",
        currentChatType: "direct" as const,
        currentThreadTs: "77",
      },
    };
    const list = async () => (await invoke("thread-list", {}, context)).details;
    expect(await list()).toMatchObject({ parent: "456", threads: [] });
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Unrelated" }, scope, "inbound");
    expect(await list()).toMatchObject({ parent: "456", threads: [] });
    await expect(invoke("thread-list", { target: "456:topic:77" }, context)).rejects.toThrow(
      /exact topic/,
    );
    expect(requests).toEqual([]);
  });

  it.each([
    ["chat", { direct: { "456": { enabled: false } } }, /Telegram chat is disabled/],
    ["policy", { dmPolicy: "disabled" }, /Telegram DM policy blocks this chat/],
  ] as const)(
    "identifies disabled %s access when listing an ordinary DM",
    async (_scope, config, reason) => {
      cfg.channels!.telegram = { ...cfg.channels!.telegram, ...config };
      await expect(
        invoke(
          "thread-list",
          {},
          {
            ...trusted,
            requesterSenderId: "456",
            sessionKey: "agent:main:main",
            toolContext: {
              ...trusted.toolContext,
              currentChannelId: "telegram:456",
              currentChatType: "direct",
            },
          },
        ),
      ).rejects.toThrow(reason);
      expect(requests).toEqual([]);
    },
  );

  const privateTopicContext = () => ({
    ...trusted,
    requesterSenderId: "456",
    sessionKey: "agent:main:telegram:direct:456:topic:77",
    toolContext: {
      ...trusted.toolContext,
      currentChannelId: "telegram:456:topic:77",
      currentChatType: "direct" as const,
    },
  });

  it("rechecks paired DM senders and topic overrides before reading a private listing", async () => {
    const current = privateTopicContext();
    const telegram = cfg.channels!.telegram!;
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    const list = async () => (await invoke("thread-list", {}, current)).details;
    const denied = async () => {
      resetTelegramTopicNameCacheForTest();
      const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
      try {
        await expect(list()).rejects.toThrow(/Telegram DM policy blocks this chat/);
        expect(open).not.toHaveBeenCalled();
      } finally {
        open.mockRestore();
      }
    };
    const allowed = async () => {
      expect(await list()).toMatchObject({
        scope: "current",
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
    };
    telegram.dmPolicy = "pairing";
    await addChannelAllowFromStoreEntry({ channel: "telegram", accountId: "other", entry: "456" });
    await denied();
    await addChannelAllowFromStoreEntry({
      channel: "telegram",
      accountId: "default",
      entry: "456",
    });
    await allowed();
    telegram.direct = { "456": { allowFrom: ["456"], topics: { "77": { allowFrom: ["999"] } } } };
    await denied();
    telegram.direct = { "456": { allowFrom: ["999"], topics: { "77": { allowFrom: ["456"] } } } };
    await allowed();
    delete telegram.direct;
    const operator = async () => {
      const page = await prepareTelegramThreadListing({
        cfg,
        accountId: "default",
        agentId: "main",
        parent: "456",
        ...directoryContext,
      });
      expect(page.entries).toEqual([{ id: "456:topic:77", kind: "user", name: "Invoices" }]);
    };
    telegram.dmPolicy = "allowlist";
    telegram.allowFrom = ["456"];
    await operator();
    await allowed();
    telegram.allowFrom = ["999"];
    await denied();
    await operator();
    telegram.allowFrom = ["456"];
    await allowed();
    telegram.direct = { "456": { allowFrom: ["999"] } };
    await denied();
    telegram.direct = { "456": { dmPolicy: "disabled" } };
    await denied();
    expect(requests).toEqual([]);
  });

  it("keeps the current topic address when optional metadata is unavailable", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    const unavailable = () => {
      throw new Error("Topic store unavailable");
    };
    try {
      open.mockImplementationOnce(unavailable);
      const page = await invoke("thread-list", {}, current);
      expect(page.details).toEqual(
        expect.objectContaining({
          scope: "current",
          threads: [{ target: "456:topic:77", threadId: "77", thread: { source: "session" } }],
        }),
      );
      open.mockImplementationOnce(unavailable);
      await expect(readTelegramTopicSnapshot("456", scope)).rejects.toThrow(
        "Topic store unavailable",
      );
      expect((await invoke("thread-list", {}, current)).details).toMatchObject({
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
    } finally {
      open.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  it("reads one cold topic key without hydrating the directory", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    await recordTopicCreation("456", 77, { name: "Invoices" }, scope, "inbound");
    await recordTopicCreation("456", 78, { name: "Other" }, scope, "inbound");
    resetTelegramTopicNameCacheForTest();
    const open = vi.spyOn(getTelegramRuntime().state, "openKeyedStoreV2");
    const read = () => invoke("thread-list", {}, current);
    try {
      expect((await read()).details).toMatchObject({
        threads: [{ target: "456:topic:77", label: "Invoices" }],
      });
      const result = open.mock.results[0];
      if (result?.type !== "return") {
        throw new Error("Missing topic store");
      }
      const lookup = vi.spyOn(result.value, "lookup");
      const scan = vi.spyOn(result.value, "entries");
      try {
        lookup.mockRejectedValueOnce(new Error("Topic read unavailable"));
        const page = await read();
        expect(page.details).toEqual(
          expect.objectContaining({
            threads: [{ target: "456:topic:77", threadId: "77", thread: { source: "session" } }],
          }),
        );
        expect(lookup).toHaveBeenCalledExactlyOnceWith("456:77");
        expect(scan).not.toHaveBeenCalled();
        expect((await read()).details).toMatchObject({
          threads: [{ target: "456:topic:77", label: "Invoices" }],
        });
      } finally {
        lookup.mockRestore();
        scan.mockRestore();
      }
    } finally {
      open.mockRestore();
    }
    expect(requests).toEqual([]);
  });

  it.each([
    ["pageToken", "next"],
    ["page_token", "next"],
    ["pageSize", 5],
    ["page_size", 5],
    ["around", "88"],
    ["before", "88"],
    ["after", "88"],
    ["fromMe", true],
    ["from_me", true],
    ["guildId", "123"],
    ["guild_id", "123"],
    ["includeArchived", true],
    ["include_archived", true],
  ] as const)("rejects %s on a delegated topic listing", async (key, value) => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    await expect(invoke("thread-list", { [key]: value }, privateTopicContext())).rejects.toThrow(
      /Omit paging and guild filters/,
    );
    expect(requests).toEqual([]);
  });

  it("keeps a delegated listing within the exact authenticated DM topic", async () => {
    cfg.channels!.telegram!.allowFrom = ["456"];
    const current = privateTopicContext();
    const page = await invoke("thread-list", {}, current);
    expect(page.details).toEqual({
      ok: true,
      scope: "current",
      parent: "456",
      partial: true,
      hasMore: false,
      threads: [expect.objectContaining({ target: "456:topic:77", threadId: "77" })],
    });
    for (const args of [{ threadId: "78" }, { target: "457" }, { to: "456:topic:78" }]) {
      await expect(invoke("thread-list", args, current)).rejects.toThrow(
        /exact topic.*Omit the target to list the current topic/,
      );
    }
    await expect(invoke("thread-list", {}, { ...current, accountId: "other" })).rejects.toThrow(
      /exact topic/,
    );
    await expect(
      invoke("thread-list", {}, { ...current, requesterSenderId: "999" }),
    ).rejects.toThrow(/exact topic/);
    await expect(invoke("thread-list", { to: "456" })).rejects.toThrow(/conversations.list/);
    cfg.channels!.telegram!.direct = { "456": { topics: { "77": { enabled: false } } } };
    await expect(invoke("thread-list", {}, current)).rejects.toThrow(
      /private Telegram topic is disabled/,
    );
    expect(requests).toEqual([]);
  });

  it("retains account- and topic-bound historical authority after the cache restarts", async () => {
    cfg.channels!.telegram!.accounts = { work: { botToken: "654321:other-account" } };
    const cache = createTelegramMessageCache({
      scope: resolveTelegramMessageCacheScope(
        resolveStorePath(cfg.session?.store, { agentId: "main" }),
      ),
    });
    const message = (id: number, thread: number) =>
      ({
        message_id: id,
        message_thread_id: thread,
        is_topic_message: true,
        date: 1_736_380_700,
        chat: { id: -1001, type: "supergroup", title: "QA", is_forum: true },
        text: "historical context",
        from: { id: 1, is_bot: false, first_name: "QA" },
      }) satisfies Message.TextMessage;
    for (const [id, thread, observed] of [
      [900, 77, true],
      [898, 77, false],
      [897, 88, true],
    ] as const) {
      const msg: unknown = {
        ...message(id, thread),
        ...(id === 900 ? { reply_to_message: message(899, 77) } : {}),
      };
      if (!isTelegramMessageCacheSourceMessage(msg)) {
        throw new Error("Invalid Telegram cache source fixture");
      }
      await cache.record({
        accountId: "default",
        chatId: -1001,
        msg,
        threadId: thread,
        ...(observed ? { providerObservedThread: { scope: "forum" as const, id: thread } } : {}),
      });
    }
    resetTelegramMessageCacheForTest();
    const mutate = (messageId: number, accountId = "default") =>
      invoke(
        "delete",
        { chatId: "-1001:topic:77", messageId },
        {
          ...trusted,
          accountId,
          requesterAccountId: accountId,
        },
      );
    await mutate(900);
    await mutate(899);
    await expect(mutate(898)).rejects.toThrow(/provider-observed binding/);
    await expect(mutate(897)).rejects.toThrow(/provider-observed binding/);
    await expect(mutate(900, "work")).rejects.toThrow(/provider-observed binding/);
    expect(requests.map(({ fields }) => fields.message_id)).toEqual([900, 899]);
  });

  it("reads a routed account owner's persisted send observation after restart", async () => {
    cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {}, research: {} } };
    cfg.channels!.telegram!.accounts = { alerts: { botToken: "654321:routed-alerts" } };
    cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "alerts" } }];
    await recordOutboundMessageForPromptContext({
      cfg,
      account: { accountId: "alerts", name: "Alerts" },
      chatId: -1001,
      messageId: 902,
      message: {
        message_id: 902,
        message_thread_id: 77,
        date: 1_736_380_700,
        chat: { id: -1001, type: "supergroup", title: "QA" },
        text: "earlier reply",
      },
      successfulSendThread: { scope: "forum", id: 77 },
    });
    resetTelegramMessageCacheForTest();
    await invoke(
      "delete",
      { chatId: "-1001:topic:77", messageId: 902 },
      { ...trusted, accountId: "alerts", requesterAccountId: "alerts" },
    );
    expect(endpoints).toEqual(["/bot654321:routed-alerts/deleteMessage"]);
    expect(requests[0]!.fields).toEqual({ chat_id: "-1001", message_id: 902 });
  });

  it("keeps direct operator bypass local to its concurrent operation", async () => {
    const params = { chatId: "-1001:topic:77", messageId: 800 };
    const outcomes = await Promise.allSettled([
      invoke("delete", params),
      invoke("delete", params, trusted),
    ]);
    expect(outcomes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
    expect(requests.map(({ fields }) => fields.message_id)).toEqual([800]);
  });

  it("uses the configured default account for reaction permission and the actual endpoint", async () => {
    cfg.channels!.telegram = {
      ...fixture.cfg.channels.telegram,
      defaultAccount: "kitt",
      reactionLevel: "minimal",
      actions: { reactions: false },
      accounts: { kitt: { botToken: "654321:default-kitt", actions: { reactions: true } } },
    };
    await invoke("react", { chatId: "123", messageId: 456, emoji: "👍" });
    expect(endpoints).toEqual(["/bot654321:default-kitt/setMessageReaction"]);
  });

  it("bounds rejected-reaction guidance while preferring portable alternatives", async () => {
    rejections.push("Bad Request: REACTION_INVALID");
    fixture.responseFor = (method) =>
      method === "getChat"
        ? {
            id: 123,
            type: "private",
            first_name: "Fixture",
            available_reactions: [...customEmojis(25), { type: "emoji", emoji: "👍" }],
          }
        : undefined;
    const result = await invoke("react", { chatId: "123", messageId: 456, emoji: "✅" });
    expect(result.details).toMatchObject({ ok: false });
    const details = JSON.stringify(result.details);
    expect(details).toContain("👍");
    expect(details).toContain("9018");
    expect(details).not.toContain("9019");
    expect(requests.map(({ method }) => method)).toEqual(["setMessageReaction", "getChat"]);
  });

  it.each([false, true])(
    "distinguishes unrestricted reactions from failed discovery (failed: %s)",
    async (failed) => {
      rejections.push(
        "Bad Request: REACTION_INVALID",
        ...(failed ? ["Bad Request: chat not found"] : []),
      );
      const result = await invoke("react", { chatId: "123", messageId: 456, emoji: "✅" });
      expect(result.details).toMatchObject({ ok: false });
      expect(JSON.stringify(result.details).includes("This chat allows:")).toBe(!failed);
    },
  );

  it("lists bounded topic icons separately from reactions within the current account", async () => {
    fixture.responseFor = () => [
      { emoji: "🎉", custom_emoji_id: "111" },
      { emoji: "🦊" },
      { emoji: "⭐", custom_emoji_id: "222" },
    ];
    const params = { topicIcons: true, limit: 1 };
    await expect(invoke("emoji-list", { ...params, chatId: "-1002" }, trusted)).rejects.toThrow(
      /exact current chat and account/,
    );
    await expect(invoke("emoji-list", params, trusted)).resolves.toMatchObject({
      details: { ok: true, topicIcons: [{ identifier: "111", name: "🎉" }], total: 2 },
    });
    cfg = {
      channels: {
        telegram: {
          ...fixture.cfg.channels.telegram,
          actions: { createForumTopic: false, editForumTopic: false },
        },
      },
    };
    await expect(invoke("emoji-list", params, trusted)).rejects.toThrow(
      /topic creation or editing/,
    );
    expect(requests.map(({ method }) => method)).toEqual(["getForumTopicIconStickers"]);
  });

  it("discovers only the delegated current chat and bounds provider reaction lists", async () => {
    fixture.responseFor = () => ({
      id: -1001,
      type: "supergroup",
      title: "Fixture",
      available_reactions: [{ type: "emoji", emoji: "👍" }, ...customEmojis(120)],
    });
    for (const context of [
      { ...trusted, requesterAccountId: "other" },
      { ...trusted, toolContext: { ...trusted.toolContext, currentChannelProvider: "discord" } },
    ]) {
      await expect(invoke("emoji-list", {}, context)).rejects.toThrow(
        /exact current chat and account/,
      );
    }
    await expect(invoke("emoji-list", { chatId: "-1002" }, trusted)).rejects.toThrow(
      /exact current chat and account/,
    );
    expect(requests).toEqual([]);
    const emojis = [
      { name: "👍", identifier: "👍" },
      { identifier: "9000", type: "custom_emoji" },
    ];
    await expect(invoke("emoji-list", { limit: 2 }, trusted)).resolves.toMatchObject({
      details: { ok: true, emojis },
    });
    const capped = await invoke("emoji-list", { chatId: "-1002", limit: 200 });
    expect(capped.details).toMatchObject({
      emojis: expect.arrayContaining([{ identifier: "9098", type: "custom_emoji" }]),
    });
    expect(JSON.stringify(capped.details)).not.toContain("9099");
    expect(requests.map(({ fields }) => fields.chat_id)).toEqual(["-1001", "-1002"]);
  });

  it.each([
    ["send", { to: "123" }, /content required/i],
    ["poll", conflictingPoll, /mutually exclusive/i],
    [
      "send",
      {
        to: "123",
        location: { latitude: 1, longitude: 2 },
        presentation: { blocks: [{ type: "text", text: "caption" }] },
      },
      /cannot be combined/,
    ],
    ["send", { ...sendInput, buttons: nativeButtons }, /native "buttons" is unsupported/],
  ] as const)("rejects invalid %s input %j", async (action, params, error) => {
    cfg.channels!.telegram!.actions = { sticker: true };
    await expect(invoke(action, params)).rejects.toThrow(error);
    expect(requests).toEqual([]);
  });

  it("preserves structured missing-topic-name validation", async () => {
    cfg.channels!.telegram!.actions = { createForumTopic: true };
    await expect(invoke("topic-create", { chatId: "123" })).rejects.toMatchObject({
      name: "ToolInputError",
      status: 400,
    });
    expect(requests).toEqual([]);
  });

  it.each([undefined, 456.5])("soft-fails invalid reaction message ids (%s)", async (messageId) => {
    await expect(invoke("react", { chatId: "123", messageId, emoji: "👍" })).resolves.toMatchObject(
      { details: { ok: false, reason: "missing_message_id" } },
    );
    expect(requests).toEqual([]);
  });

  it.each(["off", "action"] as const)(
    "soft-fails reactions disabled by %s policy",
    async (policy) => {
      cfg.channels!.telegram = {
        ...fixture.cfg.channels.telegram,
        reactionLevel: policy === "action" ? "minimal" : policy,
        actions: { reactions: policy !== "action" },
      };
      await expect(
        invoke("react", { chatId: "123", messageId: 456, emoji: "👍" }),
      ).resolves.toMatchObject({ details: { ok: false, reason: "disabled" } });
      expect(requests).toEqual([]);
    },
  );

  it.each([
    { action: "send", params: { to: "123", message: "hello" }, gate: "sendMessage" },
    {
      action: "poll",
      params: { to: "123", question: "Ready?", answers: ["Yes", "No"] },
      gate: "poll",
    },
    { action: "delete", params: { chatId: "123", messageId: 456 }, gate: "deleteMessage" },
    { action: "emoji-list", params: { chatId: "123" }, gate: "reactions" },
    { action: "sticker", params: { to: "123", fileId: "sticker" }, gate: "sticker" },
  ] as const)(
    "enforces registered $action gates before provider execution",
    async ({ action, params, gate }) => {
      cfg.channels!.telegram!.actions = { [gate]: false };
      await expect(invoke(action, params)).rejects.toThrow(/disabled/i);
      expect(requests).toEqual([]);
    },
  );

  it.each(["off", "dm"] as const)(
    "enforces inline-button %s scope before sending to groups",
    async (scope) => {
      cfg.channels!.telegram!.capabilities = { inlineButtons: scope };
      await expect(
        invoke("send", {
          to: "-1001",
          message: "Choose",
          presentation: {
            blocks: [{ type: "buttons", buttons: [{ label: "OK", value: "env|prod" }] }],
          },
        }),
      ).rejects.toThrow(/inline buttons/);
      expect(requests).toEqual([]);
    },
  );

  it("rejects sending without a configured credential", async () => {
    cfg = {};
    await expect(invoke("send", { to: "123", message: "hello" })).rejects.toThrow(
      /bot token missing/,
    );
    expect(requests).toEqual([]);
  });
});
