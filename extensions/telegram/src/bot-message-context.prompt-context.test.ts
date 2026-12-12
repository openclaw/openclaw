import { mkdirSync } from "node:fs";
import path from "node:path";
import { GrammyError } from "grammy";
import type { Message, Update } from "grammy/types";
import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type SessionBindingAdapter,
  type SessionBindingRecord,
} from "openclaw/plugin-sdk/conversation-runtime";
import { MediaFetchError } from "openclaw/plugin-sdk/media-runtime";
import {
  getSessionEntry,
  resolveAmbientTranscriptWatermarkKey,
  updateAmbientTranscriptWatermark,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { describe, expect, it, vi } from "vitest";
import { createTelegramMessageContextRuntime } from "./bot-handlers.message-context.js";
import { buildTelegramMessageContextForTest } from "./bot-message-context.test-harness.js";
import type { TelegramPromptContextEntry } from "./bot-message-context.types.js";
import {
  apiCalls,
  commandMessage,
  createBot,
  deliverTelegramUpdate,
  from,
  groupChat as forumChat,
  harness,
  photo,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import {
  isTelegramMessageCacheSourceMessage,
  resolveTelegramMessageCacheScope,
} from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";

let storeId = 0;
function createStorePath(): string {
  const storeDir = harness.state.path(`telegram-watermark-${storeId++}`);
  mkdirSync(storeDir);
  return path.join(storeDir, "sessions.json");
}
const sender = { id: 1234, is_bot: false, first_name: "Pat" };
const groupChat = { id: -1001234567890, type: "supergroup", title: "Room" } as const;
const groupSession = "agent:main:telegram:group:-1001234567890";

function message(messageId: number, text: string, extra: Partial<Message.TextMessage> = {}) {
  return {
    chat: { id: 1234, type: "private", first_name: "Pat" },
    from: sender,
    message_id: messageId,
    date: 1_700_000_000 + messageId,
    text,
    ...extra,
  } satisfies Message.TextMessage;
}

function chatWindow(
  messages: ReadonlyArray<{
    message_id: string;
    body: string;
    sender?: string;
    timestamp_ms?: number;
    is_reply_target?: boolean;
  }>,
): TelegramPromptContextEntry[] {
  return [
    {
      label: "Conversation context",
      source: "telegram",
      type: "chat_window",
      payload: { messages: messages.map((entry) => ({ sender: "Pat", ...entry })) },
    },
  ];
}

function config(storePath = createStorePath()): OpenClawConfig {
  return {
    session: { store: storePath },
    channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
    messages: { groupChat: { mentionPatterns: [], unmentionedInbound: "room_event" } },
  };
}

function createRuntime(telegramCfg: TelegramAccountConfig) {
  const cfg = config();
  cfg.channels = { telegram: telegramCfg };
  return {
    cfg,
    runtime: createTelegramMessageContextRuntime({
      cfg,
      accountId: "default",
      ownerAgentId: "main",
      opts: { botInfo: telegramBotInfoForTest },
      telegramCfg,
    }),
  };
}

async function seedWatermark(storePath: string) {
  await upsertSessionEntry({
    storePath,
    sessionKey: groupSession,
    entry: {
      sessionId: "before-reset",
      updatedAt: 1_700_000_000_000,
    },
  });
  await updateAmbientTranscriptWatermark({
    storePath,
    sessionKey: groupSession,
    key: resolveAmbientTranscriptWatermarkKey({
      channel: "telegram",
      accountId: "default",
      conversationId: "-1001234567890",
    }),
    messageId: "11",
    timestampMs: 1_700_000_001_000,
  });
}

const ambientRows = [
  { message_id: "10", body: "persisted ambient one", timestamp_ms: 1_700_000_000_000 },
  { message_id: "11", body: "persisted ambient two", timestamp_ms: 1_700_000_001_000 },
] as const;

describe("Telegram prompt composition", () => {
  const topicThread = { message_thread_id: 77, is_topic_message: true };
  it.each([
    { name: "fresh plain DM", existing: false, reply: false, window: true, deliveryOnly: false },
    { name: "existing plain DM", existing: true, reply: false, window: false, deliveryOnly: true },
    { name: "existing DM reply", existing: true, reply: true, window: true, deliveryOnly: false },
    {
      name: "existing DM topic with its own session",
      existing: true,
      reply: false,
      thread: topicThread,
      sessionKey: "agent:main:main:thread:1234:77",
      window: false,
      deliveryOnly: true,
    },
    {
      name: "fresh DM topic",
      existing: false,
      reply: false,
      thread: topicThread,
      sessionKey: "agent:main:main:thread:1234:77",
      window: true,
      deliveryOnly: false,
    },
    {
      // Without topics the thread shares the DM session, so its native window stays.
      name: "existing DM reply thread sharing the DM session",
      existing: true,
      reply: false,
      thread: { message_thread_id: 77 },
      window: true,
      deliveryOnly: false,
    },
  ])(
    "selects cached context for $name from recorded session state",
    async ({ existing, reply, thread, sessionKey = "agent:main:main", window, deliveryOnly }) => {
      const cfg = config();
      if (existing) {
        await upsertSessionEntry({
          storePath: cfg.session!.store!,
          sessionKey,
          entry: {
            sessionId: "existing-dm",
            updatedAt: 1_700_000_000_000,
          },
        });
      }
      const ctx = await buildTelegramMessageContextForTest({
        cfg,
        sessionRuntime: null,
        message: {
          ...message(12, "continue", thread),
          ...(reply
            ? { reply_to_message: { ...message(10, "older target"), reply_to_message: undefined } }
            : {}),
        },
        promptContext: chatWindow([{ message_id: "10", body: "Earlier DM turn" }]),
      });
      expect(ctx?.ctxPayload.SessionKey).toBe(sessionKey);
      if (window) {
        expect(ctx?.ctxPayload.ChannelStructuredContext).toMatchObject([
          { payload: { messages: [{ message_id: "10", body: "Earlier DM turn" }] } },
        ]);
      } else {
        expect(ctx?.ctxPayload.ChannelStructuredContext).toBeUndefined();
      }
      expect(ctx?.ctxPayload.SessionTranscriptContext).toMatchObject({
        chatWindow: true,
        historyLimit: 10,
      });
      if (deliveryOnly) {
        expect(ctx?.ctxPayload.SessionTranscriptContext).toHaveProperty("deliveryOnly", true);
      } else {
        expect(ctx?.ctxPayload.SessionTranscriptContext).not.toHaveProperty("deliveryOnly");
      }
    },
  );

  it("suppresses ordinary DM history while preserving delivery-only context through the prepared turn", async () => {
    const cfg = config();
    const storePath = cfg.session!.store!;
    const scope = {
      agentId: "main",
      sessionId: "existing-dm-prepared",
      sessionKey: "agent:main:main",
      storePath,
    };
    await upsertSessionEntry({
      storePath,
      sessionKey: scope.sessionKey,
      entry: {
        sessionId: scope.sessionId,
        updatedAt: 1_700_000_000_000,
      },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: {
        role: "user",
        content: [{ type: "text", text: "ordinary user turn" }],
        timestamp: 1_700_000_001_000,
      },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "ordinary assistant reply" }],
        api: "openai-responses",
        provider: "openai",
        model: "gpt-5",
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1_700_000_002_000,
      },
    });
    await appendSessionTranscriptMessageByIdentity({
      ...scope,
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Time for your weigh-in." }],
        api: "openclaw-transcript-artifact",
        provider: "openclaw",
        model: "delivery-mirror",
        openclawDeliveryMirror: { kind: "cron-direct-delivery-context" },
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: 1_700_000_003_000,
      },
    });

    const bot = await createBot(true, true, cfg);
    await deliverTelegramUpdate(bot, {
      update_id: 12,
      message: message(12, "200 pounds"),
    });

    expect(harness.replySpy).toHaveBeenCalledOnce();
    const observed = harness.replySpy.mock.calls[0]![0];
    expect(observed.SessionTranscriptContext).toMatchObject({
      chatWindow: true,
      deliveryOnly: true,
      historyLimit: 10,
    });
    expect(observed.ChannelStructuredContext).toMatchObject([
      {
        source: "session",
        type: "chat_window",
        payload: {
          messages: [{ sender: "OpenClaw", body: "Time for your weigh-in." }],
        },
      },
    ]);
    const structuredJson = JSON.stringify(observed.ChannelStructuredContext);
    expect(structuredJson).not.toContain("ordinary user turn");
    expect(structuredJson).not.toContain("ordinary assistant reply");
  });

  describe("existing group topic sessions", () => {
    const thread = 202;
    const topicSession = `agent:main:telegram:group:${forumChat.id}:topic:${thread}`;
    const usage = {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const topicConfig = (): OpenClawConfig => ({
      session: { store: createStorePath() },
      messages: { groupChat: { unmentionedInbound: "user_request" } },
      channels: {
        telegram: {
          groupPolicy: "open",
          groupAllowFrom: ["*"],
          groups: { "*": { requireMention: false } },
          streaming: { mode: "off" },
        },
      },
    });
    // Telegram links every plain topic message to the topic's creation service message.
    const topicRoot = {
      message_id: thread,
      date: 1_700_000_000,
      chat: forumChat,
      from,
      message_thread_id: thread,
      forum_topic_created: { name: "Models", icon_color: 7_322_096 },
    };
    const topicMessage = (id: number, text: string, replyTo: object = topicRoot) => ({
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: forumChat,
      from,
      text,
      message_thread_id: thread,
      is_topic_message: true,
      reply_to_message: replyTo,
    });
    async function seedSession(
      storePath: string,
      sessionId: string,
      label: string,
      startMs: number,
    ) {
      const owned = { agentId: "main", sessionId, sessionKey: topicSession, storePath };
      await upsertSessionEntry({
        storePath,
        sessionKey: topicSession,
        entry: { sessionId, updatedAt: startMs },
      });
      await appendSessionTranscriptMessageByIdentity({
        ...owned,
        message: {
          role: "user",
          content: [{ type: "text", text: `${label} user turn` }],
          timestamp: startMs + 1_000,
        },
      });
      await appendSessionTranscriptMessageByIdentity({
        ...owned,
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${label} assistant reply` }],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-5",
          usage,
          stopReason: "stop",
          timestamp: startMs + 2_000,
        },
      });
      await appendSessionTranscriptMessageByIdentity({
        ...owned,
        message: {
          role: "assistant",
          content: [{ type: "text", text: `${label} cron announcement` }],
          api: "openclaw-transcript-artifact",
          provider: "openclaw",
          model: "delivery-mirror",
          openclawDeliveryMirror: { kind: "cron-direct-delivery-context" },
          usage,
          stopReason: "stop",
          timestamp: startMs + 3_000,
        },
      });
    }
    async function deliverTopicMessage(cfg: OpenClawConfig, current: object) {
      const bot = await createBot(true, true, cfg);
      await deliverTelegramUpdate(bot, { update_id: 1, message: current });
      expect(harness.replySpy).toHaveBeenCalledOnce();
      const observed = harness.replySpy.mock.calls[0]![0];
      expect(observed.SessionKey).toBe(topicSession);
      return observed;
    }

    it("keeps only delivery-only rows when the session already replays its turns", async () => {
      const cfg = topicConfig();
      await seedSession(cfg.session!.store!, "topic-current", "earlier", 1_700_000_000_000);

      const observed = await deliverTopicMessage(cfg, topicMessage(300, "next question"));

      expect(observed.SessionTranscriptContext).toMatchObject({
        chatWindow: true,
        deliveryOnly: true,
      });
      expect(observed.ChannelStructuredContext).toMatchObject([
        {
          source: "session",
          type: "chat_window",
          payload: { messages: [{ sender: "OpenClaw", body: "earlier cron announcement" }] },
        },
      ]);
      const structuredJson = JSON.stringify(observed.ChannelStructuredContext);
      expect(structuredJson).not.toContain("earlier user turn");
      expect(structuredJson).not.toContain("earlier assistant reply");
    });

    it("keeps the full transcript window for an explicit reply", async () => {
      const cfg = topicConfig();
      await seedSession(cfg.session!.store!, "topic-current", "earlier", 1_700_000_000_000);
      const botReply = {
        message_id: 250,
        date: 1_700_000_002,
        chat: forumChat,
        from: telegramBotInfoForTest,
        text: "earlier assistant reply",
        message_thread_id: thread,
        is_topic_message: true,
        reply_to_message: topicRoot,
      };

      const observed = await deliverTopicMessage(cfg, topicMessage(301, "about that", botReply));

      expect(observed.SessionTranscriptContext).not.toHaveProperty("deliveryOnly");
      const structuredJson = JSON.stringify(observed.ChannelStructuredContext);
      expect(structuredJson).toContain("earlier user turn");
      expect(structuredJson).toContain("earlier assistant reply");
    });

    it("never reaches turns from an earlier session id of the same topic", async () => {
      const cfg = topicConfig();
      const storePath = cfg.session!.store!;
      await seedSession(storePath, "topic-before-reset", "old", 1_700_000_000_000);
      // A reset gives the same key a new session id; no start time bounds the read here.
      await seedSession(storePath, "topic-after-reset", "new", 1_600_000_000_000);
      const botReply = {
        message_id: 251,
        date: 1_600_000_002,
        chat: forumChat,
        from: telegramBotInfoForTest,
        text: "new assistant reply",
        message_thread_id: thread,
        is_topic_message: true,
        reply_to_message: topicRoot,
      };

      const observed = await deliverTopicMessage(cfg, topicMessage(302, "and this", botReply));

      const structuredJson = JSON.stringify(observed.ChannelStructuredContext);
      expect(structuredJson).toContain("new user turn");
      expect(structuredJson).not.toContain("old user turn");
      expect(structuredJson).not.toContain("old assistant reply");
      expect(structuredJson).not.toContain("old cron announcement");
    });
  });

  it("excludes old DM history but preserves explicit replies with a zero sender limit", async () => {
    const telegramCfg: TelegramAccountConfig = {
      dmPolicy: "open",
      dmHistoryLimit: 10,
      dms: { "1234": { historyLimit: 0 } },
    };
    const { runtime } = createRuntime({ dmPolicy: "open", dmHistoryLimit: 10 });
    await runtime.recordMessageForReplyChain(message(10, "older unrelated DM"));
    const current: unknown = {
      ...message(12, "answer this reply target"),
      reply_to_message: { ...message(11, "current reply target"), reply_to_message: undefined },
    } satisfies Message.TextMessage;
    if (!isTelegramMessageCacheSourceMessage(current)) {
      throw new Error("Expected a valid Telegram message fixture");
    }
    await runtime.recordMessageForReplyChain(current);
    const context = await runtime.buildPromptContextForMessage(
      {
        message: current,
        getFile: async () => ({ file_id: "unused", file_unique_id: "unused" }),
      },
      current,
      await runtime.buildReplyChainForMessage(current),
      { channels: { telegram: telegramCfg } },
      telegramCfg,
    );
    expect(context).toMatchObject([
      {
        payload: {
          messages: [{ message_id: "11", body: "current reply target", is_reply_target: true }],
        },
      },
    ]);
    expect(JSON.stringify(context)).not.toContain("older unrelated DM");
  });

  it("bounds cached DM context with a positive per-sender override", async () => {
    const telegramCfg: TelegramAccountConfig = {
      dmPolicy: "open",
      dmHistoryLimit: 0,
      dms: { "1234": { historyLimit: 1 } },
    };
    const { runtime, cfg } = createRuntime(telegramCfg);
    await runtime.recordMessageForReplyChain(message(10, "older DM"));
    const latestReply = {
      ...message(11, "latest DM", { from: telegramBotInfoForTest }),
      openclaw_prompt_context_timestamp_ms: 1_700_000_011_000,
    };
    await runtime.recordMessageForReplyChain(latestReply);
    const current = message(12, "continue");
    await runtime.recordMessageForReplyChain(current);
    const context = await runtime.buildPromptContextForMessage(
      { message: current, getFile: async () => ({ file_id: "unused", file_unique_id: "unused" }) },
      current,
      [],
      cfg,
      telegramCfg,
    );
    expect(context).toMatchObject([
      { payload: { messages: [{ message_id: "11", body: "latest DM" }] } },
    ]);
    expect(JSON.stringify(context)).not.toContain("older DM");
    expect(context[0]).not.toHaveProperty("sessionTranscriptAssistantTextDedupeKeys");
  });

  it.each([undefined, 77])(
    "keeps automatic DM context in its own topic (thread=%s), including cached reply windows",
    async (threadId) => {
      const cfg = config();
      cfg.channels!.telegram!.autoTopicLabel = false;
      cfg.channels!.telegram!.dmHistoryLimit = 2;
      cfg.channels!.telegram!.streaming = { mode: "off" };
      const bot = await createBot(false, true, cfg, true);
      const cache = createTelegramMessageCache({
        scope: resolveTelegramMessageCacheScope(cfg.session!.store!),
      });
      const own = (id: number, extra: Partial<Message.TextMessage> = {}) =>
        message(id, `local ${id}`, {
          ...(threadId === undefined ? {} : { message_thread_id: threadId }),
          ...extra,
        });
      const foreign = (id: number) => message(id, `other topic ${id}`, { message_thread_id: 88 });
      for (const msg of [
        own(1),
        foreign(10),
        foreign(11),
        own(12),
        own(13),
        foreign(14),
        own(15),
        own(16),
        own(17),
        own(20, { reply_to_message: { ...foreign(10), reply_to_message: undefined } }),
        own(21, { reply_to_message: { ...own(17), reply_to_message: undefined } }),
      ]) {
        await cache.record({ accountId: "default", chatId: msg.chat.id, msg });
      }

      // The current request has no reply: an older cached reply must not pull in another topic.
      await deliverTelegramUpdate(bot, { update_id: 22, message: own(22) });
      expect(harness.replySpy).toHaveBeenCalledTimes(1);
      const observed = harness.replySpy.mock.calls[0]![0];
      expect(observed.SessionKey).toBe(
        threadId === undefined ? "agent:main:main" : "agent:main:main:thread:1234:77",
      );
      expect(observed.ChannelStructuredContext).toMatchObject([
        {
          payload: {
            messages: [15, 16, 17, 20, 21].map((id) => ({
              message_id: String(id),
              body: `local ${id}`,
            })),
          },
        },
      ]);
      expect(JSON.stringify(observed.ChannelStructuredContext)).not.toContain("other topic");
    },
  );

  it("selects user-request history without losing an explicit older reply", async () => {
    const ctx = await buildTelegramMessageContextForTest({
      cfg: config(),
      sessionRuntime: null,
      message: message(13, "@bot recover", {
        chat: groupChat,
        entities: [{ type: "mention", offset: 0, length: 4 }],
      }),
      historyLimit: 10,
      promptContext: chatWindow([
        {
          message_id: "9",
          sender: "OpenClaw (you)",
          body: "explicit older reply",
          is_reply_target: true,
        },
        { message_id: "10", body: "before self marker" },
        { message_id: "11", sender: "OpenClaw (you)", body: "self marker body" },
        { message_id: "12", body: "after self marker" },
      ]),
    });
    expect(ctx?.ctxPayload.InboundEventKind).toBe("user_request");
    expect(ctx?.ctxPayload.InboundHistory?.map((entry) => entry.body)).toEqual([
      "explicit older reply",
      "after self marker",
    ]);
    expect(ctx?.ctxPayload.Body).not.toContain("before self marker");
  });

  it("omits transcript-owned ambient rows", async () => {
    const cfg = config();
    await seedWatermark(cfg.session!.store!);
    const ctx = await buildTelegramMessageContextForTest({
      cfg,
      sessionRuntime: null,
      message: message(12, "current ambient", { chat: groupChat }),
      historyLimit: 10,
      promptContext: chatWindow(ambientRows),
    });
    expect(ctx?.ctxPayload).toMatchObject({
      BodyForAgent: "current ambient",
      InboundEventKind: "room_event",
    });

    expect(ctx?.ctxPayload.InboundHistory).toBeUndefined();
    expect(ctx?.ctxPayload.ChannelStructuredContext).toBeUndefined();
  });

  it("orders mixed forwarded media while redacting denied origins and keeping command text clean", async () => {
    const ordinary = message(1, "ordinary note", { chat: groupChat });
    const context = await buildTelegramMessageContextForTest({
      cfg: { channels: { telegram: { groupPolicy: "allowlist", contextVisibility: "allowlist" } } },
      resolveTelegramGroupConfig: () => ({
        groupConfig: { requireMention: false, allowFrom: ["1234", "7"] },
      }),
      message: {
        ...ordinary,
        text: "ordinary note\nprivate forwarded note",
        forward_origin: {
          type: "hidden_user",
          sender_user_name: "Wrong inherited origin",
          date: 400,
        },
      },
      allMedia: [{ path: "/tmp/photo.jpg", contentType: "image/jpeg", kind: "image" }],
      options: {
        bufferedMessages: [
          ordinary,
          {
            ...message(2, "", { chat: groupChat }),
            text: undefined,
            photo: [{ file_id: "photo", file_unique_id: "photo-u", width: 1, height: 1 }],
            forward_origin: {
              type: "user",
              sender_user: { id: 7, first_name: "Allowed origin", is_bot: false },
              date: 500,
            },
          },
          {
            ...message(3, "private forwarded note", { chat: groupChat }),
            forward_origin: {
              type: "user",
              sender_user: { id: 999, first_name: "Hidden origin", is_bot: false },
              date: 501,
            },
          },
        ],
      },
    });
    expect(context?.ctxPayload.BodyForAgent).toMatch(
      /^ordinary note\n\[Forwarded from Allowed origin[^\]]*\]\n<media:image>\nprivate forwarded note$/,
    );
    expect(context?.ctxPayload.Body).not.toMatch(/Hidden origin|Wrong inherited origin/);
    expect(context?.ctxPayload.CommandBody).toBe("ordinary note\nprivate forwarded note");
  });

  it("keeps authenticated cached ancestry behind an unknown quote-only follow-up", async () => {
    const target = {
      ...message(90, "the quoted source line"),
      from: { id: 7, first_name: "Bob", is_bot: false },
      reply_to_message: undefined,
    };
    const first = {
      ...message(1, "first ask"),
      reply_to_message: target,
      quote: { text: "the quoted source line", position: 0 },
    };
    const context = await buildTelegramMessageContextForTest({
      message: { ...first, text: "first ask\nfollow-up" },
      replyChain: [
        {
          messageId: "90",
          replyToId: "89",
          sender: "Cached Bob",
          senderId: "7",
          body: "the quoted source line",
          timestamp: 1_699_999_000_000,
        },
      ],
      options: {
        bufferedMessages: [
          first,
          { ...message(2, "follow-up"), quote: { text: "quote-only follow-up", position: 0 } },
        ],
      },
    });
    expect(context?.ctxPayload.ReplyChain).toMatchObject([
      { sender: "unknown sender", body: "quote-only follow-up", isQuote: true },
      {
        messageId: "90",
        replyToId: "89",
        sender: "Cached Bob",
        senderId: "7",
        timestamp: 1_699_999_000_000,
      },
    ]);
  });

  it("bounds oversized reply batches by newest unique targets ahead of saturated ancestry", async () => {
    const burst = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 10].map((id, index) =>
      Object.assign(message(index + 1, `ask ${id}`), {
        reply_to_message: Object.assign(message(500 + id, `source ${id}`), {
          reply_to_message: undefined,
        }),
        quote: { text: `source ${id}`, position: 0 },
      }),
    );
    const context = await buildTelegramMessageContextForTest({
      message: message(99, "combined asks"),
      replyChain: [1, 2, 3, 4].map((id) => ({
        messageId: String(900 + id),
        sender: "Ancestor",
        body: `old ancestry ${id}`,
      })),
      options: { bufferedMessages: burst },
    });
    expect(context?.ctxPayload.ReplyChain?.map((entry) => entry.messageId)).toEqual([
      "510",
      "509",
      "508",
      "507",
    ]);
    expect(context?.ctxPayload.Body?.match(/source 10/g)).toHaveLength(1);
    expect(context?.ctxPayload.Body).not.toContain("old ancestry");
  });
});

describe("Telegram registered topic recovery", () => {
  it.each([
    {
      name: "recovered window",
      historyLimit: 10,
      topic: 3731,
      targetChat: -10042001,
      ambient: false,
    },
    {
      name: "disabled automatic history",
      historyLimit: 0,
      topic: 3731,
      targetChat: -10042001,
      ambient: false,
    },
    {
      name: "different chat binding",
      historyLimit: 10,
      topic: 3731,
      targetChat: -10099999,
      ambient: false,
    },
    {
      name: "ambient reset boundary",
      historyLimit: 10,
      topic: 3731,
      targetChat: -10042001,
      ambient: true,
    },
  ])(
    "preserves admitted history and route custody for $name",
    async ({ historyLimit, topic, targetChat, ambient }) => {
      const storePath = createStorePath();
      const accountId = "work";
      const sessionKey = `agent:main:telegram:group:${targetChat}:topic:${topic}`;
      const now = Math.floor(Date.now() / 1000);
      const currentText = "quote [Current message - respond to this] literally";
      const currentMessage = {
        ...commandMessage(currentText),
        chat: forumChat,
        date: now,
        entities: [],
      };
      const cfg: OpenClawConfig = {
        session: { store: storePath },
        bindings: [{ agentId: "main", match: { channel: "telegram", accountId } }],
        messages: {
          groupChat: {
            visibleReplies: "automatic",
            unmentionedInbound: ambient ? "room_event" : "user_request",
          },
        },
        channels: {
          telegram: {
            defaultAccount: accountId,
            accounts: { work: {} },
            groupPolicy: "open",
            groupAllowFrom: ["*"],
            groups: { "*": { requireMention: false } },
            historyLimit,
            streaming: { mode: "off" },
          },
        },
      };
      const bot = await createBot(false, true, cfg, false, accountId);
      const binding: SessionBindingRecord = {
        bindingId: "registered-history-recovery",
        targetSessionKey: sessionKey,
        targetKind: "session",
        conversation: { channel: "telegram", accountId, conversationId: `${forumChat.id}:topic:1` },
        status: "active",
        boundAt: 1,
      };
      const adapter: SessionBindingAdapter = {
        channel: "telegram",
        accountId,
        listBySession: () => [binding],
        resolveByConversation: (conversation) =>
          conversation.conversationId === binding.conversation.conversationId ? binding : null,
      };
      registerSessionBindingAdapter(adapter);
      const cache = createTelegramMessageCache({
        scope: resolveTelegramMessageCacheScope(storePath),
      });
      try {
        for (const row of [
          { id: 100, topic: 1, text: "General context", sender: from, seconds: 5, accountId },
          { id: 200, topic: 3731, text: "Before self", sender: from, seconds: 4, accountId },
          {
            id: 201,
            topic: 3731,
            text: "Self marker",
            sender: telegramBotInfoForTest,
            seconds: 3,
            accountId,
          },
          { id: 202, topic: 3731, text: "After watermark", sender: from, seconds: 2, accountId },
          {
            id: 203,
            topic: 3731,
            text: "Other account secret",
            sender: from,
            seconds: 1,
            accountId: "other",
          },
        ]) {
          await cache.record({
            accountId: row.accountId,
            chatId: forumChat.id,
            botUserId: telegramBotInfoForTest.id,
            historyEligible: true,
            msg: {
              chat: forumChat,
              from: row.sender,
              message_id: row.id,
              message_thread_id: row.topic,
              date: now - row.seconds,
              text: row.text,
            },
          });
        }
        if (ambient) {
          await upsertSessionEntry({
            storePath,
            sessionKey,
            entry: {
              sessionId: "reset-topic",
              updatedAt: Date.now(),
              sessionStartedAt: (now - 1) * 1000,
            },
          });
          await updateAmbientTranscriptWatermark({
            storePath,
            sessionKey,
            key: resolveAmbientTranscriptWatermarkKey({
              channel: "telegram",
              accountId,
              conversationId: `${forumChat.id}:topic:1`,
            }),
            messageId: "201",
            timestampMs: (now - 3) * 1000,
          });
        }
        const update: Update = {
          update_id: currentMessage.message_id,
          message: {
            ...currentMessage,
            ...(!ambient
              ? {
                  reply_to_message: {
                    chat: forumChat,
                    from,
                    message_id: 90,
                    date: now - 10,
                    photo,
                    caption: "The explicit chart",
                    reply_to_message: undefined,
                  },
                }
              : {}),
          },
        };
        await deliverTelegramUpdate(bot, update);
        expect(harness.replySpy).toHaveBeenCalledOnce();
        const observed = harness.replySpy.mock.calls[0]![0];
        const recovered = targetChat === forumChat.id;
        expect(observed).toMatchObject({
          SessionKey: sessionKey,
          AccountId: accountId,
          RawBody: currentText,
          CommandBody: currentText,
          MessageThreadId: recovered ? topic : 1,
          TransportThreadId: recovered ? topic : 1,
          InboundEventKind: ambient ? "room_event" : "user_request",
        });
        const history = JSON.stringify(observed.ChannelStructuredContext);
        expect(history ?? "").not.toContain("Other account secret");
        if (ambient) {
          expect(observed.InboundHistory).toBeUndefined();
          expect(observed.ChannelStructuredContext).toBeUndefined();
        } else {
          expect(observed.media).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "image",
                path: "/tmp/replied-photo.jpg",
              }),
            ]),
          );
          if (historyLimit === 0) {
            expect(observed.ChannelStructuredContext).toMatchObject([
              {
                type: "chat_window",
                payload: {
                  messages: [{ message_id: "90", is_reply_target: true, media_type: "image" }],
                },
              },
            ]);
            expect(observed.ChannelStructuredContext?.[0]).not.toHaveProperty(
              "sessionTranscriptDedupeMessageIds",
            );
          }
          if (recovered && topic === 3731 && historyLimit > 0) {
            expect(observed.InboundHistory).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ body: "After watermark", timestamp: (now - 2) * 1000 }),
              ]),
            );
            expect(history).not.toContain("Before self");
            expect(history).not.toContain("Self marker");
          } else if (recovered) {
            expect(history ?? "").not.toContain("General context");
            expect(history ?? "").not.toContain("After watermark");
          }
        }
        expect(
          await cache.get({
            accountId,
            chatId: forumChat.id,
            messageId: String(currentMessage.message_id),
          }),
        ).toMatchObject({
          threadId: "1",
          body: currentText,
        });
        const sends = apiCalls.mock.calls.filter(([method]) => method === "sendMessage");
        expect(sends).toHaveLength(ambient ? 0 : 1);
        if (!ambient) {
          expect(sends[0]?.[1]).toMatchObject({
            chat_id: String(forumChat.id),
            text: "Test response",
          });
          if (recovered) {
            expect(sends[0]?.[1]).toMatchObject({ message_thread_id: topic });
            expect(getSessionEntry({ storePath, sessionKey })?.delivery).toMatchObject({
              kind: "external",
              context: {
                channel: "telegram",
                accountId,
                to: `telegram:${forumChat.id}:topic:${topic}`,
                threadId: topic,
              },
            });
          } else {
            expect(sends[0]?.[1]).not.toHaveProperty("message_thread_id");
          }
        }
      } finally {
        unregisterSessionBindingAdapter({ channel: "telegram", accountId, adapter });
      }
    },
  );

  it("emits media_path for non-reply Conversation context entries that already have resolvedMedia", async () => {
    const telegramCfg: TelegramAccountConfig = { dmPolicy: "open", dmHistoryLimit: 10 };
    const { runtime, cfg } = createRuntime(telegramCfg);
    const olderDocument = {
      ...message(10, ""),
      text: undefined,
      caption: "monthly report",
      document: {
        file_id: "doc-10",
        file_unique_id: "doc-u-10",
        file_name: "quarterly-report.pdf",
        mime_type: "application/pdf",
      },
    } satisfies Message.DocumentMessage;
    await runtime.recordMessageForReplyChain(olderDocument);
    await runtime.recordMessageResolvedMedia({
      msg: olderDocument,
      media: {
        id: "report-inbound.pdf",
        fileUniqueId: "doc-u-10",
        size: 1024,
        savedAt: Date.now(),
        kind: "document",
        contentType: "application/pdf",
      },
    });
    const current = message(20, "please summarize that pdf");
    await runtime.recordMessageForReplyChain(current);

    const context = await runtime.buildPromptContextForMessage(
      { message: current, getFile: async () => ({ file_id: "unused", file_unique_id: "unused" }) },
      current,
      [],
      cfg,
      telegramCfg,
    );
    expect(context).toMatchObject([
      {
        label: "Conversation context",
        payload: {
          messages: [
            {
              message_id: "10",
              body: "monthly report",
              media_type: "application/pdf",
              media_path: "media://inbound/report-inbound.pdf",
            },
          ],
        },
      },
    ]);
    const olderEntry = (
      context[0]?.payload as { messages: Array<Record<string, unknown>> } | undefined
    )?.messages[0];
    expect(olderEntry?.media_ref).toBeUndefined();
  });

  it("lazily hydrates active-session Conversation context documents while failing closed on unauthorized or pre-reset nodes", async () => {
    const storePath = createStorePath();
    const accountId = "default";
    const topic = 42;
    const nowSec = Math.floor(Date.now() / 1000);
    const sessionStartedAtMs = (nowSec - 60) * 1000;
    const topicSessionKey = `agent:main:telegram:group:${forumChat.id}:topic:${topic}`;
    await upsertSessionEntry({
      storePath,
      sessionKey: topicSessionKey,
      entry: {
        sessionId: "active-session",
        updatedAt: sessionStartedAtMs,
        sessionStartedAt: sessionStartedAtMs,
      },
    });
    const telegramCfg: TelegramAccountConfig = {
      groupPolicy: "allowlist",
      groupAllowFrom: [String(from.id)],
      historyLimit: 10,
      groups: {
        [String(forumChat.id)]: {
          allowFrom: [String(from.id)],
          requireMention: false,
          topics: {
            [String(topic)]: { requireMention: false },
          },
        },
      },
    };
    const bot = await createBot(false, true, {
      session: { store: storePath },
      channels: { telegram: telegramCfg },
      messages: { groupChat: { mentionPatterns: [] } },
    });
    const cache = createTelegramMessageCache({
      scope: resolveTelegramMessageCacheScope(storePath),
    });
    const topicDoc = (
      msgId: number,
      date: number,
      fileId: string,
      docSender: Message["from"],
      caption: string,
    ): Message.DocumentMessage => ({
      message_id: msgId,
      date,
      chat: { ...forumChat, is_forum: true },
      from: docSender,
      message_thread_id: topic,
      is_topic_message: true,
      caption,
      document: {
        file_id: fileId,
        file_unique_id: fileId,
        file_name: `${fileId}.pdf`,
        mime_type: "application/pdf",
      },
    });
    await cache.record({
      accountId,
      chatId: forumChat.id,
      threadId: topic,
      historyEligible: true,
      msg: topicDoc(100, nowSec - 120, "pre-reset-pdf", from, "before reset"),
    });
    await cache.record({
      accountId,
      chatId: forumChat.id,
      threadId: topic,
      historyEligible: true,
      msg: topicDoc(
        101,
        nowSec - 20,
        "unauth-pdf",
        { id: 999_999, is_bot: false, first_name: "Stranger" },
        "unauthorized pdf",
      ),
    });
    await cache.record({
      accountId,
      chatId: forumChat.id,
      threadId: topic,
      historyEligible: true,
      msg: topicDoc(102, nowSec - 10, "active-pdf-202", from, "please summarize the attached report"),
    });

    await deliverTelegramUpdate(bot, {
      update_id: 2001,
      message: {
        message_id: 103,
        date: nowSec,
        chat: { ...forumChat, is_forum: true },
        from,
        message_thread_id: topic,
        is_topic_message: true,
        text: "please check the PDF",
      },
    });

    expect(harness.replySpy).toHaveBeenCalledOnce();
    const observed = harness.replySpy.mock.calls[0]![0];
    const downloadedFileIds = apiCalls.mock.calls
      .filter(([method]) => method === "getFile")
      .map(([, fields]) => (fields as { file_id?: string })?.file_id);
    expect(downloadedFileIds).toEqual(["active-pdf-202"]);

    const serializedContext = JSON.stringify(observed.ChannelStructuredContext);
    expect(serializedContext).toContain("please summarize the attached report");
    expect(serializedContext).not.toContain("telegram:file/active-pdf-202");
    expect(serializedContext).not.toContain("before reset");
    expect(serializedContext).not.toContain("unauthorized pdf");
    expect(observed.ChannelStructuredContext).toMatchObject([
      {
        label: "Conversation context",
        payload: {
          messages: [
            {
              message_id: "102",
              body: "please summarize the attached report",
              media_path: "media://inbound/replied-photo.jpg",
            },
          ],
        },
      },
    ]);
    const activeNode = await cache.get({
      accountId,
      chatId: forumChat.id,
      messageId: "102",
    });
    expect(activeNode?.resolvedMedia).toMatchObject({
      fileUniqueId: "active-pdf-202",
      kind: "image",
    });
  });

  it("recovers Conversation context media after transient 502 cooldown while keeping permanent failures suppressed", async () => {
    const storePath = createStorePath();
    const accountId = "default";
    const topic = 42;
    const baseMs = 1_750_000_000_000;
    const nowSec = Math.floor(baseMs / 1000);
    const sessionStartedAtMs = (nowSec - 60) * 1000;
    const topicSessionKey = `agent:main:telegram:group:${forumChat.id}:topic:${topic}`;
    let fakeNowMs = baseMs;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNowMs);
    try {
      await upsertSessionEntry({
        storePath,
        sessionKey: topicSessionKey,
        entry: {
          sessionId: "active-session",
          updatedAt: sessionStartedAtMs,
          sessionStartedAt: sessionStartedAtMs,
        },
      });
      const telegramCfg: TelegramAccountConfig = {
        groupPolicy: "allowlist",
        groupAllowFrom: [String(from.id)],
        historyLimit: 10,
        groups: {
          [String(forumChat.id)]: {
            allowFrom: [String(from.id)],
            requireMention: false,
            topics: {
              [String(topic)]: { requireMention: false },
            },
          },
        },
      };
      const bot = await createBot(false, true, {
        session: { store: storePath },
        channels: { telegram: telegramCfg },
        messages: { groupChat: { mentionPatterns: [] } },
      });
      const cache = createTelegramMessageCache({
        scope: resolveTelegramMessageCacheScope(storePath),
      });
      const topicDoc = (msgId: number, fileId: string, caption: string): Message.DocumentMessage => ({
        message_id: msgId,
        date: nowSec - 10,
        chat: { ...forumChat, is_forum: true },
        from,
        message_thread_id: topic,
        is_topic_message: true,
        caption,
        document: {
          file_id: fileId,
          file_unique_id: fileId,
          file_name: `${fileId}.pdf`,
          mime_type: "application/pdf",
        },
      });
      await cache.record({
        accountId,
        chatId: forumChat.id,
        threadId: topic,
        historyEligible: true,
        msg: topicDoc(102, "transient-pdf", "report with temporary outage"),
      });
      await cache.record({
        accountId,
        chatId: forumChat.id,
        threadId: topic,
        historyEligible: true,
        msg: topicDoc(103, "permanent-pdf", "invalid file"),
      });

      const originalGetFile = bot.api.getFile.bind(bot.api);
      const getFileAttempts: string[] = [];
      let allowTransientRecovery = false;
      const getFileSpy = vi
        .spyOn(bot.api, "getFile")
        .mockImplementation(async (fileId, signal) => {
          getFileAttempts.push(fileId);
          if (fileId === "permanent-pdf") {
            throw new GrammyError(
              "Call to 'getFile' failed! (400: Bad Request: wrong file_id)",
              { ok: false, error_code: 400, description: "Bad Request: wrong file_id" },
              "getFile",
              {},
            );
          }
          if (fileId === "transient-pdf" && !allowTransientRecovery) {
            throw new MediaFetchError("http_error", "HTTP 502 Bad Gateway", { status: 502 });
          }
          return await originalGetFile(fileId, signal);
        });

      const sendTurn = async (msgId: number, text: string) => {
        await deliverTelegramUpdate(bot, {
          update_id: 2_000 + msgId,
          message: {
            message_id: msgId,
            date: nowSec + msgId,
            chat: { ...forumChat, is_forum: true },
            from,
            message_thread_id: topic,
            is_topic_message: true,
            text,
          },
        });
      };

      await sendTurn(201, "turn 1");
      expect(getFileAttempts).toEqual(["permanent-pdf", "transient-pdf"]);

      getFileAttempts.length = 0;
      fakeNowMs += 5_000;
      allowTransientRecovery = true;
      await sendTurn(202, "turn 2 inside cooldown");
      expect(getFileAttempts).toEqual([]);

      fakeNowMs += 60_000;
      await sendTurn(203, "turn 3 after cooldown");
      expect(getFileAttempts).toEqual(["transient-pdf"]);

      const thirdObserved = harness.replySpy.mock.calls[2]![0];
      expect(thirdObserved.ChannelStructuredContext).toMatchObject([
        {
          label: "Conversation context",
          payload: {
            messages: [
              {
                message_id: "102",
                body: "report with temporary outage",
                media_path: "media://inbound/replied-photo.jpg",
              },
              {
                message_id: "103",
                body: "invalid file",
                media_ref: "telegram:file/permanent-pdf",
              },
              {
                message_id: "201",
                body: "turn 1",
              },
              {
                message_id: "202",
                body: "turn 2 inside cooldown",
              },
            ],
          },
        },
      ]);
      expect(getFileSpy).toHaveBeenCalledTimes(3);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
