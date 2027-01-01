import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  registerSessionBindingAdapter,
  testing as bindingTesting,
  type SessionBindingRecord,
} from "openclaw/plugin-sdk/conversation-runtime";
import type {
  PluginHookInboundClaimContext,
  PluginHookInboundClaimEvent,
  PluginHookInboundClaimResult,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  createPluginStateKeyedStoreForTests,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  addTestHook,
  createPluginRecord,
  getActivePluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import * as replyRuntime from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { getReplyFromConfig } from "openclaw/plugin-sdk/reply-runtime";
import {
  applySessionEntryPatch,
  deleteSessionEntry,
  getSessionEntry,
  getSessionEntryAsync,
  normalizeSessionDeliveryState,
  recordSessionMetaFromInbound,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  apiCalls,
  chat,
  commandMessage,
  createBot,
  deliverTelegramUpdate,
  groupChat,
  groupCommand,
  from,
  harness,
  photo,
  publishTelegramTestConfig,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { resetTelegramTopicNameCacheForTest } from "./runtime.test-support.js";
import {
  getTopicMetadata,
  resolveTelegramAccountTopicCacheScope,
  resolveTelegramTopicNameCacheScope,
  updateTopicMetadata,
} from "./topic-name-cache.js";

let cfg: OpenClawConfig;
let storePath: string;
let updateId = 6000;

beforeEach(() => {
  const storeDir = harness.state.path("telegram-context-session");
  mkdirSync(storeDir);
  storePath = path.join(storeDir, "sessions.json");
  cfg = {
    session: { store: storePath },
    commands: { native: false },
    channels: {
      telegram: {
        dmPolicy: "open",
        allowFrom: ["*"],
        groupPolicy: "open",
        autoTopicLabel: false,
        streaming: { mode: "off" },
        groups: { "*": { requireMention: false } },
      },
    },
  };
  bindingTesting.resetSessionBindingAdaptersForTests();
  resetTelegramTopicNameCacheForTest();
});

afterEach(() => {
  bindingTesting.resetSessionBindingAdaptersForTests();
  resetTelegramTopicNameCacheForTest();
  resetGlobalHookRunner();
});

function bind(
  conversationId: string,
  targetSessionKey: string,
  metadata?: SessionBindingRecord["metadata"],
) {
  const record: SessionBindingRecord = {
    bindingId: "context-binding",
    targetSessionKey,
    targetKind: "session",
    conversation: { channel: "telegram", accountId: "default", conversationId },
    status: "active",
    boundAt: 1,
    metadata,
  };
  registerSessionBindingAdapter({
    channel: "telegram",
    accountId: "default",
    listBySession: () => [record],
    resolveByConversation: (conversation) =>
      conversation.conversationId === conversationId ? record : null,
  });
}

async function receive(bot: Bot, message: NonNullable<Update["message"]>) {
  await deliverTelegramUpdate(bot, {
    update_id: ++updateId,
    message: { ...message, entities: message.text?.startsWith("@") ? message.entities : [] },
  });
}

const entry = (sessionKey: string, agentId?: string) =>
  getSessionEntry({ storePath, sessionKey, agentId });
const deliveryContext = (to: string, threadId?: string) => ({
  channel: "telegram",
  to,
  ...(threadId === undefined ? {} : { threadId }),
});
function expectDelivery(sessionKey: string, context: Record<string, unknown>) {
  expect(entry(sessionKey)?.delivery).toMatchObject({ kind: "external", context });
}
const privateTopicKey = "agent:main:main:thread:42001:77";
function serviceMessage(fields: Partial<NonNullable<Update["message"]>>) {
  return { message_id: ++updateId, date: 1736380700, chat, from, ...fields };
}
function topicReply(name: string, messageId: number, fromBot = false) {
  return {
    message_id: messageId,
    date: 1736380700,
    chat: groupChat,
    ...(fromBot ? { from: telegramBotInfoForTest } : {}),
    forum_topic_created: { name, icon_color: 7322096 },
    reply_to_message: undefined,
  };
}

describe("Telegram recorded session destinations", () => {
  it.each<[string, number | undefined, string]>([
    ["deleted direct session", undefined, "agent:main:telegram:direct:42001"],
    ["bot-private topic", 77, privateTopicKey],
  ])("persists the deliverable destination for %s", async (_name, thread, key) => {
    if (thread === undefined) {
      cfg.session = { ...cfg.session, dmScope: "per-channel-peer" };
    }
    const bot = await createBot(false, true, cfg, thread !== undefined);
    if (thread === undefined) {
      await receive(bot, commandMessage("first turn"));
      await deleteSessionEntry({ storePath, sessionKey: key });
    }
    await receive(bot, {
      ...commandMessage("remember this destination"),
      chat,
      message_thread_id: thread,
    });
    const delivery = entry(key)?.delivery;
    expect(delivery).toMatchObject({
      kind: "external",
      context: deliveryContext("telegram:42001"),
    });
    expect(delivery?.kind === "external" ? delivery.context.threadId : null).toBe(
      thread?.toString(),
    );
    if (thread === undefined) {
      expect(delivery).toMatchObject({ origin: { provider: "telegram", chatType: "direct" } });
    }
  });

  it("keeps the Telegram-selected topic session through real /help initialization", async () => {
    const targetSessionKey = "agent:main:telegram-bound";
    const selectedSessionKey = targetSessionKey;
    const wrongSessionKeys = [
      "agent:main:telegram:direct:42001",
      "agent:main:telegram:direct:42001:thread:42001:42",
      "agent:main:telegram-bound:thread:42001:42",
    ];
    cfg.session = { ...cfg.session, dmScope: "per-channel-peer" };
    cfg.commands = { native: false, text: true };
    cfg.agents = {
      ownership: "explicit",
      entries: { main: { workspace: harness.state.workspaceDir } },
      defaults: {
        workspace: harness.state.workspaceDir,
        skipBootstrap: true,
        model: { primary: "openai/gpt-5.4" },
      },
    };
    cfg.plugins = { enabled: false };
    const previousFastTest = process.env.OPENCLAW_TEST_FAST;
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    try {
      const bot = await createBot(false, true, cfg, true);
      await harness.state.writeConfig(cfg);
      bind(`${chat.id}:topic:42`, targetSessionKey);
      for (const sessionKey of [selectedSessionKey, ...wrongSessionKeys]) {
        expect(entry(sessionKey, "main")).toBeUndefined();
      }
      harness.replySpy.mockImplementation(async (context, options) => {
        expect(context).toMatchObject({ SessionKey: selectedSessionKey, CommandSource: "text" });
        expect(context.CommandTargetSessionKey).toBeUndefined();
        const reply = await getReplyFromConfig(context, options, cfg);
        const replies = Array.isArray(reply) ? reply : [reply];
        expect(replies.map((payload) => payload?.text ?? "").join("\n")).toContain("ℹ️ Help");
        return reply;
      });
      const startedAt = Date.now();
      await receive(bot, {
        ...commandMessage("/help"),
        message_thread_id: 42,
        is_topic_message: true,
      });
      expect(harness.replySpy).toHaveBeenCalledOnce();
      const sends = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
      expect(sends).toEqual([
        [
          "sendMessage",
          expect.objectContaining({
            chat_id: String(chat.id),
            text: expect.stringContaining("Help"),
            message_thread_id: 42,
          }),
        ],
      ]);
      const selected = entry(selectedSessionKey, "main");
      expect(selected?.sessionStartedAt).toBeGreaterThanOrEqual(startedAt);
      expect(selected?.lastInteractionAt).toBeGreaterThanOrEqual(startedAt);
      for (const sessionKey of wrongSessionKeys) {
        expect(entry(sessionKey, "main")).toBeUndefined();
      }
    } finally {
      vi.stubEnv("OPENCLAW_TEST_FAST", previousFastTest);
    }
  });

  it("isolates identity-linked senders and recorded destinations across named accounts", async () => {
    cfg.session = { ...cfg.session, identityLinks: { "alice-shared": ["telegram:814912386"] } };
    cfg.channels!.telegram!.accounts = { default: {}, atlas: {}, skynet: {} };
    const atlas = await createBot(false, true, cfg, false, "atlas");
    const skynet = await createBot(false, true, cfg, false, "skynet");
    for (const bot of [atlas, skynet]) {
      await receive(bot, {
        ...commandMessage("hello from the linked sender"),
        chat: { ...chat, id: 999999999 },
        from: { id: 814912386, is_bot: false, first_name: "Alice" },
      });
    }
    for (const accountId of ["atlas", "skynet"]) {
      expectDelivery(`agent:main:telegram:${accountId}:direct:alice-shared`, {
        accountId,
        to: "telegram:999999999",
      });
    }
  });

  it("admits plugin-bound ambient topics without replacing their channel session", async () => {
    cfg.channels!.telegram!.groups = {
      "*": { requireMention: true, requireMentionInBotThreads: true },
    };
    const pluginId = "openclaw-codex-app-server";
    const registry = getActivePluginRegistry();
    if (!registry) {
      throw new Error("Expected the native Telegram fixture registry");
    }
    registry.plugins.push(
      createPluginRecord({ id: pluginId, source: "/tmp/context-plugin/index.ts" }),
    );
    const claim = vi.fn<
      (
        event: PluginHookInboundClaimEvent,
        context: PluginHookInboundClaimContext,
      ) => PluginHookInboundClaimResult
    >(() => ({ handled: true }));
    addTestHook({ registry, pluginId, hookName: "inbound_claim", handler: claim });
    initializeGlobalHookRunner(registry);
    const bot = await createBot(false, true, cfg);
    bind("-10042001:topic:99", "plugin-binding:openclaw-codex-app-server:abc123", {
      pluginBindingOwner: "plugin",
      pluginId,
      pluginRoot: "/tmp/context-plugin",
    });
    await receive(bot, {
      ...groupCommand("ambient plugin input"),
      reply_to_message: topicReply("Plugin topic", 99, true),
    });
    expect(claim).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: "ambient plugin input" }),
      expect.objectContaining({
        channelId: "telegram",
        pluginBinding: expect.objectContaining({
          bindingId: "context-binding",
          pluginId,
          conversationId: "-10042001:topic:99",
        }),
      }),
    );
    await receive(bot, {
      ...groupCommand(""),
      text: undefined,
      caption: "ambient plugin media",
      photo,
    });
    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: expect.stringContaining("ambient plugin media") }),
      expect.anything(),
    );
    expect(harness.replySpy).not.toHaveBeenCalled();
    expectDelivery(
      "agent:main:telegram:group:-10042001:topic:99",
      deliveryContext("telegram:-10042001:topic:99", "99"),
    );
  });

  it("keeps ordinary bindings mention-gated and preserves their recorded destination", async () => {
    cfg.channels!.telegram!.groups = { "*": { requireMention: true } };
    const bot = await createBot(false, true, cfg);
    bind("-10042001:topic:99", "agent:ops:acp:bound");
    await upsertSessionEntry({
      storePath,
      sessionKey: "agent:ops:acp:bound",
      entry: {
        sessionId: "bound-session",
        updatedAt: 1,
        delivery: normalizeSessionDeliveryState({
          context: deliveryContext("telegram:555", "7"),
        }),
      },
    });
    await receive(bot, groupCommand("unmentioned ordinary binding"));
    expect(harness.replySpy).not.toHaveBeenCalled();
    await receive(bot, {
      ...groupCommand("@openclaw_bot hello"),
      entities: [{ type: "mention", offset: 0, length: 13 }],
    });
    expect(harness.replySpy.mock.calls[0]?.[0].SessionKey).toBe("agent:ops:acp:bound");
    expectDelivery("agent:ops:acp:bound", deliveryContext("telegram:555", "7"));
  });

  async function seedLegacyPrivateTitle(topicName: string | undefined) {
    await upsertSessionEntry({
      storePath,
      sessionKey: privateTopicKey,
      entry: {
        sessionId: "private-topic-session",
        updatedAt: 1,
        displayName: "New Chat",
        topicName,
        delivery: normalizeSessionDeliveryState({
          context: { ...deliveryContext("telegram:42001", "77"), accountId: "default" },
          origin: {
            provider: "telegram",
            from: "telegram:direct:42001",
            to: "telegram:42001",
            accountId: "default",
            threadId: "77",
            label: topicName,
          },
        }),
      },
    });
  }

  it.each([
    { title: "Family", replayed: "Draft title", retry: false },
    { title: "Family", replayed: "Family", retry: false },
    { title: "New Thread", replayed: "New Thread", retry: true },
    { title: "New Thread", replayed: "Draft title", retry: true },
    { title: "New Thread", replayed: "On call", implicit: false, retry: false },
  ])(
    "keeps an upgraded $title separate from a delayed creation called $replayed",
    async ({ title, replayed, retry, implicit = true }) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const generate = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue("Invoice review");
      onTestFinished(() => generate.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      // A public SDK title write now means an explicit name. Seed the
      // unattributed inbound title that an upgraded session actually has.
      const saved = await recordSessionMetaFromInbound({
        storePath,
        sessionKey: privateTopicKey,
        ctx: {
          AccountId: "default",
          Provider: "telegram",
          ChatType: "direct",
          From: "telegram:direct:42001",
          To: "telegram:42001",
          MessageThreadId: 77,
          ThreadLabel: title,
        },
      });
      expect(saved?.topicName).toBe(title);
      expect(saved?.topicNameSource).toBeUndefined();
      const topic = { message_thread_id: 77, is_topic_message: true };
      await receive(
        bot,
        serviceMessage({
          ...topic,
          forum_topic_created: {
            name: replayed,
            ...(implicit ? { is_name_implicit: true as const } : {}),
            icon_color: 7322096,
          },
        }),
      );
      await receive(bot, { ...commandMessage("Continue"), chat, ...topic });
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe(title);
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabelSource).toBeUndefined();
      if (retry) {
        await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe("Invoice review"));
        await receive(bot, { ...commandMessage("One more"), chat, ...topic });
        expect(entry(privateTopicKey)?.topicName).toBe("Invoice review");
      } else {
        await receive(bot, { ...commandMessage("One more"), chat, ...topic });
        expect(entry(privateTopicKey)?.topicName).toBe(title);
      }
      expect(generate).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toHaveLength(
        retry ? 1 : 0,
      );
    },
  );

  it.each([
    ["Review an i...", "automatic", "Invoice review", "Invoice review", "explicit"],
    ["New Thread", "automatic", "New Thread", "New Thread", "explicit"],
    ["New Thread", undefined, "Invoice review", "Invoice review", "explicit"],
    ["New Thread", "explicit", "Invoice review", "New Thread", "explicit"],
    ["My account", undefined, "Invoice review", "My account", undefined],
  ] as const)(
    "recovers a confirmed automatic rename after reopen from %s (%s) with cached %s",
    async (saved, source, confirmed, name, expectedSource) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const generate = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue("Unexpected");
      onTestFinished(() => generate.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      await recordSessionMetaFromInbound({
        storePath,
        sessionKey: privateTopicKey,
        ctx: {
          AccountId: "default",
          Provider: "telegram",
          ChatType: "direct",
          From: "telegram:direct:42001",
          To: "telegram:42001",
          MessageThreadId: 77,
          ThreadLabel: saved,
          ThreadLabelSource: source,
        },
      });
      const scope = resolveTelegramAccountTopicCacheScope(storePath, "default");
      await updateTopicMetadata(chat.id, 77, { name: confirmed }, scope);
      await bot.stop();
      await closeOpenClawStateDatabaseAsync();
      resetPluginStateStoreForTests();
      resetTelegramTopicNameCacheForTest();
      setTelegramPluginStateRuntimeForTests();
      const reopened = await createBot(false, true, cfg, true);
      await receive(reopened, {
        ...commandMessage("Continue"),
        chat,
        message_thread_id: 77,
        is_topic_message: true,
      });
      const ctx = harness.replySpy.mock.calls.at(-1)?.[0];
      expect(ctx?.ThreadLabel).toBe(name);
      expect(ctx?.ThreadLabelSource).toBe(expectedSource);
      expect(entry(privateTopicKey)?.topicName).toBe(name);
      expect(entry(privateTopicKey)?.topicNameSource).toBe(expectedSource);
      expect(generate).not.toHaveBeenCalled();
      expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toHaveLength(0);
    },
  );

  it("restores the Telegram title when a local override is cleared", async () => {
    const bot = await createBot(false, true, cfg, true);
    await seedLegacyPrivateTitle("Old topic name");
    const topic = { message_thread_id: 77, is_topic_message: true };
    const edit = (name: string) =>
      receive(bot, serviceMessage({ ...topic, forum_topic_edited: { name } }));
    const speak = async (name: string) => {
      await receive(bot, { ...commandMessage("Read this topic"), chat, ...topic });
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe(name);
      expect(entry(privateTopicKey)?.topicName).toBe(name);
    };
    await edit("Budget");
    expect(entry(privateTopicKey)?.topicName).toBe("Budget");
    await applySessionEntryPatch({
      sessionKey: privateTopicKey,
      storePath,
      patch: { topicName: "Forecast" },
    });
    await speak("Forecast");
    await applySessionEntryPatch({
      sessionKey: privateTopicKey,
      storePath,
      patch: { topicName: undefined },
    });
    expect(entry(privateTopicKey)?.topicName).toBeUndefined();
    await speak("Budget");
    await edit("Results");
    expect(entry(privateTopicKey)?.topicName).toBe("Results");
    await speak("Results");
    expect(harness.replySpy).toHaveBeenCalledTimes(3);
  });

  it("accepts topics when a standalone bot has only an explicit token", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    cfg.channels!.telegram!.botToken = undefined;
    const bot = await createBot(false, true, cfg, true, "default", "123456:explicit");
    expect(cfg.channels!.telegram!.botToken).toBeUndefined();
    const topic = { message_thread_id: 77, is_topic_message: true };
    await receive(bot, { ...commandMessage("Remember the topic"), ...topic });
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(harness.replySpy.mock.calls[0]?.[0].SessionKey).toBe(privateTopicKey);
    await receive(bot, serviceMessage({ ...topic, forum_topic_edited: { name: "Results" } }));
    expect(entry(privateTopicKey)?.topicName).toBe("Results");
    expect(harness.replySpy).toHaveBeenCalledOnce();
    const scope = resolveTelegramTopicNameCacheScope({
      cfg,
      accountId: "default",
      botUserId: bot.botInfo.id,
    });
    expect(await getTopicMetadata(chat.id, 77, scope)).toMatchObject({
      name: "Results",
      botUserId: bot.botInfo.id,
    });
  });

  it.each(["message", "command"] as const)(
    "checks the receiving bot before looking up a private %s binding",
    async (kind) => {
      const tokenFile = harness.state.path("bot-token");
      const setToken = (token: string) => writeFileSync(tokenFile, token, { mode: 0o600 });
      setToken("123456:first");
      const telegram = cfg.channels!.telegram!;
      telegram.tokenFile = tokenFile;
      telegram.allowFrom = [String(from.id)];
      const native = kind === "command";
      cfg.commands = { native, text: true };
      const bot = await createBot(native, true, cfg, true);
      const inspect = vi.fn(() => null);
      registerSessionBindingAdapter({
        channel: "telegram",
        accountId: "default",
        listBySession: () => [],
        resolveByConversation: inspect,
      });
      const send = vi.spyOn(bot.api, "sendMessage");
      const deliver = () =>
        deliverTelegramUpdate(bot, {
          update_id: ++updateId,
          message: {
            ...commandMessage(native ? "/think" : "Which topic?"),
            ...(!native ? { entities: [] } : {}),
            message_thread_id: 77,
            is_topic_message: true,
          },
        });
      setToken("654321:replacement");
      await deliver();
      expect(inspect).not.toHaveBeenCalled();
      expect(harness.replySpy).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      setToken("123456:renewed");
      const root = telegram.apiRoot;
      expect(root).toBeDefined();
      telegram.apiRoot = `${root}/test`;
      publishTelegramTestConfig(cfg);
      await deliver();
      expect(inspect).not.toHaveBeenCalled();
      expect(harness.replySpy).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();

      telegram.apiRoot = `${root}/`;
      publishTelegramTestConfig(cfg);
      await deliver();
      expect(inspect).toHaveBeenCalled();
      if (native) {
        expect(send).toHaveBeenCalled();
      } else {
        expect(harness.replySpy).toHaveBeenCalledOnce();
      }
    },
  );

  it("keeps the first local title with its bot and endpoint across repeated replacements", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.botToken = "123456:first";
    publishTelegramTestConfig(cfg);
    const root = telegram.apiRoot;
    expect(root).toBeDefined();
    const speak = async (token: string, moved = false) => {
      telegram.botToken = token;
      telegram.apiRoot = moved ? `${root}/test` : root;
      const bot = await createBot(false, true, cfg, true);
      try {
        await receive(bot, {
          ...commandMessage("Review"),
          chat,
          message_thread_id: 77,
          is_topic_message: true,
        });
        return harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel;
      } finally {
        await bot.stop();
      }
    };
    const edit = (topicName: string) =>
      applySessionEntryPatch({ storePath, sessionKey: privateTopicKey, patch: { topicName } });
    await speak("123456:first");
    expect(entry(privateTopicKey)?.topicName).toBeUndefined();
    await edit("Budget");
    expect(await speak("123456:renewed")).toBe("Budget");
    for (const token of ["654321:other", "654321:again"]) {
      expect(await speak(token)).not.toBe("Budget");
      expect(entry(privateTopicKey)?.topicName).toBeUndefined();
    }
    await edit("Travel");
    expect(await speak("123456:renewed", true)).not.toBe("Budget");
    expect(entry(privateTopicKey)?.topicName).toBeUndefined();
    await edit("Books");
    expect(await speak("123456:restored")).toBe("Budget");
    expect(await speak("654321:restored")).toBe("Travel");
    expect(await speak("123456:renewed", true)).toBe("Books");
  });

  it.each(["bot", "endpoint"])(
    "keeps the private title with the confirmed %s across replacement",
    async (change) => {
      const telegram = cfg.channels!.telegram!;
      telegram.botToken = "123456:first";
      publishTelegramTestConfig(cfg);
      const root = telegram.apiRoot;
      const speak = async (token: string, moved = false) => {
        telegram.botToken = token;
        telegram.apiRoot = moved ? "http://127.0.0.1:8081/test" : root;
        const bot = await createBot(false, true, cfg, true);
        await receive(bot, {
          ...commandMessage("Review"),
          chat,
          message_thread_id: 77,
          is_topic_message: true,
        });
        return bot;
      };
      const original = await speak("123456:first");
      await receive(
        original,
        serviceMessage({ message_thread_id: 77, forum_topic_edited: { name: "Budget" } }),
      );
      expect(entry(privateTopicKey)?.topicName).toBe("Budget");
      await original.stop();
      const renewed = await speak("123456:renewed");
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe("Budget");
      await renewed.stop();
      const replacement = await speak(
        change === "bot" ? "654321:other" : "123456:renewed",
        change === "endpoint",
      );
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).not.toBe("Budget");
      expect(entry(privateTopicKey)?.topicName).not.toBe("Budget");
      await receive(
        replacement,
        serviceMessage({ message_thread_id: 77, forum_topic_edited: { name: "Travel" } }),
      );
      expect(entry(privateTopicKey)?.topicName).toBe("Travel");
      await replacement.stop();
      await speak("123456:restored");
      expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe("Budget");
      expect(entry(privateTopicKey)?.topicName).toBe("Budget");
    },
  );

  it("ignores private title updates from a previous bot after account replacement", async () => {
    const telegram = cfg.channels!.telegram!;
    telegram.botToken = "123456:original";
    const bot = await createBot(false, true, cfg, true);
    await seedLegacyPrivateTitle("Current");
    const edit = (name: string) =>
      receive(bot, serviceMessage({ message_thread_id: 77, forum_topic_edited: { name } }));
    const change = (token: string) => {
      telegram.botToken = token;
      publishTelegramTestConfig(cfg);
      return resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" });
    };
    const replacement = change("654321:replacement");
    await updateTopicMetadata(chat.id, 77, { name: "Current" }, replacement, "edit", "observe");
    await edit("Stale");
    expect((await getTopicMetadata(chat.id, 77, replacement))?.name).toBe("Current");
    expect(entry(privateTopicKey)?.topicName).toBe("Current");

    const renewed = change("123456:renewed");
    await edit("Welcome back");
    expect(await getTopicMetadata(chat.id, 77, renewed)).toMatchObject({
      name: "Welcome back",
      botUserId: 123456,
    });
    expect(entry(privateTopicKey)?.topicName).toBe("Welcome back");
    expect(harness.replySpy).not.toHaveBeenCalled();
  });

  it("renames an existing private bot topic session from a title service update without a turn", async () => {
    const sessionKey = privateTopicKey;
    const bot = await createBot(false, true, cfg, true);
    await seedLegacyPrivateTitle("Old topic name");
    const callsBefore = apiCalls.mock.calls.length;
    await receive(
      bot,
      serviceMessage({
        message_thread_id: 77,
        forum_topic_edited: { name: "Renamed personal topic" },
      }),
    );

    const updated = entry(sessionKey);
    expect(updated?.label).toBeUndefined();
    expect(updated).toMatchObject({
      displayName: "New Chat",
      topicName: "Renamed personal topic",
      updatedAt: 1,
      delivery: {
        context: { ...deliveryContext("telegram:42001", "77"), accountId: "default" },
        origin: { label: "Alice id:42001", threadId: 77 },
      },
    });
    expect(harness.replySpy).not.toHaveBeenCalled();
    const serviceCalls = apiCalls.mock.calls.slice(callsBefore).map(([method]) => method);
    expect(serviceCalls).not.toContain("sendMessage");
    expect(serviceCalls).not.toContain("sendChatAction");
  });

  it.each(["Original", undefined])(
    "keeps delivery on the active account when a previous account renames its private topic (%s)",
    async (previous) => {
      const bot = await createBot(false, true, cfg, true);
      await seedLegacyPrivateTitle(previous);
      await recordSessionMetaFromInbound({
        storePath,
        sessionKey: privateTopicKey,
        ctx: {
          AccountId: "work",
          Provider: "telegram",
          From: "telegram:direct:42001",
          To: "telegram:42001",
          MessageThreadId: 77,
        },
      });
      const read = (accountId: string) =>
        getSessionEntryAsync({
          storePath,
          sessionKey: privateTopicKey,
          readConsistency: "latest",
          threadTitleFor: { channel: "telegram", accountId, peerId: "42001", threadId: 77 },
        });
      const moved = entry(privateTopicKey);
      expect(moved?.topicName).toBeUndefined();
      expect((await read("default"))?.topicName).toBe(previous);
      expect(moved?.delivery).toMatchObject({
        context: { accountId: "work" },
        origin: { accountId: "work" },
      });
      await receive(
        bot,
        serviceMessage({
          message_thread_id: 77,
          forum_topic_edited: { name: "Personal" },
        }),
      );
      await evictPrivateTopic("default", bot.botInfo.id);
      const updated = entry(privateTopicKey);
      expect(updated?.topicName).toBeUndefined();
      expect(updated?.displayName).toBe("New Chat");
      expect((await read("work"))?.topicName).toBeUndefined();
      expect(await read("default")).toMatchObject({
        topicName: "Personal",
        topicNameSource: "explicit",
      });
      expect(updated?.delivery).toEqual(moved?.delivery);
      expect(updated?.updatedAt).toBe(moved?.updatedAt);
      expect(harness.replySpy).not.toHaveBeenCalled();
    },
  );

  it("does not create a private topic session from a title-only service update", async () => {
    const sessionKey = privateTopicKey;
    const bot = await createBot(false, true, cfg, true);
    await receive(
      bot,
      serviceMessage({
        forum_topic_edited: { name: "Topic without a thread identity" },
      }),
    );
    expect(entry(sessionKey)).toBeUndefined();
    expect(harness.replySpy).not.toHaveBeenCalled();
    await receive(
      bot,
      serviceMessage({
        message_thread_id: 77,
        is_topic_message: true,
        forum_topic_created: { name: "New personal topic", icon_color: 7322096 },
      }),
    );
    expect(entry(sessionKey)).toBeUndefined();
    expect(harness.replySpy).not.toHaveBeenCalled();
  });

  async function evictPrivateTopic(accountId: string, botUserId: number) {
    const scope = resolveTelegramTopicNameCacheScope({ cfg, accountId, botUserId });
    const cache = createPluginStateKeyedStoreForTests("telegram", {
      namespace: `telegram.topic-name-cache.${scope.cacheId}`,
      maxEntries: 2048,
    });
    const key = `${scope.topicEndpoint}.${botUserId}/${chat.id}:77`;
    expect(await cache.delete(key)).toBe(true);
    resetTelegramTopicNameCacheForTest();
  }

  it("matches private topic titles across two explicitly bound accounts sharing a session", async () => {
    cfg.session = { ...cfg.session, dmScope: "main" };
    cfg.channels!.telegram!.accounts = { atlas: {}, skynet: {} };
    cfg.bindings = ["atlas", "skynet"].map((accountId) => ({
      agentId: "main",
      match: { channel: "telegram", accountId },
    }));
    cfg.channels!.telegram!.autoTopicLabel = true;
    const label = vi
      .spyOn(replyRuntime, "generateConversationLabel")
      .mockResolvedValue("Discarded");
    onTestFinished(() => label.mockRestore());
    const atlas = await createBot(false, true, cfg, true, "atlas");
    const skynet = await createBot(false, true, cfg, true, "skynet");
    const topic = { message_thread_id: 77, is_topic_message: true };
    const speak = async (bot: Bot, name: string) => {
      await receive(bot, { ...commandMessage("Read this topic"), chat, ...topic });
      expect(harness.replySpy.mock.calls.at(-1)?.[0]).toMatchObject({
        SessionKey: privateTopicKey,
        ThreadLabel: name,
      });
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe(name));
    };
    await receive(
      atlas,
      serviceMessage({
        ...topic,
        forum_topic_created: { name: "New Thread", icon_color: 7322096 },
      }),
    );
    await speak(atlas, "New Thread");
    const prior = entry(privateTopicKey);
    await receive(
      skynet,
      serviceMessage({
        ...topic,
        forum_topic_created: { name: "Skynet books", icon_color: 7322096 },
      }),
    );
    expect(entry(privateTopicKey)?.delivery).toEqual(prior?.delivery);
    expect(entry(privateTopicKey)?.topicName).toBe("New Thread");
    await speak(skynet, "Skynet books");
    await atlas.stop();
    await evictPrivateTopic("atlas", atlas.botInfo.id);
    const reopened = await createBot(false, true, cfg, true, "atlas");
    await speak(reopened, "New Thread");
    expect(entry(privateTopicKey)?.topicNameSource).toBe("explicit");
    await speak(skynet, "Skynet books");
    expect(label).not.toHaveBeenCalled();
    expect(apiCalls.mock.calls.some(([method]) => method === "editForumTopic")).toBe(false);
  });

  it.each([
    { serviceId: 77, topic: {} },
    { serviceId: 154, topic: { message_thread_id: 77, is_topic_message: true as const } },
  ])(
    "keeps a quoted explicit placeholder on first contact with service message $serviceId",
    async ({ serviceId, topic }) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue("Invoice review");
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      expect(entry(privateTopicKey)).toBeUndefined();
      for (const text of ["Review an invoice", "Read the total"]) {
        await receive(bot, {
          ...commandMessage(text),
          chat,
          message_thread_id: 77,
          is_topic_message: true,
          reply_to_message: { ...topicReply("New Thread", serviceId), chat, ...topic },
        });
        expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe("New Thread");
        expect(entry(privateTopicKey)).toMatchObject({
          topicName: "New Thread",
          topicNameSource: "quoted",
        });
      }
      expect(label).not.toHaveBeenCalled();
      expect(apiCalls.mock.calls.some(([method]) => method === "editForumTopic")).toBe(false);
    },
  );

  it.each([
    { implicit: true, initialName: "Review an i...", expected: "Invoice review" },
    { implicit: false, initialName: "My accounts", expected: "My accounts" },
    { implicit: false, initialName: "New Thread", expected: "New Thread" },
  ])(
    "uses Telegram's naming intent for $initialName",
    async ({ implicit, initialName, expected }) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue("Invoice review");
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      await receive(
        bot,
        serviceMessage({
          ...topic,
          forum_topic_created: {
            name: initialName,
            icon_color: 7322096,
            ...(implicit ? { is_name_implicit: true as const } : {}),
          },
        }),
      );
      await receive(bot, { ...commandMessage("Review an invoice"), chat, ...topic });
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe(expected));
      expect(entry(privateTopicKey)?.topicNameSource).toBe("explicit");
      expect(label).toHaveBeenCalledTimes(implicit ? 1 : 0);
      expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toHaveLength(
        implicit ? 1 : 0,
      );
    },
  );

  it.each([
    { implicit: true, title: "Review an i..." },
    { implicit: false, title: "New Thread" },
    { implicit: false, title: "Releases", quoted: "Builds" },
    { implicit: false, title: "Replayed explicit", replayImplicit: false },
    { implicit: false, title: "Replayed implicit", replayImplicit: true },
  ])(
    "keeps the naming decision for $title across cache eviction and restart",
    async ({ implicit, title, quoted, replayImplicit }) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue("Invoice review");
      if (implicit) {
        label.mockRejectedValueOnce(new Error("generation interrupted"));
      }
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      await receive(
        bot,
        serviceMessage({
          ...topic,
          forum_topic_created: {
            name: title,
            icon_color: 7322096,
            ...(implicit ? { is_name_implicit: true as const } : {}),
          },
        }),
      );
      await receive(bot, { ...commandMessage("Review an invoice"), chat, ...topic });
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe(title));
      expect(label).toHaveBeenCalledTimes(implicit ? 1 : 0);
      await bot.stop();
      await evictPrivateTopic("default", bot.botInfo.id);
      await closeOpenClawStateDatabaseAsync();
      resetPluginStateStoreForTests();
      setTelegramPluginStateRuntimeForTests();
      const reopened = await createBot(false, true, cfg, true);
      if (replayImplicit !== undefined) {
        await receive(
          reopened,
          serviceMessage({
            ...topic,
            forum_topic_created: {
              name: "Builds",
              icon_color: 7322096,
              ...(replayImplicit ? { is_name_implicit: true as const } : {}),
            },
          }),
        );
        expect(entry(privateTopicKey)?.topicName).toBe(title);
      }
      await receive(reopened, {
        ...commandMessage("Finish review"),
        chat,
        ...topic,
        ...(quoted ? { reply_to_message: { ...topicReply(quoted, 77), chat } } : {}),
      });
      if (quoted || replayImplicit !== undefined) {
        expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe(title);
        await receive(reopened, { ...commandMessage("One more"), chat, ...topic });
        expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe(title);
      }
      await vi.waitFor(() =>
        expect(entry(privateTopicKey)?.topicName).toBe(implicit ? "Invoice review" : title),
      );
      expect(label).toHaveBeenCalledTimes(implicit ? 2 : 0);
      expect(entry(privateTopicKey)?.topicNameSource).toBe("explicit");
      if (replayImplicit !== undefined) {
        await receive(
          reopened,
          serviceMessage({ ...topic, forum_topic_edited: { name: "Newer edit" } }),
        );
        await receive(reopened, { ...commandMessage("Read current name"), chat, ...topic });
        expect(harness.replySpy.mock.calls.at(-1)?.[0].ThreadLabel).toBe("Newer edit");
        expect(entry(privateTopicKey)?.topicName).toBe("Newer edit");
      }
    },
  );

  it("learns reply topic names and restores them after plugin-state reopen", async () => {
    const bot = await createBot(false, true, cfg);
    await receive(bot, {
      ...groupCommand("first topic message"),
      reply_to_message: topicReply("Deployments", 99),
    });
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      RawBody: "first topic message",
      TopicName: "Deployments",
    });
    await bot.stop();
    resetTelegramTopicNameCacheForTest();
    await closeOpenClawStateDatabaseAsync();
    resetPluginStateStoreForTests();
    setTelegramPluginStateRuntimeForTests();
    const reopened = await createBot(false, true, cfg);
    await receive(reopened, groupCommand("next message without service metadata"));
    expect(harness.replySpy).toHaveBeenCalledTimes(2);
    expect(harness.replySpy.mock.calls[1]?.[0]).toMatchObject({
      RawBody: "next message without service metadata",
      TopicName: "Deployments",
      SessionKey: "agent:main:telegram:group:-10042001:topic:99",
    });
  });
});
