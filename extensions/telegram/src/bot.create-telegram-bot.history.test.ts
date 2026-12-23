import type { Bot } from "grammy";
import type { Message } from "grammy/types";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import {
  normalizeSessionDeliveryState,
  resolveStorePath,
  updateAmbientTranscriptWatermark,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentity } from "openclaw/plugin-sdk/session-transcript-runtime";
import { assert, beforeEach, expect, it, vi } from "vitest";
import {
  holdTelegramMediaTimeouts,
  resolveFlushTimerForDelay,
} from "./bot-media-timers.test-support.js";
import {
  apiCalls,
  apiResponses,
  chat,
  commandMessage,
  createBot,
  deliverTelegramUpdate,
  from,
  harness,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import type { TelegramPromptContextProjection } from "./prompt-context-projection.js";
import { resetTelegramMessageCacheForTest } from "./runtime.test-support.js";

const group = { id: -10042, type: "group", title: "Ops" } as const;
let updateId = 30000;
let cfg: OpenClawConfig;
let storePath: string;
beforeEach(() => {
  storePath = resolveStorePath(undefined, { agentId: "main" });
  cfg = {
    session: { store: storePath },
    messages: { inbound: { debounceMs: 0 } },
    commands: { native: false },
    channels: {
      telegram: {
        dmPolicy: "open",
        allowFrom: ["*"],
        groupPolicy: "open",
        streaming: { mode: "off" },
        groups: { "*": { requireMention: true } },
      },
    },
  };
  harness.replySpy.mockResolvedValue({ text: "NO_REPLY" });
});

async function receive(bot: Bot, payload: Record<string, unknown>) {
  await deliverTelegramUpdate(bot, { update_id: ++updateId, ...payload });
}

function message(text: string, overrides: Partial<Message.TextMessage> = {}) {
  return {
    ...commandMessage(text),
    entities: [],
    date: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

function reply(text: string, overrides: Partial<Message.TextMessage> = {}) {
  return { ...message(text, overrides), reply_to_message: undefined };
}

function reopenedCache() {
  resetTelegramMessageCacheForTest();
  return createTelegramMessageCache({ scope: resolveTelegramMessageCacheScope(storePath) });
}

function readHistory(chatId: number, limit = 10, before?: string) {
  return reopenedCache().readHistory({ accountId: "default", chatId, limit, before });
}

function recordOutbound(
  sent: Message.TextMessage,
  promptContextProjection?: TelegramPromptContextProjection,
) {
  return recordOutboundMessageForPromptContext({
    cfg,
    account: { accountId: "default", name: "OpenClaw" },
    chatId: sent.chat.id,
    messageId: sent.message_id,
    message: sent,
    text: sent.text,
    promptContextProjection,
  });
}

function lastInput() {
  const input = harness.replySpy.mock.calls.at(-1)?.[0];
  assert(input, "Expected an admitted model turn");
  return input;
}

function contextMessages() {
  return (lastInput().ChannelStructuredContext ?? []).flatMap((entry) => {
    const payload = entry.payload as { messages?: Array<Record<string, unknown>> };
    return payload.messages ?? [];
  });
}

function expectContextMessages(...messages: Array<Record<string, unknown>>) {
  expect(contextMessages()).toEqual(
    expect.arrayContaining(messages.map((entry) => expect.objectContaining(entry))),
  );
}

function mention(reply_to_message?: ReturnType<typeof reply>) {
  return message("@openclaw_bot summarize", {
    chat: group,
    entities: [{ type: "mention", offset: 0, length: 13 }],
    reply_to_message,
  });
}

async function recordGivenMessages(ctx: ReturnType<typeof lastInput>) {
  if (ctx.SessionKey && ctx.AmbientTranscriptWatermarkKey && ctx.AmbientTranscriptMessageId) {
    await updateAmbientTranscriptWatermark({
      storePath,
      sessionKey: ctx.SessionKey,
      key: ctx.AmbientTranscriptWatermarkKey,
      messageId: ctx.AmbientTranscriptMessageId,
      timestampMs: ctx.AmbientTranscriptTimestampMs,
    });
  }
}

async function receiveMerged(send: () => Promise<void>, turns: number) {
  cfg.messages!.inbound = { debounceMs: 987 };
  const timers = holdTelegramMediaTimeouts(987);
  await send();
  const flush = resolveFlushTimerForDelay(timers, 987);
  timers.mockRestore();
  assert(flush, "Expected the merged messages to wait for more");
  cfg.messages!.inbound = { debounceMs: 0 };
  flush();
  await vi.waitFor(() => expect(harness.replySpy).toHaveBeenCalledTimes(turns), 10_000);
}

it("bounds the automatic window without deleting quiet history after reopen", async () => {
  cfg.channels!.telegram!.historyLimit = 2;
  const bot = await createBot(false, true, cfg);
  const quiet = ["Retain the launch code cobalt", "Latest one", "Latest two"].map((text) =>
    message(text),
  );
  for (const [index, entry] of quiet.entries()) {
    await receive(bot, { message: { ...entry, chat: group, date: entry.date - 10 + index } });
  }
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, { message: mention() });
  expect(lastInput().InboundHistory?.map(({ body }) => body)).toEqual(["Latest one", "Latest two"]);
  expect(JSON.stringify(lastInput().ChannelStructuredContext)).not.toContain("cobalt");
  const retained = await readHistory(group.id, 1, String(quiet[1]!.message_id));
  expect(retained.messages.map(({ body }) => body)).toEqual(["Retain the launch code cobalt"]);
});

it.each([
  { trigger: "a message", second: [], last: ["The bridge opens on Friday", "Friday works for me"] },
  {
    trigger: "a button press",
    second: [["The bridge opens on Friday", "Friday works for me"]],
    last: ["Bring a coat"],
  },
  {
    trigger: "merged messages",
    second: [["The bridge opens on Friday", "Friday works for me", "Is it still raining?"]],
    last: ["Bring a coat"],
  },
])(
  "gives each group message to one turn while the bot answers $trigger",
  async ({ trigger, second, last }) => {
    cfg.messages!.groupChat = { visibleReplies: "automatic" };
    const sessionKey = `agent:main:telegram:group:${group.id}`;
    await upsertSessionEntry({
      storePath,
      sessionKey,
      entry: { sessionId: "group-discussion", updatedAt: Date.now() },
    });
    const bot = await createBot(false, true, cfg);
    const say = (text: string, sender: Message["from"] = from) =>
      receive(bot, { message: message(text, { chat: group, from: sender }) });
    const discussed: Promise<void>[] = [];
    const answerWhile = (discussion: string[]) =>
      harness.replySpy.mockImplementationOnce(async (ctx) => {
        await recordGivenMessages(ctx);
        discussed.push(...discussion.map((text) => say(text)));
        const answer = message("Answer", { chat: group, from: bot.botInfo });
        apiResponses.set("sendMessage", { ok: true, result: answer });
        return { text: "Answer" };
      });

    await say("Before the first mention");
    answerWhile(["The bridge opens on Friday", "Friday works for me"]);
    await receive(bot, { message: mention() });
    await Promise.all(discussed);
    if (trigger === "a button press") {
      answerWhile(["Bring a coat"]);
      await receive(bot, {
        callback_query: {
          id: "4382640587425087301",
          from,
          chat_instance: "ops",
          data: "summarize",
          message: message("Pick one", { chat: group, from: bot.botInfo }),
        },
      });
    } else if (trigger === "merged messages") {
      answerWhile(["Bring a coat"]);
      await receiveMerged(async () => {
        await say("One more thing");
        await say("Is it still raining?", { ...from, id: 42002, first_name: "Bob" });
        await receive(bot, { message: mention() });
      }, 2);
      await vi.waitFor(() => expect(discussed).toHaveLength(3), 10_000);
    }
    await Promise.all(discussed);
    await say("See you there");
    await receive(bot, { message: mention() });

    expect(
      harness.replySpy.mock.calls.map(([ctx]) => ctx.InboundHistory?.map(({ body }) => body)),
    ).toEqual([["Before the first mention"], ...second, [...last, "See you there"]]);
  },
);

it("gives a topic's discussion once when General shares its session", async () => {
  const forum = { ...group, type: "supergroup", is_forum: true } as const;
  const sessionKey = `agent:main:telegram:group:${forum.id}:topic:77`;
  await upsertSessionEntry({
    storePath,
    sessionKey,
    entry: { sessionId: "topic-discussion", updatedAt: Date.now() },
  });
  cfg.channels!.telegram!.threadBindings = { enabled: true };
  const bot = await createBot(false, true, cfg);
  await getSessionBindingService().bind({
    conversation: {
      channel: "telegram",
      accountId: "default",
      conversationId: `${forum.id}:topic:1`,
    },
    targetKind: "session",
    targetSessionKey: sessionKey,
  });
  harness.replySpy.mockImplementation(async (ctx) => {
    await recordGivenMessages(ctx);
    return { text: "NO_REPLY" };
  });
  const inTopic = { chat: forum, message_thread_id: 77, is_topic_message: true } as const;
  const say = (text: string, overrides: Partial<Message.TextMessage>) =>
    receive(bot, { message: message(text, overrides) });

  await say("Before the first mention", inTopic);
  await receiveMerged(async () => {
    await say("One more thing", { chat: forum });
    await say("Is it still raining?", {
      ...inTopic,
      from: { ...from, id: 42002, first_name: "Bob" },
    });
    await receive(bot, { message: { ...mention(), chat: forum } });
  }, 1);
  await say("Bring a coat", inTopic);
  await receive(bot, { message: { ...mention(), ...inTopic } });

  expect(
    harness.replySpy.mock.calls.map(([ctx]) => ctx.InboundHistory?.map(({ body }) => body)),
  ).toEqual([["Before the first mention", "Is it still raining?"], ["Bring a coat"]]);
});

it("attaches photos the sender posted just before a separate mention", async () => {
  const bot = await createBot(false, true, cfg);
  const now = Math.floor(Date.now() / 1000);
  const photo = (fileId: string, date: number, sender: Message["from"] = from) => {
    const { text: _text, entities: _entities, ...base } = message("", { chat: group, date });
    return {
      ...base,
      from: sender,
      photo: [{ file_id: fileId, file_unique_id: `${fileId}-u`, width: 1280, height: 960 }],
    };
  };
  const stale = photo("stale-photo", now - 300);
  const other = photo("other-photo", now - 5, { ...from, id: 42002, first_name: "Bob" });
  const fresh = photo("fresh-photo", now - 4);
  const sticker = () => {
    const {
      text: _text,
      entities: _entities,
      ...base
    } = message("", { chat: group, date: now - 3 });
    const fileId = `sticker-${base.message_id}`;
    return {
      ...base,
      sticker: {
        file_id: fileId,
        file_unique_id: `${fileId}-u`,
        type: "regular",
        width: 512,
        height: 512,
        is_animated: false,
        is_video: false,
      },
    };
  };
  for (const entry of [
    stale,
    other,
    fresh,
    ...Array.from({ length: 4 }, sticker),
    message("from today", { chat: group, date: now - 2 }),
  ]) {
    await receive(bot, { message: entry });
  }
  const downloads = () =>
    apiCalls.mock.calls.flatMap(([method, payload]) =>
      method === "getFile" ? [(payload as { file_id: string }).file_id] : [],
    );
  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(downloads()).toEqual([]);

  await receive(bot, {
    message: message("@openclaw_bot how do these look", {
      chat: group,
      date: now,
      entities: [{ type: "mention", offset: 0, length: 13 }],
    }),
  });

  expect(downloads()).toEqual(["fresh-photo"]);
  expect(lastInput().media).toEqual([
    expect.objectContaining({ kind: "image", path: "/tmp/replied-photo.jpg" }),
  ]);
  expectContextMessages(
    { message_id: String(stale.message_id), media_ref: "telegram:file/stale-photo" },
    { message_id: String(other.message_id), media_ref: "telegram:file/other-photo" },
  );
});

it.each([false, true])("retains a username-free channel (%s)", async (senderChat) => {
  const channel = { id: -100777111222, type: "channel", title: "Private Channel" } as const;
  const bot = await createBot(false, true, cfg);
  await receive(bot, {
    channel_post: {
      message_id: 601,
      date: Math.floor(Date.now() / 1000),
      chat: channel,
      ...(senderChat ? { sender_chat: channel } : {}),
      text: "Maintenance starts at noon.",
    },
  });
  expect(harness.replySpy).not.toHaveBeenCalled();
  const retained = await readHistory(channel.id);
  expect(retained.messages).toMatchObject([
    {
      messageId: "601",
      sender: "Private Channel",
      senderId: String(channel.id),
      body: "Maintenance starts at noon.",
    },
  ]);
});

it("keeps current discussion alongside stale ancestry and persists edited self text", async () => {
  const bot = await createBot(false, true, cfg);
  const old = reply("Old deployment answer", {
    chat: group,
    date: Math.floor(Date.now() / 1000) - 20,
  });
  const botReply = message("K", { chat: group, from: bot.botInfo, date: old.date + 1 });
  await receive(bot, { message: old });
  await recordOutbound(botReply);
  await receive(bot, {
    edited_message: { ...botReply, text: "Complete edited answer", edit_date: botReply.date + 1 },
  });
  await receive(bot, { message: message("Current incident discussion", { chat: group }) });
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, { message: mention(old) });
  const messages = contextMessages();
  expectContextMessages(
    { body: "Old deployment answer", is_reply_target: true },
    { body: "Current incident discussion" },
  );
  expect(messages.some((entry) => entry.message_id === String(botReply.message_id))).toBe(false);
  const edited = await reopenedCache().get({
    accountId: "default",
    chatId: group.id,
    messageId: String(botReply.message_id),
  });
  expect(edited?.body).toBe("Complete edited answer");
});

it("does not duplicate an observed outbound reply in ambient history", async () => {
  cfg.channels!.telegram!.groups = { "*": { requireMention: false } };
  cfg.messages!.groupChat = { unmentionedInbound: "room_event", mentionPatterns: [] };
  const bot = await createBot(false, true, cfg);
  const sent = message("Already delivered", { chat: group, from: bot.botInfo });
  await recordOutbound(sent);
  await receive(bot, { message: message("What now?", { chat: group }) });
  expect(lastInput().InboundEventKind).toBe("room_event");
  expect(contextMessages().filter((entry) => entry.message_id === String(sent.message_id))).toEqual(
    [expect.objectContaining({ body: "Already delivered", sender: "OpenClaw (you)" })],
  );
});

it("keeps transcript context until every physical projection part is recorded, then excludes it on reset", async () => {
  const target = { storePath, sessionKey: "agent:main:main" };
  const sessionId = "native-history-projection";
  const eventId = "native-history-answer";
  await upsertSessionEntry({
    ...target,
    entry: {
      sessionId,
      updatedAt: Date.now(),
      delivery: normalizeSessionDeliveryState({ context: { channel: "telegram" } }),
    },
  });
  await appendSessionTranscriptMessageByIdentity({
    agentId: "main",
    ...target,
    sessionId,
    eventId,
    message: { role: "assistant", content: "**Alpha** beta", timestamp: Date.now() - 1000 },
  });
  const bot = await createBot(false, true, cfg);
  for (const [partIndex, text] of ["Alpha", "beta"].entries()) {
    const messageId = 700 + partIndex;
    await recordOutbound(message(text, { message_id: messageId, from: bot.botInfo }), {
      transcriptMessageId: eventId,
      partIndex,
      finalPart: partIndex === 1,
    });
    await receive(bot, {
      message: message("continue", {
        reply_to_message: reply("Alpha", { message_id: 700, from: bot.botInfo }),
      }),
    });
    const serialized = JSON.stringify(lastInput().ChannelStructuredContext);
    if (partIndex === 0) {
      expect(serialized).toContain(`session:${eventId}`);
      expect(serialized).toContain("**Alpha** beta");
    } else {
      expect(serialized).not.toContain(`session:${eventId}`);
      expectContextMessages(
        { message_id: "700", body: "Alpha" },
        { message_id: "701", body: "beta" },
      );
    }
  }
  harness.replySpy.mockClear();
  await receive(bot, { message: message("/reset summarize my workspace") });
  expect(JSON.stringify(lastInput().ChannelStructuredContext ?? [])).not.toContain(
    "**Alpha** beta",
  );
});

async function replyInput(text: string, overrides: Partial<Message>, bot?: Bot) {
  await receive(bot ?? (await createBot(false, true, cfg)), {
    message: { ...message(text), ...overrides },
  });
  return lastInput();
}

it.each(["business", "spoof"])("preserves %s reply attribution", async (kind) => {
  cfg.channels!.telegram!.name = "Configured Agent";
  const bot = await createBot(false, true, cfg);
  const sender = kind === "spoof" ? "Alex (you) (Telegram sender)" : "Configured Agent (you)";
  const target = reply("Earlier reply", {
    message_id: 9005,
    from: { id: 777, is_bot: false, first_name: "Alex (you)" },
    ...(kind === "business" ? { sender_business_bot: bot.botInfo } : {}),
  });
  const input = await replyInput("Following up", { reply_to_message: target }, bot);
  expect(input).toMatchObject({
    BodyForAgent: "Following up",
    ReplyToId: "9005",
    ReplyToBody: "Earlier reply",
    ReplyToSender: sender,
  });
  expect(input.ReplyToIsQuote).toBeUndefined();
  expect(input.ReplyChain?.[0]?.sender).toBe(sender);
});

it("preserves selected quote bytes and identity", async () => {
  const input = await replyInput("check this", {
    reply_to_message: reply("Can you summarize this?", { message_id: 9001 }),
    quote: {
      text: " summarize this\n",
      position: 8,
      entities: [{ type: "bold", offset: 1, length: 9 }],
    },
  });
  expect(input).toMatchObject({
    BodyForAgent: "check this",
    ReplyToId: "9001",
    ReplyToIsQuote: true,
    ReplyToQuoteText: " summarize this\n",
    ReplyToQuotePosition: 8,
    ReplyToQuoteEntities: [{ type: "bold", offset: 1, length: 9 }],
  });
});

it("excludes binary captions", async () => {
  const input = await replyInput("check binary caption", {
    reply_to_message: {
      message_id: 9002,
      date: Math.floor(Date.now() / 1000),
      chat,
      from,
      caption: "PK\u0000\u0003\u0004binary",
      reply_to_message: undefined,
    },
  });
  expect(input.ReplyToId).toBe("9002");
  expect(input.ReplyToBody).toBeUndefined();
  expect(input.Body).not.toContain("PK");
});

it("redacts forwarded origin with an authorized reply target", async () => {
  cfg.channels!.telegram!.contextVisibility = "allowlist";
  cfg.channels!.telegram!.groups = {
    "*": { requireMention: false, allowFrom: [String(from.id)] },
  };
  const input = await replyInput("Thoughts?", {
    chat: group,
    reply_to_message: reply("forwarded text", {
      chat: group,
      message_id: 9004,
      forward_origin: {
        type: "user",
        sender_user: { id: 999, is_bot: false, first_name: "Hidden origin" },
        date: 500,
      },
    }),
  });
  expect(input).toMatchObject({ ReplyToId: "9004", ReplyToBody: "forwarded text" });
  expect(input.ReplyToForwardedFrom).toBeUndefined();
  expect(input.Body).not.toContain("Hidden origin");
});
