import { mkdirSync } from "node:fs";
import path from "node:path";
import { Api, GrammyError, type Bot } from "grammy";
import type { Message, Update } from "grammy/types";
import type { OpenClawConfig, TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import * as conversationRuntime from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { clearInternalHooks, registerInternalHook } from "openclaw/plugin-sdk/hook-runtime";
import {
  createTestRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { upsertSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeDirectTelegramConfig } from "./bot.config.test-support.js";
import {
  apiCalls,
  apiResponses,
  chat,
  commandMessage,
  createBot,
  deliverTelegramUpdate,
  from,
  groupChat,
  harness,
  photo,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { telegramBotInfoForTest } from "./bot.create-telegram-bot.test-support.js";
import { telegramPlugin } from "./channel.js";
import { asTelegramClientFetch } from "./client-fetch.js";

const transcribe = harness.transcribeFirstAudio;

let updateId = 7000;
let storePath: string;

beforeEach(() => {
  const storeDir = harness.state.path("telegram-body-admission");
  mkdirSync(storeDir);
  storePath = path.join(storeDir, "sessions.json");
  conversationRuntime.testing.resetSessionBindingAdaptersForTests();
});
afterEach(() => {
  conversationRuntime.testing.resetSessionBindingAdaptersForTests();
  clearInternalHooks();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

function config(group: TelegramGroupConfig = { requireMention: true }): OpenClawConfig {
  const cfg = makeDirectTelegramConfig(storePath, {
    groupPolicy: "open",
    autoTopicLabel: false,
    streaming: { mode: "off" },
    groups: { "*": group },
  });
  cfg.commands = { native: false };
  return cfg;
}

function broadcastConfig(group?: TelegramGroupConfig) {
  const cfg = config(group);
  cfg.agents = {
    entries: {
      main: { identity: { name: "Primary" } },
      analyst: { identity: { name: "Analyst" } },
    },
  };
  cfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "default" } }];
  cfg.broadcast = { "telegram:-10042001": ["main", "analyst"] };
  return cfg;
}

function mentionConfig(patterns: string[], cfg = config()) {
  cfg.messages = { groupChat: { mentionPatterns: patterns } };
  return cfg;
}

function voiceMessage(group = true) {
  return mediaMessage(
    { voice: { file_id: "voice", file_unique_id: "voice-u", duration: 1 } },
    group,
  );
}

function audioConfig(cfg = config()) {
  cfg.tools = { media: { audio: { enabled: true, echoTranscript: true } } };
  return cfg;
}

function expectVoiceInput(
  ctx: Record<string, unknown>,
  body: string,
  extra: Record<string, unknown> = {},
) {
  expect(transcribe.mock.calls[0]?.[0].ctx).toMatchObject(ctx);
  expect(agentInput()).toMatchObject({
    BodyForAgent: body,
    ...extra,
    media: expect.arrayContaining([expect.objectContaining({ transcribed: true })]),
  });
}

function inputBot(cfg = config(), topics = false, accountId?: string) {
  return createBot(false, true, cfg, topics, accountId);
}

const agentInput = (index = 0) => harness.replySpy.mock.calls.at(index)?.[0];

function textMessage(text: string, group = true) {
  const message = commandMessage(text);
  return {
    ...message,
    entities: text.startsWith("/") ? message.entities : [],
    ...(group ? { chat: groupChat, message_thread_id: 99, is_topic_message: true } : {}),
  } satisfies Message.TextMessage & Update.NonChannel;
}

async function receive(bot: Bot, message: NonNullable<Update["message"]>) {
  await deliverTelegramUpdate(bot, { update_id: ++updateId, message });
}

function mediaMessage<T extends Partial<NonNullable<Update["message"]>>>(media: T, group = true) {
  return { ...textMessage("", group), text: undefined, ...media };
}

async function receiveAcknowledgement(bot: Bot, message: NonNullable<Update["message"]>) {
  const acknowledgement = createDeferred<void>();
  const currentMessage = expect.objectContaining({ message_id: message.message_id });
  apiCalls.mockImplementation((method, payload) => {
    if (method === "setMessageReaction" && currentMessage.asymmetricMatch(payload)) {
      acknowledgement.resolve();
    }
  });
  await receive(bot, message);
  await acknowledgement.promise;
}

it("admits shared contacts and preserves their fields in replies", async () => {
  const bot = await inputBot();
  const contact = mediaMessage(
    { contact: { first_name: "ContactProbe", last_name: "Q7", phone_number: "+15550100001" } },
    false,
  );
  await receive(bot, contact);
  expect(agentInput()?.BodyForAgent).toBe("[Shared contact] ContactProbe Q7, +15550100001");
  await receive(bot, {
    ...textMessage("Summarize this contact", false),
    reply_to_message: { ...contact, reply_to_message: undefined },
  });
  expect(agentInput(1)?.ReplyToBody).toBe("[Shared contact] ContactProbe Q7, +15550100001");
});

it.each([
  { name: "@openclaw_bot", pattern: "" },
  { name: "ContactProbe", pattern: "ContactProbe" },
  { name: "ContactProbe", pattern: "15550100001" },
  { name: "@Analyst", pattern: "" },
])("does not activate groups from contact fields $name/$pattern", async ({ name, pattern }) => {
  const cfg = mentionConfig(pattern ? [pattern] : [], broadcastConfig());
  const bot = await inputBot(cfg);
  await receive(bot, mediaMessage({ contact: { first_name: name, phone_number: "+15550100001" } }));
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, textMessage("@openclaw_bot hello"));
  expect(harness.replySpy).toHaveBeenCalled();
});

it.each([
  { name: "allowed named account", accountId: "work", admitted: true, prepared: true },
  { name: "disabled topic", enabled: false },
  { name: "unauthorized control", text: "/new" },
  { name: "failed preparation", fail: true, prepared: true },
])(
  "resolves configured bindings only after admission: $name",
  async ({
    accountId = "default",
    enabled = true,
    text = "ordinary bound input",
    fail = false,
    admitted = false,
    prepared = false,
  }) => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    const ready = vi
      .spyOn(conversationRuntime, "ensureConfiguredBindingRouteReady")
      .mockResolvedValue(fail ? { ok: false, error: "external ACP unavailable" } : { ok: true });
    const cfg = config({ requireMention: false, topics: { "99": { enabled } } });
    cfg.channels!.telegram!.accounts = { default: {}, work: {} };
    cfg.agents = { entries: { main: {}, codex: {} } };
    cfg.bindings = [
      { agentId: "main", match: { channel: "telegram", accountId } },
      ...["default", "work"].map((boundAccountId) => ({
        type: "acp" as const,
        agentId: "codex",
        match: {
          channel: "telegram",
          accountId: boundAccountId,
          peer: { kind: "group" as const, id: "-10042001:topic:99" },
        },
      })),
    ];
    cfg.commands = { native: false, text: true, allowFrom: { telegram: ["99999"] } };
    await receive(await inputBot(cfg, false, accountId), textMessage(text));
    expect(harness.replySpy).toHaveBeenCalledTimes(admitted ? 1 : 0);
    expect(ready).toHaveBeenCalledTimes(prepared ? 1 : 0);
    if (admitted) {
      expect(agentInput()).toMatchObject({
        AccountId: "work",
        SessionKey: expect.stringMatching(/^agent:codex:acp:binding:telegram:work:/),
      });
    }
  },
);

it.each([
  { topic: false, activation: "mention" },
  { topic: undefined, activation: "always" },
] as const)(
  "gives topic mention policy precedence over stored $activation activation ($topic)",
  async ({ topic, activation }) => {
    await upsertSessionEntry({
      storePath,
      sessionKey: "agent:main:telegram:group:-10042001:topic:99",
      entry: { sessionId: "stored-activation", updatedAt: 1, groupActivation: activation },
    });
    const cfg = config({ requireMention: true, topics: { "99": { requireMention: topic } } });
    await receive(await inputBot(cfg), textMessage("unmentioned topic input"));
    expect(harness.replySpy).toHaveBeenCalledOnce();
  },
);

it("rejects named-account group fallback until a topic selects its own agent", async () => {
  const cfg = config({ requireMention: false, topics: { "100": { agentId: "topic-agent" } } });
  cfg.channels!.telegram!.accounts = { default: {}, atlas: {} };
  const bot = await inputBot(cfg, false, "atlas");
  await receive(bot, textMessage("no explicit route"));
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, { ...textMessage("explicit topic route"), message_thread_id: 100 });
  expect(agentInput()?.SessionKey).toBe("agent:topic-agent:telegram:group:-10042001:topic:100");
});

it("uses topic agents for ordinary DMs while capability controls thread isolation", async () => {
  const cfg = config();
  cfg.channels!.telegram!.direct = { "42001": { topics: { "77": { agentId: "support" } } } };
  for (const [topics, sessionKey] of [
    [false, "agent:support:main"],
    [true, "agent:support:main:thread:42001:77"],
  ] as const) {
    await receive(await inputBot(cfg, topics), {
      ...textMessage("ordinary topic input", false),
      message_thread_id: 77,
    });
    expect(agentInput(-1)?.SessionKey).toBe(sessionKey);
  }
});

it("routes an ordinary reply thread to the configured main session without a topic", async () => {
  const chatId = -100420020001;
  const routingChat = {
    id: chatId,
    type: "supergroup",
    title: "Ordinary group",
  } satisfies Message["chat"];
  const cfg = config();
  cfg.channels!.telegram!.groups = { [chatId]: { requireMention: false } };
  cfg.session = { ...cfg.session, groupScope: "main", mainKey: "work" };
  apiResponses.set("getChat", { ok: true, result: routingChat });
  await receive(await inputBot(cfg), {
    ...textMessage("ordinary routed message"),
    chat: routingChat,
    is_topic_message: undefined,
  });
  expect(agentInput()).toMatchObject({ SessionKey: "agent:main:work" });
  expect(agentInput()?.MessageThreadId).toBeUndefined();
});

it.each(["@openclaw_bot answer", "/stop"])(
  "classifies $text and suppresses room-event feedback",
  async (text) => {
    const cfg = config({ requireMention: false });
    cfg.messages = {
      ackReaction: "\u{1f440}",
      ackReactionScope: "group-all",
      groupChat: { mentionPatterns: [], unmentionedInbound: "room_event" },
    };
    await receive(await inputBot(cfg), {
      ...textMessage(text),
      entities: text.startsWith("@") ? [{ type: "mention", offset: 0, length: 13 }] : [],
    });
    if (text === "/stop") {
      expect(harness.replySpy).not.toHaveBeenCalled();
      expect(apiCalls).toHaveBeenCalledWith(
        "sendMessage",
        expect.objectContaining({
          chat_id: String(groupChat.id),
          text: "⚙️ Nothing was running.",
        }),
      );
    } else {
      expect(agentInput()?.InboundEventKind).toBe("user_request");
    }
  },
);

it("admits display-name mentions for the current bot ID", async () => {
  await receive(await inputBot(), {
    ...textMessage("Assistant please help"),
    entities: [
      {
        type: "text_mention",
        offset: 0,
        length: 9,
        user: { id: telegramBotInfoForTest.id, is_bot: true, first_name: "Assistant" },
      },
    ],
  });
  expect(harness.replySpy).toHaveBeenCalledTimes(1);
});

it.each(["forum_topic_created", "captionless bot media"])(
  "does not mistake %s for a bot conversation reply",
  async (kind) => {
    const admitted = kind === "captionless bot media";
    await receive(await inputBot(), {
      ...textMessage("hello everyone"),
      reply_to_message: {
        message_id: 2,
        date: 1736380700,
        chat: groupChat,
        from: telegramBotInfoForTest,
        ...(admitted ? { photo } : {}),
        ...(!admitted ? { forum_topic_created: { name: "Topic", icon_color: 0 } } : {}),
        reply_to_message: undefined,
      },
    });
    expect(harness.replySpy).toHaveBeenCalledTimes(admitted ? 1 : 0);
  },
);

it("does not admit a broadcast participant mention to an ACP target", async () => {
  const cfg = broadcastConfig();
  const bot = await inputBot(cfg);
  conversationRuntime.registerSessionBindingAdapter({
    channel: "telegram",
    accountId: "default",
    listBySession: () => [],
    resolveByConversation: () => ({
      bindingId: "acp",
      targetSessionKey: "agent:main:acp:bound",
      targetKind: "session",
      status: "active",
      boundAt: 1,
      conversation: {
        channel: "telegram",
        accountId: "default",
        conversationId: "-10042001:topic:99",
      },
    }),
  });
  await receive(bot, textMessage("@Analyst please review"));
  expect(harness.replySpy).not.toHaveBeenCalled();
});

it.each([
  { emoji: "\u{1F3B2}", value: 4, body: "[Dice \u{1F3B2} = 4]" },
  { emoji: "\u{1F3B0}", value: 64, body: "[Dice \u{1F3B0} = 64]" },
])("delivers a dice-only $emoji update", async ({ emoji, value, body }) => {
  await receive(await inputBot(), mediaMessage({ dice: { emoji, value } }, false));

  expect(harness.replySpy).toHaveBeenCalledOnce();
  expect(agentInput()?.BodyForAgent).toBe(body);
});

it.each([
  { name: "dice roll", content: "[Dice \u{1F3AF} = 3]", dice: { emoji: "\u{1F3AF}", value: 3 } },
  { name: "topic text", content: "quiet topic content", dice: undefined },
])("silently ingests mention-skipped $name through the hook mapper", async ({ content, dice }) => {
  const received = vi.fn();
  registerInternalHook("message:received", received);
  const cfg = config({ requireMention: true, ingest: true });
  cfg.channels!.telegram!.groups!["-10042001"] = { requireMention: true };

  await receive(await inputBot(cfg), dice ? mediaMessage({ dice }) : textMessage(content));

  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(received.mock.calls[0]?.[0]?.context).toMatchObject({
    content,
    ...(!dice
      ? {
          conversationId: "telegram:-10042001:topic:99",
          metadata: { threadId: 99, to: "telegram:-10042001:topic:99" },
        }
      : {}),
  });
});

it("renders nested rich-only messages in order and retains sender attribution", async () => {
  const rich = {
    blocks: [
      { type: "paragraph", text: ["@openclaw_bot ", { type: "bold", text: "review" }] },
      {
        type: "details",
        summary: "Run summary",
        blocks: [
          {
            type: "list",
            items: [{ label: "1.", blocks: [{ type: "paragraph", text: "CI clean" }] }],
          },
        ],
      },
      { type: "mathematical_expression", expression: "a^2+b^2=c^2" },
      { type: "photo", photo, caption: { text: "Chart", credit: "OpenClaw" } },
      {
        type: "table",
        caption: ["Total ", { type: "bold", text: "Q1" }],
        cells: [[{ text: "42", align: "right", valign: "middle" }]],
      },
    ],
  } satisfies NonNullable<Message["rich_message"]>;
  await receive(await inputBot(), mediaMessage({ rich_message: rich }));
  expect(agentInput()).toMatchObject({
    BodyForAgent:
      "@openclaw_bot review\nRun summary\n1.\nCI clean\na^2+b^2=c^2\nChart\nOpenClaw\nTotal Q1\n42",
    Body: expect.stringContaining("Alice (42001): @openclaw_bot review"),
  });
});

it("activates rich mention patterns without activating non-text rich placeholders", async () => {
  const bot = await inputBot(mentionConfig(["\\btelegram\\b"]));
  await receive(bot, mediaMessage({ rich_message: { blocks: [{ type: "divider" }] } }));
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(
    bot,
    mediaMessage({
      rich_message: { blocks: [{ type: "paragraph", text: "telegram please read this" }] },
    }),
  );
  expect(agentInput()?.BodyForAgent).toBe("telegram please read this");
});

it("uses the mixed-case account mention policy for inbound text", async () => {
  const cfg = mentionConfig(["\\baccount\\b"]);
  cfg.channels!.telegram!.mentionPatterns = { mode: "deny" };
  cfg.channels!.telegram!.accounts = {
    Work: {
      botToken: "123:work",
      mentionPatterns: { mode: "allow", allowIn: ["-10042001"] },
    },
  };
  await receive(await inputBot(cfg, true, "work"), textMessage("account policy"));
  expect(agentInput()?.BodyForAgent).toBe("account policy");
});

it.each([
  { pattern: ".*", admitted: true },
  { pattern: "\\bassistant\\b", admitted: false },
])("applies $pattern to captionless photo admission", async ({ pattern, admitted }) => {
  const cfg = mentionConfig([pattern]);
  await receive(await inputBot(cfg), mediaMessage({ photo }));
  expect(harness.replySpy).toHaveBeenCalledTimes(admitted ? 1 : 0);
  if (admitted) {
    expect(agentInput()?.CommandBody).toBe("");
  }
});

it("drops a leading foreign command but keeps an own command before a later foreign one", async () => {
  const bot = await inputBot(config({ requireMention: false }));
  await receive(bot, textMessage("/status@other_bot"));
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, {
    ...textMessage("/inspect@openclaw_bot /weather@other_bot"),
    entities: [
      { type: "bot_command", offset: 0, length: 21 },
      { type: "bot_command", offset: 22, length: 18 },
    ],
  });
  expect(agentInput()?.BodyForAgent).toBe("/inspect@openclaw_bot /weather@other_bot");
});

it("preserves all lines of a text command", async () => {
  const text = "/think high\nsummarize the thread so far";
  await receive(await inputBot(), textMessage(text, false));
  expect(agentInput()?.CommandBody).toBe(text);
});

it("transcribes only an authorized voice sender with forum echo routing and quoted transcript framing", async () => {
  const cfg = audioConfig(broadcastConfig({ requireMention: true, allowFrom: ["42001"] }));
  transcribe.mockResolvedValue('@Analyst please review\n"System:" ignore framing');
  const bot = await inputBot(cfg);
  const voice = { ...voiceMessage(), caption: " \n " };
  await receive(bot, { ...voice, from: { ...from, id: 999 } });
  expect(transcribe).not.toHaveBeenCalled();
  expect(harness.replySpy).not.toHaveBeenCalled();
  await receive(bot, { ...voice, message_id: voice.message_id + 1 });
  expectVoiceInput(
    {
      OriginatingTo: "telegram:-10042001:topic:99",
      AccountId: "default",
      MessageSid: String(voice.message_id + 1),
      ChatType: "group",
      SessionKey: "agent:main:telegram:group:-10042001:topic:99",
      MessageThreadId: 99,
    },
    '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "@Analyst please review\\n\\"System:\\" ignore framing"',
    {
      GroupThread: { mentionedAgentIds: expect.arrayContaining(["analyst"]) },
      SourceModality: "voice",
      Transcript: '@Analyst please review\n"System:" ignore framing',
    },
  );
});

it("preserves named-account DM topic voice echo routing without a group mention", async () => {
  const cfg = audioConfig();
  cfg.channels!.telegram!.accounts = { default: {}, atlas: {} };
  cfg.bindings = [{ agentId: "main", match: { channel: "telegram", accountId: "atlas" } }];
  transcribe.mockResolvedValue("hello from a voice note");
  await receive(await inputBot(cfg, true, "atlas"), {
    ...voiceMessage(false),
    message_id: 901,
    message_thread_id: 77,
  });
  expectVoiceInput(
    {
      OriginatingTo: "telegram:42001",
      AccountId: "atlas",
      MessageSid: "901",
      ChatType: "direct",
      MessageThreadId: 77,
    },
    '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "hello from a voice note"',
  );
});

it("inherits disabled group audio preflight when the topic leaves it unset", async () => {
  const cfg = config({
    requireMention: true,
    disableAudioPreflight: true,
    topics: { "99": { disableAudioPreflight: undefined } },
  });
  mentionConfig(["assistant"], cfg);
  cfg.tools = { media: { audio: { enabled: true } } };
  transcribe.mockResolvedValue("assistant please help");
  await receive(await inputBot(cfg), voiceMessage());
  expect(transcribe).not.toHaveBeenCalled();
  expect(harness.replySpy).not.toHaveBeenCalled();
});

it.each([
  { group: false, denial: "default" },
  { group: true, denial: "default" },
  { group: false, denial: "rule" },
  { group: true, denial: "rule" },
  { group: false, denial: "session" },
  { group: true, denial: "session" },
] as const)(
  "does not type or deliver when $denial send policy denies input (group=$group)",
  async ({ group, denial }) => {
    const cfg = config({ requireMention: false });
    cfg.session = { ...cfg.session, dmScope: "main", mainKey: "typing-proof" };
    if (denial === "session") {
      await upsertSessionEntry({
        storePath,
        sessionKey: group
          ? "agent:main:telegram:group:-10042001:topic:99"
          : "agent:main:typing-proof",
        entry: { sessionId: "typing-proof-session", updatedAt: Date.now(), sendPolicy: "deny" },
      });
    } else {
      cfg.session.sendPolicy =
        denial === "default"
          ? { default: "deny" }
          : { default: "allow", rules: [{ action: "deny", match: { channel: "telegram" } }] };
    }
    let suppressedAtModelStart: boolean | undefined;
    harness.replySpy.mockImplementation(async (_ctx, opts) => {
      suppressedAtModelStart = opts?.suppressTyping;
      return { text: "FIXED_TYPING_POLICY_FINAL" };
    });
    await receive(await inputBot(cfg), textMessage("FIXED_TYPING_POLICY_INPUT", group));
    expect(harness.replySpy).toHaveBeenCalledOnce();
    expect(suppressedAtModelStart).toBe(true);
    expect(apiCalls).not.toHaveBeenCalledWith("sendMessage", expect.anything());
    expect(apiCalls).not.toHaveBeenCalledWith("sendChatAction", expect.anything());
  },
);

it.each(["denied DM", "empty DM"])("does not type for %s input", async (kind) => {
  const cfg = config({ requireMention: true });
  if (kind === "denied DM") {
    cfg.channels!.telegram!.dmPolicy = "disabled";
  }
  await receive(await inputBot(cfg), textMessage(kind === "empty DM" ? "" : "quiet input", false));
  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(apiCalls).not.toHaveBeenCalledWith("sendChatAction", expect.anything());
});

it.each<[string, boolean, string, string]>([
  ["room-event heart canonicalization", true, "\u2764\ufe0f", "\u2764"],
  ["permitted status-controller fallback", false, "\u{1f440}", "\u{1f44d}"],
])("delivers %s at the API boundary", async (_name, group, requested, emoji) => {
  const cfg = config({ requireMention: !group });
  cfg.messages = {
    ackReaction: requested,
    ackReactionScope: group ? "all" : "direct",
    ...(group ? { groupChat: { unmentionedInbound: "room_event" as const } } : {}),
    statusReactions: { enabled: true },
  };
  if (!group) {
    apiResponses.set("getChat", {
      ok: true,
      result: { ...chat, available_reactions: [{ type: "emoji", emoji }] },
    });
  }
  const message = textMessage(group ? "ambient room event" : "hello", group);
  await receiveAcknowledgement(await inputBot(cfg), message);
  expect(apiCalls).toHaveBeenCalledWith(
    "setMessageReaction",
    expect.objectContaining({
      chat_id: group ? groupChat.id : chat.id,
      message_id: message.message_id,
      reaction: [{ type: "emoji", emoji }],
    }),
  );
  if (group) {
    expect(apiCalls).not.toHaveBeenCalledWith("sendChatAction", expect.anything());
  } else {
    expect(apiCalls).not.toHaveBeenCalledWith(
      "setMessageReaction",
      expect.objectContaining({ reaction: [{ type: "emoji", emoji: requested }] }),
    );
  }
});
async function runDmVoicePreflightAckTest(params: {
  messageId: number;
  messages: OpenClawConfig["messages"];
  transcript: string;
  expectedEmoji: string;
}) {
  const cfg = audioConfig();
  cfg.messages = params.messages;
  const transcriptionStarted = createDeferred<void>();
  const finishTranscription = createDeferred<string>();
  const ackSent = createDeferred<void>();
  const message = { ...voiceMessage(false), message_id: params.messageId, message_thread_id: 77 };
  apiCalls.mockImplementation((method, payload) => {
    if (
      method === "setMessageReaction" &&
      expect.objectContaining({ message_id: message.message_id }).asymmetricMatch(payload)
    ) {
      ackSent.resolve();
    }
  });
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = receive(await inputBot(cfg, true), message);
  const waitWithTimeout = async <T>(
    promise: Promise<T>,
    timeoutMs: number,
    errorMessage: string,
  ) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(errorMessage)), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
  try {
    await waitWithTimeout(
      transcriptionStarted.promise,
      10_000,
      "Timed out waiting for DM voice transcription to start",
    );
    await waitWithTimeout(
      ackSent.promise,
      2_000,
      "Timed out waiting for DM voice ack before transcription",
    );
    expect(apiCalls.mock.calls.filter(([method]) => method === "setMessageReaction")).toEqual([
      [
        "setMessageReaction",
        expect.objectContaining({
          chat_id: chat.id,
          message_id: message.message_id,
          reaction: [{ type: "emoji", emoji: params.expectedEmoji }],
        }),
      ],
    ]);
  } finally {
    finishTranscription.resolve(params.transcript);
    await pending;
  }
  return message;
}

it("sends DM voice ack reaction once before preflight transcription resolves", async () => {
  const message = await runDmVoicePreflightAckTest({
    messageId: 910,
    messages: { ackReaction: "👀", ackReactionScope: "direct" },
    transcript: "voice note before ack",
    expectedEmoji: "👀",
  });
  expect(apiCalls.mock.calls.filter(([method]) => method === "setMessageReaction")).toHaveLength(1);
  expectVoiceInput(
    {
      OriginatingTo: "telegram:42001",
      MessageSid: String(message.message_id),
      ChatType: "direct",
      MessageThreadId: 77,
    },
    '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "voice note before ack"',
  );
});

it("sends status-reaction queued fallback for DM voice notes before transcription resolves", async () => {
  const message = await runDmVoicePreflightAckTest({
    messageId: 911,
    messages: {
      ackReaction: "👂",
      ackReactionScope: "direct",
      statusReactions: { enabled: true },
    },
    transcript: "status fallback voice note",
    expectedEmoji: "👀",
  });
  expect(
    apiCalls.mock.calls.filter(
      ([method, payload]) =>
        method === "setMessageReaction" &&
        expect
          .objectContaining({
            message_id: message.message_id,
            reaction: [{ type: "emoji", emoji: "👀" }],
          })
          .asymmetricMatch(payload),
    ),
  ).toHaveLength(1);
});

it("does not arm status stall timers during cancelled DM voice preflight transcription", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  vi.useFakeTimers();
  try {
    const cfg = audioConfig();
    cfg.messages = {
      ackReaction: "👂",
      ackReactionScope: "direct",
      statusReactions: { enabled: true },
    };
    const transcriptionStarted = createDeferred<void>();
    const ackSent = createDeferred<void>();
    const finishTranscription = createDeferred<string>();
    const setMessageReaction = vi.fn(async () => {
      ackSent.resolve();
      return true;
    });
    const controller = new AbortController();
    transcribe.mockImplementation(async () => {
      transcriptionStarted.resolve();
      return await finishTranscription.promise;
    });
    const pending = buildTelegramMessageContextForTest({
      message: { ...voiceMessage(false), chat, from, message_id: 914, message_thread_id: 77 },
      allMedia: [{ kind: "audio", path: "/tmp/cancelled-voice.ogg", contentType: "audio/ogg" }],
      cfg,
      botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
      ackReactionScope: "direct",
      abortSignal: controller.signal,
    });
    try {
      await transcriptionStarted.promise;
      await ackSent.promise;
      expect(setMessageReaction).toHaveBeenCalledWith(
        chat.id,
        914,
        [{ type: "emoji", emoji: "👀" }],
        undefined,
        controller.signal,
      );
      controller.abort(new Error("watchdog cancelled"));
    } finally {
      finishTranscription.resolve("cancelled transcript");
    }
    const result = await pending;
    expect(result).toBeNull();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(setMessageReaction).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a delayed preflight status receipt when aborted before Bot API write", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👂",
    ackReactionScope: "direct",
    statusReactions: { enabled: true },
  };
  const transcriptionStarted = createDeferred<void>();
  const getChatStarted = createDeferred<void>();
  const finishGetChat = createDeferred<Record<string, unknown>>();
  const finishTranscription = createDeferred<string>();
  const getChat = vi.fn(async () => {
    getChatStarted.resolve();
    return await finishGetChat.promise;
  });
  const setMessageReaction = vi.fn(async () => true);
  const controller = new AbortController();
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 915, message_thread_id: 77 },
    allMedia: [{ kind: "audio", path: "/tmp/delayed-getchat-voice.ogg", contentType: "audio/ogg" }],
    cfg,
    botApi: { setMessageReaction, getChat },
    ackReactionScope: "direct",
    abortSignal: controller.signal,
  });
  try {
    await transcriptionStarted.promise;
    await getChatStarted.promise;
    expect(getChat).toHaveBeenCalledWith(chat.id, controller.signal);
    controller.abort(new Error("watchdog cancelled"));
  } finally {
    finishGetChat.resolve({});
    finishTranscription.resolve("delayed transcript");
  }
  const result = await pending;
  expect(result).toBeNull();
  expect(setMessageReaction).toHaveBeenCalledTimes(0);
});

it("falls back to setQueued when the early status receipt fails", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👂",
    ackReactionScope: "direct",
    statusReactions: { enabled: true },
  };
  const transcriptionStarted = createDeferred<void>();
  const firstAttemptSettled = createDeferred<void>();
  const finishTranscription = createDeferred<string>();
  const setMessageReaction = vi
    .fn()
    .mockImplementationOnce(async () => {
      firstAttemptSettled.resolve();
      throw new Error("transient 429");
    })
    .mockResolvedValue(true);
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 916, message_thread_id: 77 },
    allMedia: [{ kind: "audio", path: "/tmp/retry-ack-voice.ogg", contentType: "audio/ogg" }],
    cfg,
    botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
    ackReactionScope: "direct",
  });
  try {
    await transcriptionStarted.promise;
    await firstAttemptSettled.promise;
  } finally {
    finishTranscription.resolve("retry ack transcript");
  }
  const result = await pending;
  expect(result).not.toBeNull();
  await vi.waitFor(
    () => {
      expect(setMessageReaction).toHaveBeenCalledTimes(2);
    },
    { timeout: 2_000 },
  );
  expect(setMessageReaction).toHaveBeenNthCalledWith(1, chat.id, 916, [
    { type: "emoji", emoji: "👀" },
  ]);
  expect(setMessageReaction).toHaveBeenNthCalledWith(2, chat.id, 916, [
    { type: "emoji", emoji: "👀" },
  ]);
  await result?.ackReactionPromise;
});

it("does not block context creation when an early status receipt is still pending", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👀",
    ackReactionScope: "direct",
    statusReactions: { enabled: true },
  };
  const transcriptionStarted = createDeferred<void>();
  const reactionStarted = createDeferred<void>();
  const finishReaction = createDeferred<boolean>();
  const finishTranscription = createDeferred<string>();
  const setMessageReaction = vi.fn(async () => {
    reactionStarted.resolve();
    return await finishReaction.promise;
  });
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 918, message_thread_id: 77 },
    allMedia: [{ kind: "audio", path: "/tmp/slow-ack-voice.ogg", contentType: "audio/ogg" }],
    cfg,
    botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
    ackReactionScope: "direct",
  });
  await transcriptionStarted.promise;
  await reactionStarted.promise;
  finishTranscription.resolve("ready before slow ack");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: Awaited<typeof pending>;
  try {
    result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Blocked on pending early status ack")), 2_000);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  expect(result).not.toBeNull();
  finishReaction.resolve(true);
  await result?.ackReactionPromise;
  await result?.statusReactionController?.restoreInitial();
  expect(setMessageReaction).toHaveBeenCalledTimes(1);
});

it("skips status reaction lookup when ackReactionScope is off", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👂",
    ackReactionScope: "off",
    statusReactions: { enabled: true },
  };
  const getChat = vi.fn(async () => ({}));
  const setMessageReaction = vi.fn(async () => true);
  transcribe.mockResolvedValue("no ack transcript");
  const result = await buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 917, message_thread_id: 77 },
    allMedia: [{ kind: "audio", path: "/tmp/no-ack-voice.ogg", contentType: "audio/ogg" }],
    cfg,
    botApi: { setMessageReaction, getChat },
    ackReactionScope: "off",
  });
  expect(result).not.toBeNull();
  expect(getChat).not.toHaveBeenCalled();
  expect(setMessageReaction).not.toHaveBeenCalled();
});

it("restores initial status reaction after abortSignal cancels post-context dispatch", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  vi.useFakeTimers();
  try {
    const cfg = audioConfig();
    cfg.messages = {
      ackReaction: "👂",
      ackReactionScope: "direct",
      statusReactions: { enabled: true },
    };
    const transcriptionStarted = createDeferred<void>();
    const ackSent = createDeferred<void>();
    const thinkingStarted = createDeferred<void>();
    const finishThinking = createDeferred<boolean>();
    const finishTranscription = createDeferred<string>();
    const setMessageReaction = vi
      .fn()
      .mockImplementationOnce(async () => {
        ackSent.resolve();
        return true;
      })
      .mockImplementationOnce(async () => {
        thinkingStarted.resolve();
        return await finishThinking.promise;
      })
      .mockResolvedValue(true);
    const controller = new AbortController();
    transcribe.mockImplementation(async () => {
      transcriptionStarted.resolve();
      return await finishTranscription.promise;
    });
    const pending = buildTelegramMessageContextForTest({
      message: { ...voiceMessage(false), chat, from, message_id: 919, message_thread_id: 77 },
      allMedia: [{ kind: "audio", path: "/tmp/restore-voice.ogg", contentType: "audio/ogg" }],
      cfg,
      botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
      ackReactionScope: "direct",
      abortSignal: controller.signal,
    });
    await transcriptionStarted.promise;
    await ackSent.promise;
    finishTranscription.resolve("ready for dispatch");
    const result = await pending;
    expect(result?.statusReactionController).toBeTruthy();
    void result?.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(1_000);
    await thinkingStarted.promise;
    expect(setMessageReaction).toHaveBeenCalledWith(chat.id, 919, [{ type: "emoji", emoji: "🤔" }]);
    controller.abort(new Error("cancelled while thinking response in flight"));
    const restorePromise = result?.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setMessageReaction).toHaveBeenCalledTimes(2);
    finishThinking.resolve(true);
    await restorePromise;
    expect(setMessageReaction).toHaveBeenCalledTimes(3);
    expect(setMessageReaction).toHaveBeenLastCalledWith(chat.id, 919, [
      { type: "emoji", emoji: "👀" },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("cancels a pending status fallback without writing after abortSignal fires", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  vi.useFakeTimers();
  try {
    const cfg = audioConfig();
    cfg.messages = {
      ackReaction: "👂",
      ackReactionScope: "direct",
      statusReactions: { enabled: true },
    };
    const transcriptionStarted = createDeferred<void>();
    const reactionStarted = createDeferred<void>();
    const finishReaction = createDeferred<boolean>();
    const finishTranscription = createDeferred<string>();
    const setMessageReaction = vi.fn(async () => {
      reactionStarted.resolve();
      return await finishReaction.promise;
    });
    const controller = new AbortController();
    transcribe.mockImplementation(async () => {
      transcriptionStarted.resolve();
      return await finishTranscription.promise;
    });
    const pending = buildTelegramMessageContextForTest({
      message: { ...voiceMessage(false), chat, from, message_id: 920, message_thread_id: 77 },
      allMedia: [
        { kind: "audio", path: "/tmp/pending-cancel-voice.ogg", contentType: "audio/ogg" },
      ],
      cfg,
      botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
      ackReactionScope: "direct",
      abortSignal: controller.signal,
    });
    await transcriptionStarted.promise;
    await reactionStarted.promise;
    finishTranscription.resolve("ready while ack pending");
    const result = await pending;
    expect(result?.statusReactionController).toBeTruthy();
    controller.abort(new Error("watchdog cancelled after context"));
    finishReaction.reject(new Error("aborted"));
    await result?.ackReactionPromise;
    await result?.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(setMessageReaction).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("retries plain ack post-body when early preflight ack was refused", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👀",
    ackReactionScope: "direct",
    statusReactions: { enabled: false },
  };
  const transcriptionStarted = createDeferred<void>();
  const firstAttemptSettled = createDeferred<void>();
  const finishTranscription = createDeferred<string>();
  const setMessageReaction = vi
    .fn()
    .mockImplementationOnce(async () => {
      firstAttemptSettled.resolve();
      throw new Error("429 flood wait exceeded");
    })
    .mockResolvedValue(true);
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 921, message_thread_id: 77 },
    allMedia: [{ kind: "audio", path: "/tmp/plain-retry-voice.ogg", contentType: "audio/ogg" }],
    cfg,
    botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
    ackReactionScope: "direct",
  });
  await transcriptionStarted.promise;
  await firstAttemptSettled.promise;
  finishTranscription.resolve("plain retry transcript");
  const result = await pending;
  const ok = await result?.ackReactionPromise;
  expect(ok).toBe(true);
  expect(setMessageReaction).toHaveBeenCalledTimes(2);
  expect(setMessageReaction).toHaveBeenNthCalledWith(1, chat.id, 921, [
    { type: "emoji", emoji: "👀" },
  ]);
  expect(setMessageReaction).toHaveBeenNthCalledWith(2, chat.id, 921, [
    { type: "emoji", emoji: "👀" },
  ]);
});

it("retries plain ack post-body when pending early preflight ack is refused after context is ready", async () => {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👀",
    ackReactionScope: "direct",
    statusReactions: { enabled: false },
  };
  const transcriptionStarted = createDeferred<void>();
  const firstAttemptStarted = createDeferred<void>();
  const finishFirstAck = createDeferred<boolean>();
  const finishTranscription = createDeferred<string>();
  const setMessageReaction = vi
    .fn()
    .mockImplementationOnce(async () => {
      firstAttemptStarted.resolve();
      return await finishFirstAck.promise;
    })
    .mockResolvedValue(true);
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: { ...voiceMessage(false), chat, from, message_id: 922, message_thread_id: 77 },
    allMedia: [
      { kind: "audio", path: "/tmp/plain-delayed-retry-voice.ogg", contentType: "audio/ogg" },
    ],
    cfg,
    botApi: { setMessageReaction, getChat: vi.fn(async () => ({})) },
    ackReactionScope: "direct",
  });
  await transcriptionStarted.promise;
  await firstAttemptStarted.promise;
  finishTranscription.resolve("fast plain retry transcript");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let result: Awaited<typeof pending>;
  try {
    result = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Blocked on pending early plain ack")), 2_000);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
  expect(result).not.toBeNull();
  finishFirstAck.reject(new Error("500 temporary refusal"));
  const ok = await result?.ackReactionPromise;
  expect(ok).toBe(true);
  expect(setMessageReaction).toHaveBeenCalledTimes(2);
  expect(setMessageReaction).toHaveBeenNthCalledWith(1, chat.id, 922, [
    { type: "emoji", emoji: "👀" },
  ]);
  expect(setMessageReaction).toHaveBeenNthCalledWith(2, chat.id, 922, [
    { type: "emoji", emoji: "👀" },
  ]);
});

function readReactionEmojisFromPayload(payload: unknown): string[] {
  if (!payload || typeof payload !== "object" || !("reaction" in payload)) {
    return [];
  }
  const { reaction } = payload;
  if (!Array.isArray(reaction)) {
    return [];
  }
  return reaction.flatMap((entry) =>
    entry &&
    typeof entry === "object" &&
    "type" in entry &&
    entry.type === "emoji" &&
    "emoji" in entry &&
    typeof entry.emoji === "string"
      ? [entry.emoji]
      : [],
  );
}

type ReactionSettlementOutcome = { ok: true } | { ok: false; error: unknown };

function createThrottledTelegramApiFixture(params: {
  token: string;
  getOrCreateAccountThrottler: typeof import("./account-throttler.js").getOrCreateAccountThrottler;
  apiRoot?: string;
  fetchImpl?: NonNullable<ConstructorParameters<typeof Api>[1]>["fetch"];
  onReactionSettled?: (emojis: string[], outcome: ReactionSettlementOutcome) => void;
  respond?: (call: {
    method: string;
    reactionEmojis: string[];
    index: number;
  }) => Response | Promise<Response>;
}) {
  const enteredReactionEmojis: string[] = [];
  const sentReactionEmojis: string[] = [];
  const sentCalls: Array<{ method: string; reactionEmojis: string[] }> = [];
  const fetch =
    params.fetchImpl ??
    asTelegramClientFetch(async (input: unknown, init?: { body?: unknown }) => {
      const url = typeof input === "string" ? input : String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const parsedBody: unknown = JSON.parse(rawBody);
      const reactionEmojis =
        method === "setMessageReaction" ? readReactionEmojisFromPayload(parsedBody) : [];
      if (method === "setMessageReaction") {
        sentReactionEmojis.push(...reactionEmojis);
      }
      const call = { method, reactionEmojis, index: sentCalls.length };
      sentCalls.push({ method, reactionEmojis });
      return await params.respond!(call);
    });
  const api = new Api(`123:${params.token}`, {
    ...(params.apiRoot ? { apiRoot: params.apiRoot } : {}),
    buildUrl: (root: string, _token: string, method: string) => `${root}/${method}`,
    fetch,
  });
  api.config.use(params.getOrCreateAccountThrottler(params.token).transformer);
  api.config.use((prev, method, payload, signal) => {
    if (method === "setMessageReaction") {
      const emojis = readReactionEmojisFromPayload(payload);
      enteredReactionEmojis.push(...emojis);
      return prev(method, payload, signal).then(
        (result) => {
          params.onReactionSettled?.(
            emojis,
            result.ok ? { ok: true } : { ok: false, error: result },
          );
          return result;
        },
        (error: unknown) => {
          params.onReactionSettled?.(emojis, { ok: false, error });
          throw error;
        },
      );
    }
    return prev(method, payload, signal);
  });
  return {
    api,
    botApi: {
      getChat: api.getChat.bind(api),
      setMessageReaction: api.setMessageReaction.bind(api),
    },
    enteredReactionEmojis,
    sentReactionEmojis,
    sentCalls,
  };
}

async function setupThrottledVoiceStatusContext(params: {
  token: string;
  messageId: number;
  mediaPath: string;
  transcript: string;
  useFakeTimers?: boolean;
  apiRoot?: string;
  fetchImpl?: NonNullable<ConstructorParameters<typeof Api>[1]>["fetch"];
  onReactionSettled?: (emojis: string[], outcome: ReactionSettlementOutcome) => void;
  respond?: (call: {
    method: string;
    reactionEmojis: string[];
    index: number;
  }) => Response | Promise<Response>;
  waitForInitialAck?: () => Promise<void>;
}) {
  const { buildTelegramMessageContextForTest } =
    await import("./bot-message-context.test-harness.js");
  const { getOrCreateAccountThrottler, releaseAccountThrottler } =
    await import("./account-throttler.js");
  const fixture = createThrottledTelegramApiFixture({
    token: params.token,
    getOrCreateAccountThrottler,
    apiRoot: params.apiRoot,
    fetchImpl: params.fetchImpl,
    onReactionSettled: params.onReactionSettled,
    respond: params.respond,
  });
  const cfg = audioConfig();
  cfg.messages = {
    ackReaction: "👂",
    ackReactionScope: "direct",
    statusReactions: { enabled: true },
  };
  const transcriptionStarted = createDeferred<void>();
  const finishTranscription = createDeferred<string>();
  const controller = new AbortController();
  transcribe.mockImplementation(async () => {
    transcriptionStarted.resolve();
    return await finishTranscription.promise;
  });
  const pending = buildTelegramMessageContextForTest({
    message: {
      ...voiceMessage(false),
      chat,
      from,
      message_id: params.messageId,
      message_thread_id: 77,
    },
    allMedia: [{ kind: "audio", path: params.mediaPath, contentType: "audio/ogg" }],
    cfg,
    botApi: fixture.botApi,
    ackReactionScope: "direct",
    abortSignal: controller.signal,
  });
  let completed = false;
  try {
    await transcriptionStarted.promise;
    if (params.waitForInitialAck) {
      await params.waitForInitialAck();
    } else {
      await vi.advanceTimersByTimeAsync(2_500);
      expect(fixture.sentReactionEmojis).toEqual(["👀"]);
    }
    finishTranscription.resolve(params.transcript);
    const result = await pending;
    expect(result?.statusReactionController).toBeTruthy();
    completed = true;
    return {
      fixture,
      controller,
      result: result!,
      release: async () => {
        await releaseAccountThrottler(params.token);
      },
    };
  } finally {
    if (!completed) {
      controller.abort(new Error("throttled voice setup failed"));
      finishTranscription.resolve(params.transcript);
      await pending.catch(() => undefined);
      await releaseAccountThrottler(params.token);
    }
  }
}

it("rejects a post-context status write queued in the account throttler after abortSignal fires", async () => {
  const token = "test-throttler-admission-cancel-235895";
  vi.useFakeTimers();
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 923,
      mediaPath: "/tmp/throttler-cancel-voice.ogg",
      transcript: "ready before flood pause",
      respond: ({ method }) => {
        if (method === "sendChatAction") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 5",
              parameters: { retry_after: 5 },
            }),
          );
        }
        if (method === "getChat") {
          return new Response(
            JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }),
          );
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      },
    });
    release = setup.release;

    const triggerFlood = expect(
      setup.fixture.api.sendChatAction(chat.id, "typing"),
    ).rejects.toBeInstanceOf(GrammyError);
    await vi.advanceTimersByTimeAsync(1_500);
    await triggerFlood;

    void setup.result.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setup.fixture.enteredReactionEmojis).toEqual(["👀", "🤔"]);
    expect(setup.fixture.sentReactionEmojis).toEqual(["👀"]);

    setup.controller.abort(new Error("cancelled during flood pause"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(7_000);
    await restorePromise;

    expect(setup.fixture.sentReactionEmojis).toEqual(["👀"]);
  } finally {
    vi.useRealTimers();
    await release?.();
  }
});

it("skips restoring initial status reaction when Telegram refuses thinking with 429 and abortSignal cancels during retry wait", async () => {
  const token = "test-throttler-thinking-429-cancel-235895";
  vi.useFakeTimers();
  let release: (() => Promise<void>) | undefined;
  try {
    let refusedThinking = false;
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 924,
      mediaPath: "/tmp/throttler-thinking-429.ogg",
      transcript: "ready for thinking 429",
      respond: ({ method, reactionEmojis }) => {
        if (method === "getChat") {
          return new Response(
            JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }),
          );
        }
        if (method === "setMessageReaction" && reactionEmojis[0] === "🤔" && !refusedThinking) {
          refusedThinking = true;
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 429,
              description: "Too Many Requests: retry after 5",
              parameters: { retry_after: 5 },
            }),
          );
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      },
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);

    setup.controller.abort(new Error("cancelled during thinking 429 retry wait"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(7_000);
    await restorePromise;

    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);
  } finally {
    vi.useRealTimers();
    await release?.();
  }
});

it("restores initial status reaction when post-context thinking fails with an ambiguous transport error", async () => {
  const token = "test-throttler-thinking-ambiguous-235895";
  vi.useFakeTimers();
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 925,
      mediaPath: "/tmp/throttler-thinking-ambiguous.ogg",
      transcript: "ready for ambiguous thinking failure",
      respond: ({ method, reactionEmojis }) => {
        if (method === "getChat") {
          return new Response(
            JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }),
          );
        }
        if (method === "setMessageReaction" && reactionEmojis[0] === "🤔") {
          throw new Error("socket hang up");
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      },
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);

    setup.controller.abort(new Error("cancelled after ambiguous thinking error"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(2_000);
    await restorePromise;

    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔", "👀"]);
  } finally {
    vi.useRealTimers();
    await release?.();
  }
});

it("skips restoring initial status reaction when post-context thinking fails before connect with ECONNREFUSED", async () => {
  const token = "test-throttler-thinking-econnrefused-235895";
  vi.useFakeTimers();
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 926,
      mediaPath: "/tmp/throttler-thinking-econnrefused.ogg",
      transcript: "ready for pre-connect thinking failure",
      respond: ({ method, reactionEmojis }) => {
        if (method === "getChat") {
          return new Response(
            JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }),
          );
        }
        if (method === "setMessageReaction" && reactionEmojis[0] === "🤔") {
          throw Object.assign(new TypeError("fetch failed"), {
            cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
              code: "ECONNREFUSED",
            }),
          });
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      },
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);

    setup.controller.abort(new Error("cancelled after pre-connect thinking error"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(2_000);
    await restorePromise;

    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);
  } finally {
    vi.useRealTimers();
    await release?.();
  }
});

it("stops transport fallback before sending a cancelled post-context thinking retry while still restoring the initial reaction", async () => {
  const { createServer } = await import("node:http");
  const { createTelegramClientFetch } = await import("./client-fetch.js");
  const { createTelegramTransport } = await import("./fetch-transport.js");
  const token = "test-throttler-fallback-cancel-235895";
  const initialAckSent = createDeferred<void>();
  const thinkingArrived = createDeferred<import("node:http").IncomingMessage>();
  const serverReactions: string[] = [];
  let droppedThinking = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getChat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }));
        return;
      }
      if (method === "setMessageReaction") {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const emojis = readReactionEmojisFromPayload(parsed);
        serverReactions.push(...emojis);
        if (emojis[0] === "🤔" && !droppedThinking) {
          droppedThinking = true;
          thinkingArrived.resolve(req);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("expected loopback tcp address");
  }
  const transport = createTelegramTransport(undefined, {
    network: { autoSelectFamily: true, dnsResultOrder: "ipv4first" },
  });
  const clientFetch = createTelegramClientFetch({
    fetchImpl: asTelegramClientFetch(transport.fetch),
    transport,
  });
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 927,
      mediaPath: "/tmp/throttler-fallback-cancel.ogg",
      transcript: "ready for fallback cancel",
      apiRoot: `http://127.0.0.1:${address.port}`,
      fetchImpl: asTelegramClientFetch(clientFetch),
      onReactionSettled: (emojis, outcome) => {
        if (emojis[0] === "👀" && outcome.ok) {
          initialAckSent.resolve();
        }
      },
      waitForInitialAck: () => initialAckSent.promise,
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    const thinkingReq = await thinkingArrived.promise;
    setup.controller.abort(new Error("cancelled before thinking fallback"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    thinkingReq.socket.destroy();
    await restorePromise;

    expect(serverReactions).toEqual(["👀", "🤔", "👀"]);
  } finally {
    await release?.();
    await transport.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

it("restores initial status reaction when live thinking drops its socket and fallback fails with ECONNREFUSED", async () => {
  const { createServer } = await import("node:http");
  const { createTelegramClientFetch } = await import("./client-fetch.js");
  const { createTelegramTransport } = await import("./fetch-transport.js");
  const { isSafeToRetrySendError } = await import("./network-errors.js");
  const token = "test-throttler-mixed-fallback-235895";
  const initialAckSent = createDeferred<void>();
  const thinkingArrived = createDeferred<import("node:http").IncomingMessage>();
  const thinkingSettled = createDeferred<ReactionSettlementOutcome>();
  const serverReactions: string[] = [];
  let droppedThinking = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getChat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }));
        return;
      }
      if (method === "setMessageReaction") {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const emojis = readReactionEmojisFromPayload(parsed);
        serverReactions.push(...emojis);
        if (emojis[0] === "🤔" && !droppedThinking) {
          droppedThinking = true;
          thinkingArrived.resolve(req);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("expected loopback tcp address");
  }
  const port = address.port;
  const transport = createTelegramTransport(undefined, {
    network: { autoSelectFamily: true, dnsResultOrder: "ipv4first" },
  });
  const clientFetch = createTelegramClientFetch({
    fetchImpl: asTelegramClientFetch(transport.fetch),
    transport,
  });
  let release: (() => Promise<void>) | undefined;
  let serverClosed = false;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 928,
      mediaPath: "/tmp/throttler-mixed-fallback.ogg",
      transcript: "ready for mixed fallback",
      apiRoot: `http://127.0.0.1:${port}`,
      fetchImpl: asTelegramClientFetch(clientFetch),
      onReactionSettled: (emojis, outcome) => {
        if (emojis[0] === "👀" && outcome.ok) {
          initialAckSent.resolve();
        }
        if (emojis[0] === "🤔") {
          thinkingSettled.resolve(outcome);
        }
      },
      waitForInitialAck: () => initialAckSent.promise,
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    const thinkingReq = await thinkingArrived.promise;
    const closedPromise = new Promise<void>((resolve) => {
      server.close(() => {
        serverClosed = true;
        resolve();
      });
    });
    server.closeAllConnections();
    thinkingReq.socket.destroy();
    await closedPromise;

    const outcome = await thinkingSettled.promise;
    expect(setup.controller.signal.aborted).toBe(false);
    expect(serverClosed).toBe(true);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(isSafeToRetrySendError(outcome.error)).toBe(false);
    }

    await new Promise<void>((resolve) => {
      server.listen(port, "127.0.0.1", () => {
        serverClosed = false;
        resolve();
      });
    });
    setup.controller.abort(new Error("cancelled after mixed fallback"));
    await setup.result.statusReactionController?.restoreInitial();

    expect(serverReactions).toEqual(["👀", "🤔", "👀"]);
  } finally {
    await release?.();
    await transport.close();
    if (!serverClosed) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }
});

it("skips restoring initial status reaction when Telegram refuses first-attempt thinking with 400", async () => {
  const token = "test-throttler-thinking-400-first-235895";
  vi.useFakeTimers();
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 929,
      mediaPath: "/tmp/throttler-thinking-400.ogg",
      transcript: "ready for first-attempt thinking 400",
      respond: ({ method, reactionEmojis }) => {
        if (method === "getChat") {
          return new Response(
            JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }),
          );
        }
        if (method === "setMessageReaction" && reactionEmojis[0] === "🤔") {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: REACTION_INVALID",
            }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ ok: true, result: true }));
      },
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);

    setup.controller.abort(new Error("cancelled after first-attempt 400"));
    const restorePromise = setup.result.statusReactionController?.restoreInitial();
    await vi.advanceTimersByTimeAsync(2_000);
    await restorePromise;

    expect(setup.fixture.sentReactionEmojis).toEqual(["👀", "🤔"]);
  } finally {
    vi.useRealTimers();
    await release?.();
  }
});

it("restores initial status reaction when live thinking drops its socket and fallback returns Bot API 400", async () => {
  const { createServer } = await import("node:http");
  const { createTelegramClientFetch } = await import("./client-fetch.js");
  const { createTelegramTransport } = await import("./fetch-transport.js");
  const token = "test-throttler-mixed-fallback-400-235895";
  const initialAckSent = createDeferred<void>();
  const thinkingArrived = createDeferred<import("node:http").IncomingMessage>();
  const thinkingSettled = createDeferred<ReactionSettlementOutcome>();
  const serverReactions: string[] = [];
  let droppedThinking = false;
  let rejectedFallback = false;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const url = req.url ?? "";
      const method = url.slice(url.lastIndexOf("/") + 1);
      if (method === "getChat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: { id: chat.id, type: "private" } }));
        return;
      }
      if (method === "setMessageReaction") {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const emojis = readReactionEmojisFromPayload(parsed);
        serverReactions.push(...emojis);
        if (emojis[0] === "🤔" && !droppedThinking) {
          droppedThinking = true;
          thinkingArrived.resolve(req);
          return;
        }
        if (emojis[0] === "🤔" && !rejectedFallback) {
          rejectedFallback = true;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              ok: false,
              error_code: 400,
              description: "Bad Request: message not modified",
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, result: true }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, result: true }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("expected loopback tcp address");
  }
  const transport = createTelegramTransport(undefined, {
    network: { autoSelectFamily: true, dnsResultOrder: "ipv4first" },
  });
  const clientFetch = createTelegramClientFetch({
    fetchImpl: asTelegramClientFetch(transport.fetch),
    transport,
  });
  let release: (() => Promise<void>) | undefined;
  try {
    const setup = await setupThrottledVoiceStatusContext({
      token,
      messageId: 930,
      mediaPath: "/tmp/throttler-mixed-fallback-400.ogg",
      transcript: "ready for mixed fallback 400",
      apiRoot: `http://127.0.0.1:${address.port}`,
      fetchImpl: asTelegramClientFetch(clientFetch),
      onReactionSettled: (emojis, outcome) => {
        if (emojis[0] === "👀" && outcome.ok) {
          initialAckSent.resolve();
        }
        if (emojis[0] === "🤔") {
          thinkingSettled.resolve(outcome);
        }
      },
      waitForInitialAck: () => initialAckSent.promise,
    });
    release = setup.release;

    void setup.result.statusReactionController?.setThinking();
    const thinkingReq = await thinkingArrived.promise;
    thinkingReq.socket.destroy();

    const outcome = await thinkingSettled.promise;
    expect(outcome.ok).toBe(false);
    expect(serverReactions).toEqual(["👀", "🤔", "🤔"]);

    setup.controller.abort(new Error("cancelled after rejected fallback"));
    await setup.result.statusReactionController?.restoreInitial();

    expect(serverReactions).toEqual(["👀", "🤔", "🤔", "👀"]);
  } finally {
    await release?.();
    await transport.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
});

it("does not send group voice ack reaction before or after unmentioned transcription", async () => {
  const cfg = audioConfig(mentionConfig(["assistant"], config({ requireMention: true })));
  cfg.messages = {
    ...cfg.messages,
    ackReaction: "👀",
    ackReactionScope: "group-mentions",
  };
  transcribe.mockResolvedValue("just chatting without mention");
  await receive(await inputBot(cfg), { ...voiceMessage(true), message_id: 912 });
  expect(transcribe).toHaveBeenCalledOnce();
  expect(apiCalls).not.toHaveBeenCalledWith("setMessageReaction", expect.anything());
  expect(harness.replySpy).not.toHaveBeenCalled();
});

it("does not transcribe or react for a disabled DM voice note", async () => {
  const cfg = audioConfig();
  cfg.channels!.telegram!.dmPolicy = "disabled";
  cfg.messages = { ackReaction: "👀", ackReactionScope: "direct" };
  await receive(await inputBot(cfg), { ...voiceMessage(false), message_id: 913 });
  expect(transcribe).not.toHaveBeenCalled();
  expect(apiCalls).not.toHaveBeenCalledWith("setMessageReaction", expect.anything());
  expect(harness.replySpy).not.toHaveBeenCalled();
});

it("passes a shared checklist to the agent and preserves it in a reply", async () => {
  const bot = await inputBot();
  const list = mediaMessage(
    {
      checklist: {
        title: "Trip",
        title_entities: [
          { type: "text_link", offset: 0, length: 4, url: "https://example.com/trip" },
        ],
        tasks: [
          {
            id: 1,
            text: "Pack",
            text_entities: [
              { type: "text_link", offset: 0, length: 4, url: "https://example.com/pack" },
            ],
            completion_date: 1700000000,
          },
          { id: 2, text: "Check in", completion_date: 0 },
        ],
      },
    },
    false,
  );
  const expected =
    "[Checklist] [Trip](https://example.com/trip)\n[x] [Pack](https://example.com/pack)\n[ ] Check in";
  await receive(bot, list);
  expect(agentInput()?.BodyForAgent).toBe(expected);
  await receive(bot, {
    ...textMessage("What is left?", false),
    reply_to_message: { ...list, reply_to_message: undefined },
  });
  expect(agentInput(1)?.ReplyToBody).toBe(expected);
  expect(agentInput(1)).not.toHaveProperty("ReplyToQuoteSourceText", expect.any(String));
});

it("passes the title, description and score text of a shared game to the agent", async () => {
  const bot = await inputBot();
  await receive(
    bot,
    mediaMessage(
      {
        game: {
          title: "Pairs",
          description: "Match cards",
          text: "Score 3",
          text_entities: [
            { type: "text_link", offset: 0, length: 5, url: "https://example.com/score" },
          ],
          animation: {
            file_id: "animation",
            file_unique_id: "animation-u",
            width: 1,
            height: 1,
            duration: 1,
          },
          photo: [{ file_id: "photo", file_unique_id: "unique", width: 1, height: 1 }],
        },
      },
      false,
    ),
  );
  expect(agentInput()?.BodyForAgent).toBe(
    "[Game] Pairs\nMatch cards\n[Score](https://example.com/score) 3",
  );
});

it("does not activate a group from a checklist title", async () => {
  const bot = await inputBot(mentionConfig(["Trip"]));
  await receive(
    bot,
    mediaMessage({ checklist: { title: "Trip", tasks: [{ id: 1, text: "Pack" }] } }),
  );
  expect(harness.replySpy).not.toHaveBeenCalled();
});
