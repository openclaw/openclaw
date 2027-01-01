import { mkdirSync } from "node:fs";
import path from "node:path";
import type { Bot } from "grammy";
import type { Update } from "grammy/types";
import type { ChannelInboundTurnPlan } from "openclaw/plugin-sdk/channel-inbound";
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
import { resetPluginStateStoreForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  addTestHook,
  createPluginRecord,
  getActivePluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import * as replyRuntime from "openclaw/plugin-sdk/reply-dispatch-runtime";
import { getReplyFromConfig } from "openclaw/plugin-sdk/reply-runtime";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import {
  deleteSessionEntry,
  getSessionEntry,
  normalizeSessionDeliveryState,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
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
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { setTelegramPluginStateRuntimeForTests } from "./runtime-state.test-support.js";
import { resetTelegramTopicNameCacheForTest } from "./runtime.test-support.js";
import { peekTopicName, resolveTelegramTopicNameCacheScope } from "./topic-name-cache.js";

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
const topicScope = () =>
  resolveTelegramTopicNameCacheScope({ cfg, accountId: "default", direct: true });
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

  it("renames an existing private bot topic session from a title service update without a turn", async () => {
    const sessionKey = privateTopicKey;
    const bot = await createBot(false, true, cfg, true);
    await upsertSessionEntry({
      storePath,
      sessionKey,
      entry: {
        sessionId: "private-topic-session",
        updatedAt: 1,
        displayName: "New Chat",
        topicName: "Old topic name",
        delivery: normalizeSessionDeliveryState({
          context: { ...deliveryContext("telegram:42001", "77"), accountId: "default" },
          origin: {
            provider: "telegram",
            from: "telegram:direct:42001",
            to: "telegram:42001",
            accountId: "default",
            threadId: "77",
            label: "Old topic name",
          },
        }),
      },
    });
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

  it.each(["implicit", "missing", "renamed", "explicit", "media", "marker", "first task"] as const)(
    "respects Telegram DM topic naming through native ingress: %s",
    async (scenario) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const media = scenario === "media" || scenario === "marker";
      const expectedTitle = scenario === "marker" ? "NO_TOPIC" : "Invoice review";
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValue(expectedTitle);
      if (scenario === "implicit" || scenario === "missing" || scenario === "renamed") {
        label.mockResolvedValueOnce("NO_TOPIC");
      }
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      const text = (body: string) => receive(bot, { ...commandMessage(body), ...topic });
      if (scenario !== "missing") {
        await receive(
          bot,
          serviceMessage({
            ...topic,
            forum_topic_created: {
              name: scenario === "first task" ? "Review an i..." : "hey",
              icon_color: 7322096,
              is_name_implicit: scenario === "explicit" ? undefined : true,
            },
          }),
        );
      }
      if (scenario === "implicit" || scenario === "missing" || scenario === "renamed") {
        await text("hey");
        expect(label).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            userMessage: "hey",
            prompt: expect.stringContaining("NO_TOPIC"),
          }),
        );
        expect(apiCalls.mock.calls.some(([method]) => method === "editForumTopic")).toBe(false);
        label.mockClear();
        const session = entry(privateTopicKey);
        if (!session) {
          throw new Error("Missing greeting session");
        }
        await upsertSessionEntry({
          storePath,
          sessionKey: privateTopicKey,
          entry: { ...session, systemSent: true },
        });
        await text("/model acp-antigravity/test-model");
        expect(label).not.toHaveBeenCalled();
        if (scenario === "renamed") {
          await receive(bot, serviceMessage({ ...topic, forum_topic_edited: { name: "Manual" } }));
        }
      }
      if (media) {
        await receive(bot, serviceMessage({ ...topic, photo, caption: "hey" }));
      } else {
        await text("Review an invoice");
      }
      const edits = () => apiCalls.mock.calls.filter(([method]) => method === "editForumTopic");
      if (scenario === "renamed" || scenario === "explicit") {
        expect(label).not.toHaveBeenCalled();
        expect(edits()).toHaveLength(0);
        expect(entry(privateTopicKey)?.topicName).toBe(scenario === "renamed" ? "Manual" : "hey");
        return;
      }
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe(expectedTitle));
      expect(label).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          userMessage: media ? "hey" : "Review an invoice",
        }),
      );
      expect(edits()).toEqual([
        ["editForumTopic", expect.objectContaining({ message_thread_id: 77, name: expectedTitle })],
      ]);
    },
  );

  async function simulateResetKeepingSessionId() {
    const session = entry(privateTopicKey);
    if (!session) {
      throw new Error("Missing topic session");
    }
    await upsertSessionEntry({
      storePath,
      sessionKey: privateTopicKey,
      entry: { ...session, lifecycleRevision: "after-reset", systemSent: false },
    });
  }

  it.each([
    ["the subject changed", "Team offsite", ["Invoice review", "Team offsite"], 2],
    ["the name still fits", "Invoice review", ["Invoice review"], 2],
    ["the user typed the name again", "Team offsite", ["Invoice review"], 1],
    ["the setting is off", "Team offsite", ["Invoice review"], 1],
  ] as const)(
    "reviews an automatic topic name once after six follow-ups: %s",
    async (scenario, secondName, names, labelCalls) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      if (scenario !== "the setting is off") {
        cfg.session = { ...cfg.session, refineTitles: true };
      }
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValueOnce("Invoice review")
        .mockResolvedValue(secondName);
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      const send = async (text: string) => {
        await receive(bot, { ...commandMessage(text), ...topic });
        await harness.settleUpdates();
      };
      const seed = async (...texts: string[]) => {
        for (const text of texts) {
          await appendSessionTranscriptMessageByIdentity({
            storePath,
            sessionKey: privateTopicKey,
            sessionId: entry(privateTopicKey)!.sessionId,
            message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
          });
        }
      };
      const edits = () =>
        apiCalls.mock.calls.flatMap(([method, payload]) =>
          method === "editForumTopic" ? [(payload as { name: string }).name] : [],
        );
      await send("Review an invoice");
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe("Invoice review"));
      if (scenario === "the user typed the name again") {
        for (const name of ["My name", "Invoice review"]) {
          await receive(bot, serviceMessage({ ...topic, forum_topic_edited: { name } }));
        }
      }
      await seed("Review an invoice", ...Array.from({ length: 5 }, (_, i) => `Offsite ${i + 1}`));
      await send("Offsite 5");
      expect(label).toHaveBeenCalledOnce();

      await seed("Offsite 6");
      await send("Offsite 6");
      await vi.waitFor(() => expect(label).toHaveBeenCalledTimes(labelCalls));
      const finalName = names.at(-1);
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe(finalName));
      await vi.waitFor(async () =>
        expect((await peekTopicName(chat.id, 77, topicScope()))?.autoNamed ?? false).toBe(false),
      );
      if (labelCalls === 2) {
        expect(label.mock.lastCall?.[0].userMessage).toBe(
          [
            "Current topic name: Invoice review",
            "User: Review an invoice",
            ...Array.from({ length: 6 }, (_, i) => `User: Offsite ${i + 1}`),
          ].join("\n"),
        );
      }
      await send("Offsite 7");
      expect(label).toHaveBeenCalledTimes(labelCalls);
      expect(edits()).toEqual(names);
    },
  );

  it("names the first task when reply preparation rolls an idle topic session", async () => {
    cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
    const label = vi
      .spyOn(replyRuntime, "generateConversationLabel")
      .mockResolvedValue("Invoice review");
    onTestFinished(() => label.mockRestore());
    const bot = await createBot(false, true, cfg, true);
    await upsertSessionEntry({
      storePath,
      sessionKey: privateTopicKey,
      entry: { sessionId: "same", updatedAt: 1 },
    });
    harness.replySpy.mockImplementationOnce(async (ctx, options) => {
      await simulateResetKeepingSessionId();
      const session = entry(privateTopicKey);
      if (!session) {
        throw new Error("Missing prepared session");
      }
      const replyOptions: NonNullable<
        ChannelInboundTurnPlan<"provider_message_sending">["replyOptions"]
      > = options ?? {};
      replyOptions.onSessionPrepared?.({
        sessionKey: ctx.SessionKey,
        sessionId: session.sessionId,
        lifecycleRevision: session.lifecycleRevision,
        storePath,
      });
      return { text: "Done" };
    });
    await receive(bot, {
      ...commandMessage("Review an invoice"),
      message_thread_id: 77,
      is_topic_message: true,
    });
    await vi.waitFor(() =>
      expect(entry(privateTopicKey)).toMatchObject({
        sessionId: "same",
        lifecycleRevision: "after-reset",
        topicName: "Invoice review",
      }),
    );
    expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toEqual([
      [
        "editForumTopic",
        expect.objectContaining({ message_thread_id: 77, name: "Invoice review" }),
      ],
    ]);
  });

  it("discards a delayed topic label after reset before naming the new task", async () => {
    cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
    const invoice = Promise.withResolvers<string>();
    const hiking = Promise.withResolvers<string>();
    const label = vi
      .spyOn(replyRuntime, "generateConversationLabel")
      .mockReturnValueOnce(invoice.promise)
      .mockReturnValueOnce(hiking.promise);
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    onTestFinished(() => {
      label.mockRestore();
      log.mockRestore();
    });
    const bot = await createBot(false, true, cfg, true);
    const text = (body: string) =>
      receive(bot, { ...commandMessage(body), message_thread_id: 77, is_topic_message: true });
    const edits = () => apiCalls.mock.calls.filter(([method]) => method === "editForumTopic");
    await text("Review an invoice");
    expect(label).toHaveBeenCalledTimes(1);
    await text("/reset");
    await simulateResetKeepingSessionId();
    await text("Plan the hiking trip");
    expect(label).toHaveBeenCalledTimes(2);
    invoice.resolve("Invoice review");
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith("auto-topic-label: session changed, skipping rename"),
    );
    expect(edits()).toHaveLength(0);
    expect(entry(privateTopicKey)?.topicName).not.toBe("Invoice review");
    hiking.resolve("Hiking trip");
    await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe("Hiking trip"));
    expect(edits()).toEqual([
      ["editForumTopic", expect.objectContaining({ message_thread_id: 77, name: "Hiking trip" })],
    ]);
  });

  it.each(["generated", "manual", "unreported manual"])(
    "preserves an established %s title across reset and model selection",
    async (kind) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValueOnce("Invoice review")
        .mockResolvedValue("Hiking trip");
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      const text = (body: string) => receive(bot, { ...commandMessage(body), ...topic });
      let nativeTitle: unknown;
      apiCalls.mockImplementation((method, fields) => {
        if (
          method === "editForumTopic" &&
          fields &&
          typeof fields === "object" &&
          "name" in fields
        ) {
          nativeTitle = fields.name;
        }
      });
      await text("Review an invoice");
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe("Invoice review"));
      expect(nativeTitle).toBe("Invoice review");
      await text("Check the total");
      expect(label).toHaveBeenCalledTimes(1);
      await text("/reset");
      await simulateResetKeepingSessionId();
      if (kind !== "generated") {
        nativeTitle = "Personal";
      }
      if (kind === "manual") {
        await receive(bot, serviceMessage({ ...topic, forum_topic_edited: { name: "Personal" } }));
      }
      resetTelegramTopicNameCacheForTest();
      await text("/model acp-antigravity/test-model");
      await text("hello there!");
      await text("Plan the hiking trip");
      expect(label).toHaveBeenCalledTimes(1);
      expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toHaveLength(1);
      expect(nativeTitle).toBe(kind === "generated" ? "Invoice review" : "Personal");
      expect(entry(privateTopicKey)?.topicName).toBe(
        kind === "manual" ? "Personal" : "Invoice review",
      );
    },
  );

  it.each(["unnamed", "implicit"])(
    "names the first task after reset in an %s topic",
    async (kind) => {
      cfg.channels = { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } };
      const label = vi
        .spyOn(replyRuntime, "generateConversationLabel")
        .mockResolvedValueOnce("NO_TOPIC")
        .mockResolvedValueOnce("NO_TOPIC")
        .mockResolvedValue("Hiking trip");
      onTestFinished(() => label.mockRestore());
      const bot = await createBot(false, true, cfg, true);
      const topic = { message_thread_id: 77, is_topic_message: true };
      const text = (body: string) => receive(bot, { ...commandMessage(body), ...topic });
      if (kind === "implicit") {
        await receive(
          bot,
          serviceMessage({
            ...topic,
            forum_topic_created: { name: "hey", icon_color: 7322096, is_name_implicit: true },
          }),
        );
      }
      await text("hey");
      await text("/reset");
      await simulateResetKeepingSessionId();
      resetTelegramTopicNameCacheForTest();
      await text("/model acp-antigravity/test-model");
      await text("hello there!");
      await text("Plan the hiking trip");
      await vi.waitFor(() => expect(entry(privateTopicKey)?.topicName).toBe("Hiking trip"));
      expect(apiCalls.mock.calls.filter(([method]) => method === "editForumTopic")).toEqual([
        ["editForumTopic", expect.objectContaining({ message_thread_id: 77, name: "Hiking trip" })],
      ]);
      expect(label.mock.calls.map(([input]) => input.userMessage)).toEqual([
        "hey",
        "hello there!",
        "Plan the hiking trip",
      ]);
    },
  );

  it("learns reply topic names and restores them after plugin-state reopen", async () => {
    const bot = await createBot(false, true, cfg);
    await receive(bot, {
      ...groupCommand("first topic message"),
      reply_to_message: topicReply("Deployments", 3),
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
