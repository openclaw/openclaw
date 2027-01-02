import fs from "node:fs/promises";
import path from "node:path";
import type { Message } from "grammy/types";
import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  resetGlobalHookRunner,
  initializeGlobalHookRunner,
  createEmptyPluginRegistry,
  addTestHook,
  createTestRegistry,
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { captureEnv } from "openclaw/plugin-sdk/test-env";
import { awaitGateBeforeSettlement, withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { createOpenClawTestState, type OpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { telegramPlugin } from "./channel.js";
import {
  isTelegramMessageCacheSourceMessage,
  resolveTelegramMessageCacheScope,
} from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import {
  clearTelegramRuntimeForTest,
  resetTelegramMessageCacheForTest,
} from "./runtime.test-support.js";
import {
  resolveTelegramTestUpload,
  useTelegramHttpFixture,
} from "./send.telegram-http.test-support.js";
import { getTopicName, resolveTelegramDirectTopicNameCacheScope } from "./topic-name-cache.js";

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

  const yesButton = {
    blocks: [{ type: "buttons", buttons: [{ label: "Yes", value: "yes" }] }],
  };

  it.each([
    {
      name: "a chosen voice file as a document",
      spokenText: undefined,
      fallback: ["sendDocument"],
      delivered: 1,
    },
    {
      name: "only the caption, without counting a file,",
      spokenText: undefined,
      refuseDocument: true,
      fallback: ["sendDocument", "sendMessage"],
      delivered: 0,
    },
    {
      name: "the caption and the other file, counting one,",
      spokenText: undefined,
      refuseDocument: true,
      otherFile: true,
      fallback: ["sendDocument", "sendMessage", "sendPhoto"],
      delivered: 1,
    },
    {
      name: "text it read aloud as text",
      spokenText: "Spoken answer",
      fallback: ["sendMessage"],
      delivered: 0,
    },
    {
      name: "the buttons, and reports the missing answer,",
      message: "",
      presentation: yesButton,
      spokenText: "Spoken answer",
      fallback: ["sendMessage"],
      error: /Delivered: buttons\. Not delivered: note\.ogg \(rejected by Telegram\)/u,
    },
    {
      name: "the buttons and the other file, and reports the missing voice file,",
      message: "",
      presentation: yesButton,
      spokenText: undefined,
      refuseDocument: true,
      otherFile: true,
      fallback: ["sendDocument", "sendMessage", "sendPhoto"],
      error: /Delivered: buttons, \S+\. Not delivered: note\.ogg \(rejected by Telegram\)/u,
    },
  ])(
    "sends $name when voice messages are refused",
    async ({
      message = "Spoken answer",
      presentation,
      spokenText,
      refuseDocument,
      otherFile,
      fallback,
      delivered,
      error,
    }) => {
      const media = path.join(fixture.mediaDir, "note.ogg");
      await fs.writeFile(media, "OggS\0\x02voice-note");
      rejections.push("Bad Request: VOICE_MESSAGES_FORBIDDEN");
      if (refuseDocument) {
        rejections.push("Bad Request: DOCUMENT_INVALID");
      }
      const previousRegistry = getActivePluginRegistry();
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
      );
      try {
        const sending = invoke(
          "send",
          {
            to: "123",
            message,
            presentation,
            mediaUrls: otherFile ? [media, fixture.photoPath] : [media],
            asVoice: true,
            spokenText,
          },
          { mediaAccess: { localRoots: [fixture.mediaDir] } },
        );
        if (error) {
          await expect(sending).rejects.toThrow(error);
          expect(requests.map(({ method }) => method)).toEqual(["sendVoice", ...fallback]);
          return;
        }
        const result = await sending;
        expect(requests.map(({ method }) => method)).toEqual(["sendVoice", ...fallback]);
        expect(result.details).toMatchObject({ ok: true, mediaDelivered: delivered });
      } finally {
        if (previousRegistry) {
          setActivePluginRegistry(previousRegistry);
        } else {
          resetPluginRuntimeStateForTest();
        }
      }
    },
  );

  it("keeps spoken text away from hooks", async () => {
    const media = path.join(fixture.mediaDir, "note.ogg");
    await fs.writeFile(media, "OggS\0\x02voice-note");
    const contents: unknown[] = [];
    const hookRegistry = createEmptyPluginRegistry();
    addTestHook({
      registry: hookRegistry,
      pluginId: "observer",
      hookName: "message_sending",
      handler: (event: { content: string }) => {
        contents.push(event.content);
      },
    });
    const previousRegistry = getActivePluginRegistry();
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    initializeGlobalHookRunner(hookRegistry);
    try {
      await invoke(
        "send",
        { to: "123", message: "", media, asVoice: true, spokenText: "Only spoken" },
        { mediaAccess: { localRoots: [fixture.mediaDir] } },
      );
      expect(requests.map(({ method }) => method)).toEqual(["sendVoice"]);
      expect(contents).toEqual([""]);
    } finally {
      resetGlobalHookRunner();
      if (previousRegistry) {
        setActivePluginRegistry(previousRegistry);
      } else {
        resetPluginRuntimeStateForTest();
      }
    }
  });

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
    "records topic edits in the metadata owner's scope for %s",
    async (chatId) => {
      cfg.agents = { ownership: "explicit", entries: { main: {}, ops: {} } };
      cfg.bindings = [{ agentId: "ops", match: { channel: "telegram", accountId: "alerts" } }];
      cfg.channels!.telegram!.defaultAccount = "alerts";
      cfg.channels!.telegram!.accounts = { alerts: { botToken: "654321:topic-edit-fixture" } };
      cfg.channels!.telegram!.actions = { editForumTopic: true };
      await invoke("topic-edit", { chatId, threadId: 77, name: "Explicit topic title" });
      const ownerStore = resolveStorePath(cfg.session?.store, { agentId: "ops" });
      const scope =
        chatId === "123"
          ? resolveTelegramDirectTopicNameCacheScope(ownerStore, "alerts")
          : ownerStore;
      expect(await getTopicName(chatId, 77, scope)).toBe("Explicit topic title");
      expect(
        await getTopicName(
          chatId,
          77,
          resolveTelegramDirectTopicNameCacheScope(ownerStore, "other"),
        ),
      ).toBeUndefined();
      expect(
        await getTopicName(chatId, 77, resolveStorePath(cfg.session?.store, { agentId: "main" })),
      ).toBeUndefined();
    },
  );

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

  it.each([77, 78])(
    "checks the observed private topic before editing target topic %s",
    async (topicId) => {
      const observed = await recordOutboundMessageForPromptContext({
        cfg,
        account: { accountId: "default" },
        chatId: "1234",
        messageId: 42,
        successfulSendThread: { scope: "dm", id: 77 },
        message: {
          message_id: 42,
          chat: { id: 1234, type: "private" },
          from: { id: 123456, is_bot: true, first_name: "Test Bot" },
          message_thread_id: 77,
          text: "Previous update",
        },
      });
      expect(observed).toBe(true);
      const edit = invoke(
        "edit",
        {
          chatId: `1234:topic:${topicId}`,
          messageId: 42,
          message: "Updated",
        },
        {
          conversationReadOrigin: "delegated",
          requesterAccountId: "default",
          assertScheduledMessageEdit: () => {},
        },
      );
      if (topicId === 77) {
        await edit;
        expect(
          requests.map(({ method, fields }) => [method, fields.chat_id, fields.message_id]),
        ).toEqual([["editMessageText", "1234", 42]]);
      } else {
        await expect(edit).rejects.toThrow("provider-observed binding");
        expect(requests).toEqual([]);
      }
    },
  );

  it("gives a scoped owner a supported recovery step for missing observation without HTTP", async () => {
    await expect(
      invoke(
        "edit",
        {
          chatId: "-1001:topic:1",
          messageId: 42,
          message: "Updated",
        },
        {
          conversationReadOrigin: "delegated",
          requesterAccountId: "default",
          assertScheduledMessageEdit: () => {},
        },
      ),
    ).rejects.toThrow(
      "Reply to the original bot message in that Telegram topic using this account, then retry the automation.",
    );
    expect(requests).toEqual([]);
  });

  it("edits two owner-scoped General-topic messages without an inbound conversation or replacement sends", async () => {
    const edits = [
      { chatId: "-1001:topic:1", messageId: 42 },
      { chatId: "-1002:topic:1", messageId: 73 },
    ];
    const sharedText = "One prepared monthly update";
    const authorized: Array<{ target: string; messageId: string }> = [];
    const context: Partial<ChannelMessageActionContext> = {
      conversationReadOrigin: "delegated",
      requesterAccountId: "default",
      assertScheduledMessageEdit: (target) => {
        authorized.push(target);
        expect([
          { target: "-1001:topic:1", messageId: "42" },
          { target: "-1002:topic:1", messageId: "73" },
        ]).toContainEqual(target);
      },
    };
    for (const edit of edits) {
      const chatId = edit.chatId.split(":")[0]!;
      const observed = await recordOutboundMessageForPromptContext({
        cfg,
        account: { accountId: "default" },
        chatId,
        messageId: edit.messageId,
        successfulSendThread: { scope: "forum", id: 1 },
        message: {
          message_id: edit.messageId,
          chat: { id: chatId, type: "supergroup" },
          from: { id: 123456, is_bot: true, first_name: "Test Bot" },
          message_thread_id: 1,
          text: "Previous monthly update",
        },
      });
      expect(observed).toBe(true);
      await invoke("edit", { ...edit, message: sharedText }, context);
    }
    expect(
      requests.map(({ method, fields }) => [
        method,
        fields.chat_id,
        fields.message_id,
        fields.text,
      ]),
    ).toEqual([
      ["editMessageText", "-1001", 42, sharedText],
      ["editMessageText", "-1002", 73, sharedText],
    ]);
    expect(authorized).toEqual([
      { target: "-1001:topic:1", messageId: "42" },
      { target: "-1001:topic:1", messageId: "42" },
      { target: "-1002:topic:1", messageId: "73" },
      { target: "-1002:topic:1", messageId: "73" },
    ]);
  });

  it.each([
    "missing observation",
    "different topic",
    "different account",
    "unverified topic hint",
  ] as const)(
    "does not let an owner-declared topic substitute for provider proof: %s",
    async (scenario) => {
      if (scenario !== "missing observation") {
        const cache = createTelegramMessageCache({
          scope: resolveTelegramMessageCacheScope(
            resolveStorePath(cfg.session?.store, { agentId: "main" }),
          ),
        });
        await cache.record({
          accountId: scenario === "different account" ? "other" : "default",
          chatId: "-1001",
          msg: {
            message_id: 42,
            message_thread_id: scenario === "different topic" ? 2 : 1,
            chat: { id: -1001, type: "supergroup", title: "Fixture", is_forum: true },
            date: 1_736_380_700,
            from: { id: 123456, is_bot: true, first_name: "Test Bot" },
            text: "Previous update",
          },
          threadId: scenario === "different topic" ? 2 : 1,
          ...(scenario === "unverified topic hint"
            ? {}
            : {
                providerObservedThread: {
                  scope: "forum" as const,
                  id: scenario === "different topic" ? 2 : 1,
                },
              }),
        });
      }
      await expect(
        invoke(
          "edit",
          {
            chatId: "-1001:topic:1",
            messageId: 42,
            message: "updated",
          },
          {
            conversationReadOrigin: "delegated",
            requesterAccountId: "default",
            assertScheduledMessageEdit: () => {},
          },
        ),
      ).rejects.toThrow("provider-observed binding");
      expect(requests).toEqual([]);
    },
  );

  it.each([
    { id: 321, is_bot: false, first_name: "Human" },
    { id: 654321, is_bot: true, first_name: "Other bot" },
  ])("does not edit another author's observed message under an owner scope: %j", async (from) => {
    const cache = createTelegramMessageCache({
      scope: resolveTelegramMessageCacheScope(
        resolveStorePath(cfg.session?.store, { agentId: "main" }),
      ),
    });
    await cache.record({
      accountId: "default",
      chatId: "-1001",
      msg: {
        message_id: 42,
        message_thread_id: 1,
        chat: { id: -1001, type: "supergroup", title: "Fixture", is_forum: true },
        date: 1_736_380_700,
        from,
        text: "Not this bot's message",
      },
      providerObservedThread: { scope: "forum", id: 1 },
      threadId: 1,
    });
    await expect(
      invoke(
        "edit",
        {
          chatId: "-1001:topic:1",
          messageId: 42,
          message: "updated",
        },
        {
          conversationReadOrigin: "delegated",
          requesterAccountId: "default",
          assertScheduledMessageEdit: () => {},
        },
      ),
    ).rejects.toThrow("authored by the current bot");
    expect(requests).toEqual([]);
  });

  it("does not promote model-supplied edit scope or reuse it for delete", async () => {
    const params = {
      chatId: "-1001:topic:1",
      messageId: 42,
      message: "updated",
      assertScheduledMessageEdit: () => {},
      messageEditTargets: [
        {
          channel: "telegram",
          accountId: "default",
          target: "-1001:topic:1",
          messageId: "42",
        },
      ],
    };
    await expect(
      invoke("edit", params, {
        conversationReadOrigin: "delegated",
        requesterAccountId: "default",
      }),
    ).rejects.toThrow("provider-observed binding");
    await expect(
      invoke("delete", params, {
        conversationReadOrigin: "delegated",
        requesterAccountId: "default",
        assertScheduledMessageEdit: () => {},
      }),
    ).rejects.toThrow("provider-observed binding");
    await expect(
      invoke("edit", params, {
        conversationReadOrigin: "delegated",
        requesterAccountId: "default",
        assertScheduledMessageEdit: () => {
          throw new Error("job revoked");
        },
      }),
    ).rejects.toThrow("job revoked");
    expect(requests).toEqual([]);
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
