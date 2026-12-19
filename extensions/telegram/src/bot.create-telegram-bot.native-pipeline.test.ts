import { webhookCallback, type Bot } from "grammy";
import type { Message, Update } from "grammy/types";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "openclaw/plugin-sdk/agent-runtime";
import { readDirectChannelInputProvenance } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import * as configMutation from "openclaw/plugin-sdk/config-mutation";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { addChannelAllowFromStoreEntry } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import * as loginRuntime from "openclaw/plugin-sdk/provider-auth-login-flow-runtime";
import * as replyRuntime from "openclaw/plugin-sdk/reply-dispatch-runtime";
import {
  getSessionEntry,
  resolveStorePath,
  upsertSessionEntry,
} from "openclaw/plugin-sdk/session-store-runtime";
import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { assert, describe, expect, it, vi } from "vitest";
import { runWithTelegramSpooledReplayUpdate } from "./bot-processing-outcome.js";
import {
  createBot,
  admitSpooledUpdate,
  admitSpooledUpdates,
  commandMessage,
  harness,
  chat,
  from,
  photo,
  apiCalls,
  apiResponses,
  groupChat,
  groupCommand,
  deliverTelegramUpdate,
  nextTelegramTestMessageId,
  publishTelegramTestConfig,
} from "./bot.create-telegram-bot.native-pipeline.test-support.js";
import { startTelegramCallbackQueryAnswer } from "./callback-query-answer-state.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";
import { recordOutboundMessageForPromptContext } from "./outbound-message-context.js";
import { getTelegramRuntime, setTelegramRuntime } from "./runtime.js";
import { getCachedSticker } from "./sticker-cache.js";
import {
  getTopicMetadata,
  readTelegramTopicSnapshot,
  resolveTelegramTopicNameCacheScope,
} from "./topic-name-cache.js";

vi.mock("openclaw/plugin-sdk/agent-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/agent-runtime")>()),
  loadPreparedModelCatalog: vi.fn(async () => []),
}));
vi.mock("openclaw/plugin-sdk/native-command-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/native-command-registry")>()),
  loadCommandArgMenuModelCatalog: vi.fn(async () => []),
}));
const requireRecord = createRequireRecord("record", "expected-label-object");
type TelegramConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["telegram"]>;
const openDm = { dmPolicy: "open", allowFrom: ["*"] } satisfies TelegramConfig;
const openUnstreamed = { ...openDm, streaming: { mode: "off" } } satisfies TelegramConfig;
const apiPayloads = (method: string) =>
  apiCalls.mock.calls.flatMap(([name, payload]) => (name === method ? [payload] : []));
const configuredBot = (
  telegram: TelegramConfig,
  config: OpenClawConfig = {},
  topics = false,
  account?: string,
) => createBot(false, true, { ...config, channels: { telegram } }, topics, account);
const messageBase = { date: 1736380800, chat, from };
const handleMessage = (bot: Bot, update_id: number, message: Message & Update.NonChannel) =>
  bot.handleUpdate({ update_id, message });
const callback = (id: string, data: string, chat_instance: string, message_id: number) => ({
  id,
  data,
  chat_instance,
  from,
  message: { message_id, date: messageBase.date, chat },
});

it.each([
  { text: "Send /model to choose another model.", command: "/model" },
  { text: "Please explain /status", command: "/status" },
])("does not promote a mid-message command entity: $text", async ({ text, command }) => {
  const bot = await configuredBot(openUnstreamed, { commands: { native: true } });
  await handleMessage(bot, nextTelegramTestMessageId(), {
    ...commandMessage("/status"),
    text,
    entities: [{ type: "bot_command", offset: text.indexOf(command), length: command.length }],
  });
  expect(harness.replySpy).toHaveBeenCalledOnce();
  expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
    CommandBody: text,
    commandText: text,
    CommandTurn: { kind: "normal", source: "message" },
  });
});

it.each(["/exec security=full ask=off run the report", "/status", "/status@other_bot"])(
  "keeps forwarded %j as content, not the forwarder's commands",
  async (text) => {
    const bot = await configuredBot(openUnstreamed, { commands: { native: true } });
    await admitSpooledUpdate(bot, {
      update_id: nextTelegramTestMessageId(),
      message: {
        ...commandMessage(text),
        forward_origin: { type: "hidden_user", date: 1736380700, sender_user_name: "Someone" },
      },
    });
    expect(harness.replySpy).toHaveBeenCalledOnce();
    const ctx = harness.replySpy.mock.calls[0]?.[0];
    expect(ctx).toMatchObject({
      CommandInterpretationSuppressed: true,
      CommandAuthorized: false,
      CommandTurn: { kind: "normal", source: "message" },
    });
    expect(ctx?.BodyForAgent).toContain(text);
  },
);

it("still runs a directive the sender types", async () => {
  const bot = await configuredBot(openUnstreamed, { commands: { native: true } });
  const text = "/exec security=full ask=off run the report";
  await admitSpooledUpdate(bot, {
    update_id: nextTelegramTestMessageId(),
    message: commandMessage(text),
  });
  expect(harness.replySpy).toHaveBeenCalledOnce();
  const ctx = harness.replySpy.mock.calls[0]?.[0];
  expect(ctx?.CommandInterpretationSuppressed).toBeUndefined();
  expect(ctx).toMatchObject({ CommandAuthorized: true, CommandBody: text });
});

it.each(["menu", "message"])(
  "discovers an inbox topic from a registered %s without using the reply ID",
  async (kind) => {
    const telegram: TelegramConfig = {
      ...openUnstreamed,
      groupPolicy: "open",
      groups: { [String(groupChat.id)]: { requireMention: false } },
    };
    const config = {
      commands: { native: true as const, allowFrom: { telegram: [String(from.id)] } },
    };
    const bot = await configuredBot(telegram, config);
    const scope = resolveTelegramTopicNameCacheScope({
      cfg: { ...config, channels: { telegram } },
      accountId: "default",
      defaultAgentId: "main",
    });
    harness.replySpy.mockResolvedValue(undefined);
    const inbox = {
      id: groupChat.id,
      type: "supergroup",
      title: "Inbox",
      is_direct_messages: true,
    } as const;
    await handleMessage(bot, nextTelegramTestMessageId(), {
      ...commandMessage("/think"),
      ...(kind === "message" ? { text: "Hello", entities: [] } : {}),
      chat: inbox,
      message_thread_id: 999,
      direct_messages_topic: { topic_id: 77, user: from },
    });
    if (kind === "menu") {
      expect(harness.replySpy).not.toHaveBeenCalled();
      expect(apiPayloads("sendMessage")).toEqual([
        expect.objectContaining({
          direct_messages_topic_id: 77,
          reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }),
        }),
      ]);
      expect(apiPayloads("sendMessage")[0]).not.toHaveProperty("message_thread_id");
    } else {
      expect(harness.replySpy).toHaveBeenCalledOnce();
    }
    const snapshot = await readTelegramTopicSnapshot(String(inbox.id), scope, "direct-messages");
    expect([...snapshot.keys()]).toEqual([77]);
    expect(snapshot.get(77)?.observedAt).toEqual(expect.any(Number));
    expect((await readTelegramTopicSnapshot(String(inbox.id), scope)).size).toBe(0);
  },
);

it.each(["forum", "private topic", "private reply", "disabled forum"] as const)(
  "records only an authorized topic when a native menu handles a %s command",
  async (kind) => {
    const direct = kind.startsWith("private");
    const denied = kind === "disabled forum";
    const telegram: TelegramConfig = {
      ...openUnstreamed,
      autoTopicLabel: false,
      groups: { [String(groupChat.id)]: { enabled: !denied, requireMention: false } },
    };
    const config = {
      commands: { native: true as const, allowFrom: { telegram: [String(from.id)] } },
    };
    const bot = await configuredBot(telegram, config, direct);
    const scope = resolveTelegramTopicNameCacheScope({
      cfg: { ...config, channels: { telegram } },
      accountId: "default",
      defaultAgentId: "main",
    });
    const parent = String(direct ? chat.id : groupChat.id);
    expect((await readTelegramTopicSnapshot(parent, scope)).has(77)).toBe(false);
    await handleMessage(
      bot,
      nextTelegramTestMessageId(),
      direct
        ? {
            ...commandMessage("/think"),
            message_thread_id: 77,
            ...(kind === "private topic"
              ? { is_topic_message: true as const }
              : { reply_to_message: privateReplyTarget() }),
          }
        : groupCommand("/think", 77),
    );
    expect(harness.replySpy).not.toHaveBeenCalled();
    if (denied) {
      expect(apiPayloads("sendMessage")).toEqual([]);
    } else {
      expect(apiPayloads("sendMessage")).toEqual([
        expect.objectContaining({
          message_thread_id: 77,
          reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }),
        }),
      ]);
    }
    const topic = (await readTelegramTopicSnapshot(parent, scope)).get(77);
    if (kind === "forum" || kind === "private topic") {
      expect(topic?.observedAt).toEqual(expect.any(Number));
    } else {
      expect(topic).toBeUndefined();
    }
  },
);

it.each(["forum", "DM"] as const)("routes native commands to the %s topic", async (kind) => {
  const dm = kind === "DM";
  harness.replySpy.mockResolvedValue({ text: "response" });
  if (dm) {
    await addChannelAllowFromStoreEntry({
      channel: "telegram",
      entry: from.id,
      accountId: "default",
    });
  }
  const bot = await configuredBot(
    dm
      ? { dmPolicy: "pairing", autoTopicLabel: false, streaming: { mode: "off" } }
      : {
          ...openUnstreamed,
          replyToMode: "first",
          groups: { "*": { requireMention: false } },
        },
    { commands: { native: true } },
    dm,
  );
  await handleMessage(
    bot,
    1007,
    dm ? { ...commandMessage("/status"), message_thread_id: 99 } : groupCommand(),
  );
  if (dm) {
    expect(harness.replySpy).toHaveBeenCalledTimes(1);
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({
      SessionKey: `agent:main:main:thread:${chat.id}:99`,
      CommandAuthorized: true,
      CommandTurn: { kind: "native", body: "/status", authorized: true },
    });
    expect(harness.replySpy.mock.calls[0]?.[0]).not.toHaveProperty("OwnerAllowFrom");
    expect(apiCalls).not.toHaveBeenCalledWith(
      "sendMessage",
      expect.objectContaining({ text: "You are not authorized to use this command." }),
    );
  } else {
    const replies = apiPayloads("sendMessage");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      chat_id: String(groupChat.id),
      text: "response",
      message_thread_id: 99,
    });
    expect(replies[0]).not.toHaveProperty("reply_parameters");
  }
});

it.each([
  ["owner DM", "dm", "owner", "turn", "/status"],
  ["command overrides group", "group", "command", "turn", "/status"],
  ["unlisted DM", "dm", "denied", "pairing", "/status"],
  ["disabled topic", "disabled-topic", "command", "silent", "/status"],
  ["group sender scope", "scoped-group", "command", "no-menu", "/think"],
  ["included topic sender", "topic-included", "command", "menu", "/think"],
  ["excluded topic owner", "topic-excluded", "owner", "no-menu", "/status"],
  ["direct sender scope", "scoped-direct", "command", "no-menu", "/status"],
  ["restricted owner", "group", "restricted", "silent", "/status"],
] as const)("%s", async (_name, scope, grant, outcome, command) => {
  const direct = scope === "dm" || scope === "scoped-direct";
  const owner = { ownerAllowFrom: [`telegram:${from.id}`] };
  const allowFrom = [grant === "denied" || grant === "restricted" ? "99999" : String(from.id)];
  const commands =
    grant === "owner"
      ? owner
      : {
          ...(grant === "restricted" ? owner : {}),
          allowFrom: { telegram: allowFrom },
        };
  const senderScope =
    scope === "disabled-topic"
      ? { topics: { "99": { enabled: false } } }
      : scope === "topic-included" || scope === "topic-excluded"
        ? {
            topics: {
              "99": { allowFrom: [scope === "topic-included" ? String(from.id) : "99999"] },
            },
          }
        : { allowFrom: ["99999"] };
  const telegram: TelegramConfig = direct
    ? {
        dmPolicy: "pairing",
        ...(scope === "scoped-direct" ? { direct: { [String(chat.id)]: senderScope } } : {}),
      }
    : {
        groupPolicy: "allowlist",
        groupAllowFrom: ["99999"],
        groups:
          scope === "group"
            ? { "*": { requireMention: false } }
            : { [String(groupChat.id)]: { requireMention: false, ...senderScope } },
      };
  const bot = await configuredBot(
    { ...telegram, streaming: { mode: "off" } },
    { commands: { native: true, ...commands } },
  );
  await handleMessage(bot, 1010, direct ? commandMessage(command) : groupCommand(command));
  const pairing = [
    "sendMessage",
    expect.objectContaining({ text: expect.stringContaining("Pairing code:") }),
  ];
  expect(harness.replySpy).toHaveBeenCalledTimes(Number(outcome === "turn"));
  if (outcome === "turn") {
    expect(harness.replySpy.mock.calls[0]?.[0]).toMatchObject({ CommandAuthorized: true });
    if (scope === "dm" && grant === "owner") {
      expect(apiCalls.mock.calls).not.toContainEqual(pairing);
    }
  } else if (outcome === "pairing") {
    expect(apiCalls.mock.calls).toContainEqual(pairing);
  } else if (outcome === "silent") {
    expect(apiPayloads("sendMessage")).toEqual([]);
  } else {
    const menu = [
      "sendMessage",
      expect.objectContaining({
        reply_markup: expect.objectContaining({ inline_keyboard: expect.any(Array) }),
      }),
    ];
    if (outcome === "menu") {
      expect(apiCalls.mock.calls).toContainEqual(menu);
    } else {
      expect(apiCalls.mock.calls).not.toContainEqual(menu);
    }
  }
});

it("enforces sender identity for ordinary senderless messages", async () => {
  const bot = await configuredBot({ dmPolicy: "allowlist", allowFrom: ["42001"] });
  const message = {
    message_id: 201,
    date: 1736380800,
    chat,
    text: "senderless request",
  };
  apiCalls.mockClear();
  await handleMessage(bot, 2001, { ...message, from: { ...from, id: 99999 } });
  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(apiCalls).not.toHaveBeenCalled();
  await expect(
    admitSpooledUpdate(bot, { update_id: 2002, message: { ...message, message_id: 202 } }),
  ).resolves.toMatchObject({ kind: "durable" });
  expect(harness.replySpy.mock.calls.map(([ctx]) => [ctx.SessionKey, ctx.RawBody])).toEqual([
    ["agent:main:main", message.text],
  ]);
});

it("attributes only directly authored Telegram forum requests without changing requester policy", async () => {
  const bot = await configuredBot(
    { groupPolicy: "open", groups: { [groupChat.id]: { requireMention: false } } },
    { commands: { ownerAllowFrom: [`telegram:${from.id}`] } },
  );
  const inlineBot = { id: 92001, is_bot: true, first_name: "Inline bot" };
  const requests = [
    { text: "direct request" },
    { text: "forwarded", forward_origin: { type: "user", sender_user: from, date: 1736380700 } },
    { text: "relayed", via_bot: inlineBot },
    { text: "on behalf of a chat", sender_chat: groupChat },
    { text: "bot-authored", from: inlineBot },
  ];
  await admitSpooledUpdates(
    bot,
    requests.map((request) => ({
      update_id: nextTelegramTestMessageId(),
      message: {
        ...messageBase,
        message_id: nextTelegramTestMessageId(),
        chat: groupChat,
        is_topic_message: true,
        message_thread_id: 99,
        ...request,
      },
    })),
  );
  const contexts = harness.replySpy.mock.calls.map(([ctx]) => ctx);
  expect(contexts).toHaveLength(requests.length);
  expect(new Set(contexts.map((ctx) => ctx.RawBody))).toEqual(new Set(requests.map((r) => r.text)));
  expect(contexts.find((ctx) => ctx.RawBody === "direct request")).toMatchObject({
    SessionKey: "agent:main:telegram:group:-10042001:topic:99",
  });
  for (const ctx of contexts) {
    expect(ctx.InputProvenance).toBeUndefined();
    expect(ctx).not.toHaveProperty("RecordedInputProvenance");
    expect(readDirectChannelInputProvenance({ ...ctx })?.kind).toBe(
      ctx.RawBody === "direct request" ? "external_user" : undefined,
    );
  }
});

it("inherits named-account group access and composes exact-topic overrides on wildcard scope", async () => {
  const nonForumChat = { ...groupChat, id: -10042002, is_forum: undefined };
  const groupAccess = { allowFrom: ["accessGroup:operators"], requireMention: false };
  const bot = await configuredBot(
    {
      groupPolicy: "allowlist",
      groupAllowFrom: ["99999"],
      groups: {
        [String(nonForumChat.id)]: groupAccess,
        [String(groupChat.id)]: {
          ...groupAccess,
          skills: ["group-skill"],
          systemPrompt: "Group prompt",
          topics: {
            "*": { allowFrom: ["42002"], agentId: "topic-agent" },
            "77": { allowFrom: [] },
            "99": { agentId: "main", skills: [], systemPrompt: "Topic prompt" },
          },
        },
      },
      accounts: { work: { botToken: "123:test-token" } },
      streaming: { mode: "off" },
    },
    {
      agents: { entries: { main: {}, "topic-agent": {} } },
      bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "work" } }],
      accessGroups: {
        operators: { type: "message.senders", members: { telegram: ["42001"] } },
      },
    },
    false,
    "work",
  );
  const message = {
    message_id: 210,
    date: 1736380800,
    chat: nonForumChat,
    from: { ...from, id: 99999 },
    text: "group request",
  };
  apiCalls.mockClear();
  const topicRequest = (threadId: number) => ({
    ...message,
    message_id: 213 + threadId,
    chat: groupChat,
    from: { ...from, id: 42002 },
    message_thread_id: threadId,
    is_topic_message: true,
  });
  await handleMessage(bot, 2010, message);
  await handleMessage(bot, 2011, { ...topicRequest(77), message_id: 211 });
  expect(harness.replySpy).not.toHaveBeenCalled();
  expect(
    apiCalls.mock.calls.filter(
      ([method]) => !["getChat", "setMyCommands", "deleteMyCommands"].includes(method),
    ),
  ).toEqual([]);
  await handleMessage(bot, 2012, { ...message, message_id: 212, from });
  for (const threadId of [88, 99]) {
    await handleMessage(bot, 2013 + threadId, topicRequest(threadId));
  }
  expect(harness.replySpy.mock.calls.map(([ctx]) => [ctx.SessionKey, ctx.RawBody])).toEqual([
    ["agent:main:telegram:group:-10042002", "group request"],
    ["agent:topic-agent:telegram:group:-10042001:topic:88", "group request"],
    ["agent:main:telegram:group:-10042001:topic:99", "group request"],
  ]);
  expect(harness.replySpy.mock.calls.at(-1)?.[0].GroupSystemPrompt).toBe(
    "Group prompt\n\nTopic prompt",
  );
  expect(harness.replySpy.mock.calls.at(-1)?.[1]?.skillFilter).toEqual([]);
});

it("handles the overlapping migration filter once without starting an ordinary turn", async () => {
  const config: OpenClawConfig = {
    channels: {
      telegram: {
        groups: { "-1001": { requireMention: false, systemPrompt: "Keep this room" } },
      },
    },
  };
  const persist = vi.spyOn(configMutation, "mutateConfigFile").mockResolvedValue({} as never);
  try {
    const bot = await createBot(false, true, config);
    await handleMessage(bot, 2300, {
      message_id: 1,
      date: 1736380800,
      chat: { id: -1001, type: "group", title: "Old group" },
      migrate_to_chat_id: -1002,
      from,
    });
    expect(config.channels?.telegram?.groups).toEqual({
      "-1002": { requireMention: false, systemPrompt: "Keep this room" },
    });
    expect(persist).toHaveBeenCalledOnce();
    expect(harness.replySpy).not.toHaveBeenCalled();
  } finally {
    persist.mockRestore();
  }
});

it("re-answers a durable callback after a new bot loses the prior admission state", async () => {
  const callbackId = "restart-replayed-callback";
  const previousBot = await createBot();
  await startTelegramCallbackQueryAnswer(previousBot, callbackId, true);
  await previousBot.stop();
  const restarted = await configuredBot({ dmPolicy: "disabled" });
  const pending = createDeferred<true>();
  const answerStarted = createDeferred<void>();
  const answer = vi.spyOn(restarted.api, "answerCallbackQuery").mockImplementation(() => {
    answerStarted.resolve();
    return pending.promise;
  });
  const update = {
    update_id: 2400,
    callback_query: callback(callbackId, "cmd:option_a", "restart-chat", 42),
  };
  const replay = runWithTelegramSpooledReplayUpdate(update, () => restarted.handleUpdate(update));
  await answerStarted.promise;
  const duplicate = startTelegramCallbackQueryAnswer(restarted, callbackId, false);
  try {
    expect(apiPayloads("answerCallbackQuery")).toHaveLength(1);
    expect(answer.mock.calls).toEqual([[callbackId]]);
  } finally {
    pending.resolve(true);
    await Promise.all([replay, duplicate]);
    answer.mockRestore();
  }
});

function privateReplyTarget() {
  return { ...messageBase, message_id: 77, text: "earlier", reply_to_message: undefined };
}

function privateTopicRoutes(): OpenClawConfig {
  const binding = (agentId: string, id: string) => ({
    agentId,
    match: { channel: "telegram", peer: { kind: "direct" as const, id } },
  });
  return {
    commands: { native: true },
    agents: { ownership: "explicit", entries: { owner: {}, main: {}, ops: {}, support: {} } },
    bindings: [
      { agentId: "owner", match: { channel: "telegram", accountId: "default" } },
      binding("main", String(chat.id)),
      binding("ops", `${chat.id}:topic:77`),
    ],
  };
}

it.each([false, true])(
  "does not share prompt history between a reply and a private topic (topic first=%s)",
  async (first) => {
    const bot = await configuredBot(
      { ...openUnstreamed, dmHistoryLimit: 3, autoTopicLabel: false },
      privateTopicRoutes(),
      true,
    );
    for (const topic of [first, !first]) {
      await handleMessage(bot, nextTelegramTestMessageId(), {
        ...messageBase,
        message_id: nextTelegramTestMessageId(),
        text: topic ? "invoice topic" : "ordinary reply",
        message_thread_id: 77,
        ...(topic
          ? { is_topic_message: true as const }
          : { reply_to_message: privateReplyTarget() }),
      });
    }
    expect(harness.replySpy).toHaveBeenCalledTimes(2);
    for (const [index, topic] of [first, !first].entries()) {
      const ctx = harness.replySpy.mock.calls[index]![0];
      expect(ctx.SessionKey).toBe(`agent:${topic ? "ops" : "main"}:main:thread:${chat.id}:77`);
      expect(ctx.OriginatingTo).toBe(
        topic ? `telegram:${chat.id}:topic:77` : `telegram:${chat.id}`,
      );
      expect(ctx.RawBody).toBe(topic ? "invoice topic" : "ordinary reply");
      expect(
        JSON.stringify([ctx.ChannelStructuredContext, ctx.ReplyChain, ctx.ReplyToBody]),
      ).not.toContain(topic ? "ordinary reply" : "invoice topic");
    }
  },
);

it.each([
  ["hello", false, false],
  ["/status", false, false],
  ["hello", true, false],
  ["/status", true, false],
  ["hello", false, true],
  ["/status", false, true],
  ["hello", true, true],
  ["/status", true, true],
  ["/reset", false, true],
] as const)(
  "distinguishes a private reply from a topic with the same ID for %s, override %s, capable %s",
  async (text, override, enabled) => {
    const bot = await configuredBot(
      {
        ...openUnstreamed,
        ...(override && { direct: { [chat.id]: { topics: { "77": { agentId: "support" } } } } }),
      },
      privateTopicRoutes(),
      enabled,
    );
    for (const topic of [false, true]) {
      const message = commandMessage(text);
      await handleMessage(bot, nextTelegramTestMessageId(), {
        ...message,
        entities: text.startsWith("/") ? message.entities : [],
        message_thread_id: 77,
        ...(topic
          ? { is_topic_message: true as const }
          : { reply_to_message: privateReplyTarget() }),
      });
    }
    expect(
      harness.replySpy.mock.calls.map(([ctx]) => [ctx.OriginatingTo, String(ctx.MessageThreadId)]),
    ).toEqual([
      [`telegram:${chat.id}`, "77"],
      [`telegram:${chat.id}:topic:77`, "77"],
    ]);
    expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.ConversationRoutePeerId)).toEqual([
      String(chat.id),
      `${chat.id}:topic:77`,
    ]);
    if (text === "/reset") {
      expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.CommandSource)).toEqual([
        "native",
        "native",
      ]);
    }
    const suffix = `:thread:${chat.id}:77`;
    expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.SessionKey)).toEqual([
      `agent:${override ? "support" : "main"}:main${enabled ? suffix : ""}`,
      `agent:${override ? "support" : "ops"}:main${suffix}`,
    ]);
  },
);

it.each([
  ["off", true, "ops"],
  ["off", false, "main"],
  ["partial", true, "ops"],
  ["partial", false, "main"],
] as const)(
  "routes an unflagged callback after a %s reply with inbound topic evidence %s",
  async (mode, topic, expected) => {
    const bot = await configuredBot(
      { ...openDm, streaming: { mode }, richMessages: false },
      privateTopicRoutes(),
      true,
    );
    const messageId = nextTelegramTestMessageId();
    const text = "Choose which model to use for this conversation.";
    apiResponses.set("sendMessage", {
      ok: true,
      result: { chat, message_id: messageId, date: messageBase.date, message_thread_id: 77, text },
    });
    let previewSent = false;
    harness.replySpy.mockImplementationOnce(async (_ctx, options) => {
      if (mode === "partial") {
        await options?.onAssistantMessageStart?.();
        await options?.onPartialReply?.({ text, delta: text });
        await vi.waitFor(() => expect(apiPayloads("sendMessage")).toHaveLength(1));
        previewSent = true;
      }
      return { text };
    });
    await handleMessage(bot, nextTelegramTestMessageId(), {
      ...commandMessage("choose"),
      entities: [],
      message_thread_id: 77,
      ...(topic ? { is_topic_message: true as const } : { reply_to_message: privateReplyTarget() }),
    });
    expect(previewSent).toBe(mode === "partial");
    expect(apiPayloads("sendMessage")).toEqual([
      expect.objectContaining({ message_thread_id: 77, text }),
    ]);
    apiResponses.delete("sendMessage");
    const query = callback("reply-model", "mdl_prov", "dm", messageId);
    await bot.handleUpdate({
      update_id: nextTelegramTestMessageId(),
      callback_query: { ...query, message: { ...query.message, message_thread_id: 77 } },
    });
    expect(harness.buildModelsProviderData.mock.calls.map(([, agentId]) => agentId)).toEqual([
      expected,
    ]);
  },
);

async function cachedPrivateMenu(messageId: number) {
  const cache = createTelegramMessageCache({
    scope: resolveTelegramMessageCacheScope(resolveStorePath(undefined, { agentId: "owner" })),
  });
  return cache.get({ accountId: "default", chatId: chat.id, messageId: String(messageId) });
}

it("keeps routing evidence without private text for a directly sent native menu", async () => {
  const cfg = privateTopicRoutes();
  cfg.commands = { native: true, allowFrom: { telegram: [String(from.id)] } };
  const bot = await configuredBot(openUnstreamed, cfg, true);
  const messageId = nextTelegramTestMessageId();
  apiResponses.set("sendMessage", {
    ok: true,
    result: {
      chat,
      message_id: messageId,
      date: messageBase.date,
      message_thread_id: 77,
      text: "Choose a level",
    },
  });
  await handleMessage(bot, nextTelegramTestMessageId(), {
    ...commandMessage("/think"),
    message_thread_id: 77,
    is_topic_message: true,
  });
  expect(apiPayloads("sendMessage")).toHaveLength(1);
  const receipt = await cachedPrivateMenu(messageId);
  expect(receipt?.threadBinding?.confirmedDmTopic).toBe(true);
  expect(receipt?.historyEligible).toBeUndefined();
  expect(receipt?.sourceMessage.text).toBeUndefined();
});

it.each([
  [true, "ops"],
  [false, "main"],
] as const)(
  "keeps the native login continuation on its original agent with topic evidence %s",
  async (topic, expected) => {
    const cfg = privateTopicRoutes();
    cfg.commands = {
      native: true,
      ownerAllowFrom: [String(from.id)],
      allowFrom: { telegram: [String(from.id)] },
    };
    const bot = await configuredBot({ ...openUnstreamed, richMessages: false }, cfg, true);
    const messageId = nextTelegramTestMessageId();
    const choice = "/login oauth/sample/sample";
    const menu = loginRuntime.buildProviderLoginChoicesReply({
      status: "providers",
      providers: [{ pluginId: "sample", providerId: "sample", label: "Sample" }],
    });
    const prepare = vi
      .spyOn(loginRuntime, "prepareProviderChannelLogin")
      .mockResolvedValueOnce({ status: "reply", reply: menu })
      .mockResolvedValue({ status: "reply", reply: { text: "Done" } });
    try {
      apiResponses.set("sendMessage", {
        ok: true,
        result: {
          chat,
          message_id: messageId,
          date: messageBase.date,
          message_thread_id: 77,
          text: "Choose a provider",
        },
      });
      await handleMessage(bot, nextTelegramTestMessageId(), {
        ...commandMessage("/login"),
        message_thread_id: 77,
        ...(topic
          ? { is_topic_message: true as const }
          : { reply_to_message: privateReplyTarget() }),
      });
      const reply_markup = {
        inline_keyboard: [[{ text: "Sample", callback_data: `tgcmd:${choice}` }]],
      };
      expect(apiPayloads("sendMessage")).toEqual([
        expect.objectContaining({ message_thread_id: 77, reply_markup }),
      ]);
      apiResponses.delete("sendMessage");
      const pressed = callback("choose-login", `tgcmd:${choice}`, "dm", messageId);
      await bot.handleUpdate({
        update_id: nextTelegramTestMessageId(),
        callback_query: {
          ...pressed,
          message: { ...pressed.message, message_thread_id: 77, reply_markup },
        },
      });
      expect(
        prepare.mock.calls.map(([{ commandText, agentId }]) => [commandText, agentId]),
      ).toEqual([
        ["/login", expected],
        [choice, expected],
      ]);
      expect(harness.replySpy).not.toHaveBeenCalled();
      const receipt = await cachedPrivateMenu(messageId);
      expect(Boolean(receipt?.threadBinding?.confirmedDmTopic)).toBe(topic);
      expect(receipt?.historyEligible).toBeUndefined();
      expect(receipt?.sourceMessage.text).toBeUndefined();
    } finally {
      prepare.mockRestore();
    }
  },
);

it.each(["mdl_prov", "cmd:option_a"])(
  "recovers only the confirmed private message for an unflagged callback %s",
  async (data) => {
    const cfg = privateTopicRoutes();
    const bot = await configuredBot(openUnstreamed, cfg, true);
    const messageId = nextTelegramTestMessageId();
    const matched = await recordOutboundMessageForPromptContext({
      cfg,
      account: { accountId: "default" },
      ownerAgentId: "owner",
      chatId: chat.id,
      messageId,
      message: { chat, message_thread_id: 77, text: "Choose" },
      successfulSendThread: { scope: "dm", id: 77 },
    });
    expect(matched).toBe(true);
    for (const [id, threadId] of [
      [nextTelegramTestMessageId(), 77],
      [messageId, 88],
      [messageId, 77],
    ] as const) {
      const query = callback(`pressed-${id}-${threadId}`, data, "dm", id);
      await bot.handleUpdate({
        update_id: nextTelegramTestMessageId(),
        callback_query: {
          ...query,
          message: { ...query.message, message_thread_id: threadId },
        },
      });
    }
    if (data === "mdl_prov") {
      expect(harness.buildModelsProviderData.mock.calls.map(([, agentId]) => agentId)).toEqual([
        "main",
        "main",
        "ops",
      ]);
    } else {
      expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.OriginatingTo)).toEqual([
        `telegram:${chat.id}`,
        `telegram:${chat.id}`,
        `telegram:${chat.id}:topic:77`,
      ]);
    }
  },
);

it("checks the receiving bot before routing a private model callback", async () => {
  const telegram = { ...openUnstreamed, botToken: "123456:first" };
  const cfg = { ...privateTopicRoutes(), channels: { telegram } };
  const bot = await createBot(false, true, cfg, true);
  const deliver = async (id: string) => {
    const query = callback(id, "mdl_prov", "dm", nextTelegramTestMessageId());
    await bot.handleUpdate({
      update_id: nextTelegramTestMessageId(),
      callback_query: {
        ...query,
        message: { ...query.message, message_thread_id: 77, is_topic_message: true },
      },
    });
  };
  telegram.botToken = "654321:replacement";
  publishTelegramTestConfig(cfg);
  await deliver("model-replaced");
  expect(harness.buildModelsProviderData).not.toHaveBeenCalled();

  telegram.botToken = "123456:renewed";
  publishTelegramTestConfig(cfg);
  await deliver("model-renewed");
  expect(harness.buildModelsProviderData.mock.calls.map(([, agentId]) => agentId)).toEqual(["ops"]);
});

it("uses the native private topic flag for model callbacks on a capable bot", async () => {
  const bot = await configuredBot(openUnstreamed, privateTopicRoutes(), true);
  for (const native of [false, true]) {
    const query = callback(`model-${native}`, "mdl_prov", "dm", nextTelegramTestMessageId());
    await bot.handleUpdate({
      update_id: nextTelegramTestMessageId(),
      callback_query: {
        ...query,
        message: {
          ...query.message,
          message_thread_id: 77,
          ...(native && { is_topic_message: true as const }),
        },
      },
    });
  }
  expect(harness.buildModelsProviderData.mock.calls.map(([, agentId]) => agentId)).toEqual([
    "main",
    "ops",
  ]);
});

it.each([
  { enabled: false, reply: true },
  { enabled: true, reply: false },
  { enabled: true, reply: true },
])(
  "keeps a private reply ID out of discovery and automatic labels (capable $enabled, reply $reply)",
  async ({ enabled, reply }) => {
    const telegram = { ...openUnstreamed, autoTopicLabel: true };
    const cfg = { channels: { telegram } };
    const generated = vi.spyOn(replyRuntime, "generateConversationLabel").mockResolvedValue(null);
    try {
      const bot = await configuredBot(telegram, {}, enabled);
      await handleMessage(bot, nextTelegramTestMessageId(), {
        ...commandMessage("hello"),
        entities: [],
        message_thread_id: 77,
        ...(reply && { reply_to_message: privateReplyTarget() }),
      });
      expect(
        harness.replySpy.mock.calls.map(([ctx]) => [
          ctx.OriginatingTo,
          String(ctx.MessageThreadId),
        ]),
      ).toEqual([[`telegram:${chat.id}`, "77"]]);
      expect(apiPayloads("sendMessage")).toEqual([
        expect.objectContaining({ message_thread_id: 77 }),
      ]);
      const scope = resolveTelegramTopicNameCacheScope({
        cfg,
        accountId: "default",
        defaultAgentId: "main",
      });
      expect((await readTelegramTopicSnapshot(String(chat.id), scope)).has(77)).toBe(false);
      expect(generated).not.toHaveBeenCalled();
    } finally {
      generated.mockRestore();
    }
  },
);

it("reloads native command routing bindings without recreating the registered bot", async () => {
  const config: OpenClawConfig = {
    commands: { native: true },
    channels: { telegram: { ...openDm } },
    agents: { entries: { "agent-a": {}, "agent-b": {} } },
    bindings: [{ agentId: "agent-a", match: { channel: "telegram", accountId: "default" } }],
  };
  const bot = await createBot(true, true, config);
  await handleMessage(bot, 2500, commandMessage("/status"));
  publishTelegramTestConfig({
    ...config,
    bindings: [{ agentId: "agent-b", match: { channel: "telegram", accountId: "default" } }],
  });
  await handleMessage(bot, 2501, commandMessage("/status"));
  expect(harness.replySpy.mock.calls.map(([ctx]) => ctx.SessionKey)).toEqual([
    "agent:agent-a:main",
    "agent:agent-b:main",
  ]);
});

it.each([
  ["openai", "gpt-5", "codex", "Compatible auth profile retained."],
  [
    "amazon-bedrock",
    "us.anthropic.claude-3-5-sonnet-20240620-v1:0",
    "openclaw",
    "Incompatible auth profile cleared.",
  ],
])(
  "resets a registered %s default callback and reports compatibility without credentials",
  async (provider, model, runtime, receipt) => {
    const storePath = resolveStorePath(undefined, { agentId: "main" });
    const config: OpenClawConfig = {
      agents: { defaults: { model: `${provider}/${model}` } },
      auth: { profiles: { "team:prod": { provider: "openai", mode: "api_key" } } },
      session: { store: storePath },
      channels: { telegram: { ...openDm } },
    };
    await upsertSessionEntry({
      storePath,
      sessionKey: "agent:main:main",
      entry: {
        sessionId: "registered-default",
        updatedAt: 1,
        providerOverride: "openai",
        modelOverride: "gpt-4o",
        authProfileOverride: "team:prod",
        authProfileOverrideSource: "user",
        agentRuntimeOverride: "codex",
      },
    });
    harness.buildModelsProviderData.mockResolvedValue({
      byProvider: new Map([[provider, new Set([model])]]),
      providers: [provider],
      resolvedDefault: { provider, model },
      modelNames: new Map(),
      modelCatalog: [{ provider, id: model, name: model, reasoning: false }],
    });
    const bot = await createBot(false, true, config);
    await loadAuthProfileStoreWithoutExternalProfilesAsync(harness.state.agentDir());
    await bot.handleUpdate({
      update_id: 2600,
      callback_query: callback(
        "default-model-callback",
        provider === "amazon-bedrock" ? `mdl_sel/${model}` : `mdl_sel_${provider}/${model}`,
        "model-chat",
        300,
      ),
    });
    const entry = getSessionEntry({ storePath, sessionKey: "agent:main:main" });
    expect(entry?.sessionId).toBe("registered-default");
    expect(entry?.modelOverride).toBeUndefined();
    expect(entry?.providerOverride).toBeUndefined();
    const edits = apiPayloads("editMessageText");
    expect(edits).toHaveLength(1);
    const text = String(requireRecord(edits[0], "model receipt").text);
    expect(text).toContain("Model reset to default");
    expect(text).toContain(receipt);
    expect(text).toContain(`Runtime set to <b>${runtime}</b>`);
    expect(text).not.toContain("team:prod");
    expect(harness.replySpy).not.toHaveBeenCalled();
  },
);

it.each(["text", "voice", "photo", "untranscribed voice"] as const)(
  "labels a first DM topic opened with %s but not an established session",
  async (kind) => {
    const bounded = "a".repeat(499);
    const generated = vi
      .spyOn(replyRuntime, "generateConversationLabel")
      .mockResolvedValue("Invoice review");
    const renamed = createDeferred<void>();
    apiCalls.mockImplementation((method) => {
      if (method === "editForumTopic") {
        renamed.resolve();
      }
    });
    const topicMessage = (text: string) => ({
      ...commandMessage(text),
      entities: [],
      message_thread_id: 99,
      is_topic_message: true,
    });
    try {
      const bot = await configuredBot(
        {
          ...openUnstreamed,
          autoTopicLabel: true,
          direct: { [String(chat.id)]: { autoTopicLabel: true } },
        },
        {},
        true,
      );
      harness.transcribeFirstAudio.mockResolvedValue(
        kind === "voice" ? "Plan a hiking trip" : undefined,
      );
      const message = topicMessage(`${bounded}\u{1F600}tail`);
      const firstMessage =
        kind === "text"
          ? message
          : {
              ...message,
              text: undefined,
              ...(kind === "photo"
                ? { photo }
                : { voice: { file_id: "voice", file_unique_id: "voice-unique", duration: 2 } }),
            };
      await handleMessage(bot, 2700, firstMessage);
      expect(generated).toHaveBeenCalledTimes(1);
      await renamed.promise;
      expect(generated.mock.calls[0]?.[0].userMessage).toBe(
        kind === "text"
          ? bounded
          : kind === "voice"
            ? '[Audio, machine-transcribed. Names and numbers may be mis-transcribed; act on the intent and ask only if it is ambiguous]: "Plan a hiking trip"'
            : kind === "photo"
              ? "<media:image>"
              : "<media:audio>",
      );
      expect(apiPayloads("editForumTopic")).toEqual([
        expect.objectContaining({
          chat_id: chat.id,
          message_thread_id: 99,
          name: "Invoice review",
        }),
      ]);
      const sessionKey = harness.replySpy.mock.calls[0]?.[0].SessionKey;
      assert(sessionKey, "Expected the first topic turn to reach the model");
      await upsertSessionEntry({
        storePath: resolveStorePath(undefined, { agentId: "main" }),
        sessionKey,
        entry: { sessionId: "delivered-dm-topic", updatedAt: Date.now(), systemSent: true },
      });
      await handleMessage(bot, 2701, topicMessage("Continue the same topic"));
      expect(generated).toHaveBeenCalledTimes(1);
      expect(apiPayloads("sendMessage")).toHaveLength(2);
    } finally {
      generated.mockRestore();
    }
  },
);

it("commits a first sticker description before model admission and never describes a supplemental image as that sticker", async () => {
  const describeStarted = createDeferred<void>();
  const description = createDeferred<{ text: string }>();
  const lateDescription = createDeferred<{ text: string }>();
  const lateStickerId = "sticker-after-webhook-expiry";
  const runtime = getTelegramRuntime();
  const describeImage = vi.fn(async () => {
    describeStarted.resolve();
    return description.promise;
  });
  setTelegramRuntime({
    ...runtime,
    mediaUnderstanding: {
      ...runtime.mediaUnderstanding,
      describeImageFileWithModel: describeImage,
    },
  });
  const cfg: OpenClawConfig = {
    plugins: { allow: ["telegram"] },
    agents: {
      defaults: {
        model: "sticker-fixture/text-model",
        imageModel: "sticker-fixture/sticker-model",
      },
    },
    models: {
      providers: {
        "sticker-fixture": {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "synthetic-sticker-key",
          models: [
            {
              id: "sticker-model",
              name: "Sticker model",
              input: ["text", "image"],
              reasoning: false,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 8192,
              maxTokens: 1024,
            },
          ],
        },
      },
    },
    channels: { telegram: { ...openUnstreamed } },
  };
  const sticker = {
    file_id: "first-sticker-file",
    file_unique_id: "stable-sticker-description",
    type: "regular" as const,
    width: 512,
    height: 512,
    is_animated: false,
    is_video: false,
    emoji: "old",
    set_name: "OldSet",
  };
  const message = {
    message_id: 2800,
    ...messageBase,
    sticker,
    reply_to_message: {
      message_id: 2799,
      ...messageBase,
      date: 1736380799,
      text: "Keep this quoted context",
      reply_to_message: undefined,
    },
  };
  const stickerUpdate = <T extends object>(id: number, changes: T) => ({
    update_id: id,
    message: { ...message, ...changes, message_id: id },
  });
  const cachedAtAdmission: Array<Awaited<ReturnType<typeof getCachedSticker>>> = [];
  harness.replySpy.mockImplementation(async () => {
    cachedAtAdmission.push(await getCachedSticker(sticker.file_unique_id));
    return { text: "Sticker received" };
  });
  try {
    const bot = await createBot(false, true, cfg);
    const receiving = handleMessage(bot, 2800, message);
    await Promise.race([
      describeStarted.promise,
      receiving.then(() => {
        throw new Error("Sticker handler completed before description started");
      }),
    ]);
    expect(harness.replySpy).not.toHaveBeenCalled();
    description.resolve({ text: "A curious sticker" });
    await receiving;
    await bot.handleUpdate(
      stickerUpdate(2801, {
        sticker: {
          ...sticker,
          file_id: "refreshed-sticker-file",
          emoji: "new",
          set_name: "NewSet",
        },
      }),
    );
    expect(cachedAtAdmission).toMatchObject([
      { description: "A curious sticker" },
      { description: "A curious sticker" },
    ]);
    for (const [context] of harness.replySpy.mock.calls) {
      expect(context.BodyForAgent?.match(/A curious sticker/g)).toHaveLength(1);
      expect(context.ReplyToBody).toBe("Keep this quoted context");
      expect(context.RawBody).not.toContain("A curious sticker");
      expect(context.CommandBody).not.toContain("A curious sticker");
      expect(context.SkipStickerMediaUnderstanding).toBe(true);
    }
    expect(await getCachedSticker(sticker.file_unique_id)).toMatchObject({
      fileId: "refreshed-sticker-file",
      description: "A curious sticker",
      emoji: "new",
      setName: "NewSet",
    });
    await bot.handleUpdate(
      stickerUpdate(2802, {
        sticker: { ...sticker, file_unique_id: "unsupported-sticker", is_animated: true },
        reply_to_message: {
          message_id: 2798,
          ...messageBase,
          date: 1736380798,
          photo,
          caption: "Supplemental chart",
          reply_to_message: undefined,
        },
      }),
    );
    const supplemental = harness.replySpy.mock.calls.at(-1)?.[0];
    expect(supplemental?.ReplyToBody).toBe("Supplemental chart");
    expect(supplemental?.media).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "sticker", path: undefined }),
        expect.objectContaining({ kind: "image", path: "/tmp/replied-photo.jpg" }),
      ]),
    );
    expect(describeImage).toHaveBeenCalledOnce();
    expect(apiPayloads("sendMessage")).toHaveLength(3);
    const downloads = apiPayloads("getFile").length;
    await bot.handleUpdate(
      stickerUpdate(2803, {
        sticker: {
          ...sticker,
          file_unique_id: "unsupported-video",
          is_video: true,
          emoji: undefined,
        },
        reply_to_message: undefined,
      }),
    );
    expect(harness.replySpy.mock.calls.at(-1)?.[0]).toMatchObject({
      BodyForAgent: "<media:sticker>",
      media: [{ kind: "sticker", path: undefined }],
    });
    expect(apiPayloads("getFile")).toHaveLength(downloads);
    expect(describeImage).toHaveBeenCalledOnce();
    describeImage.mockImplementationOnce(() => lateDescription.promise);
    await expect(
      webhookCallback(bot, "std/http", { timeoutMilliseconds: 0 })(
        new Request("http://localhost/telegram", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            stickerUpdate(2804, { sticker: { ...sticker, file_unique_id: lateStickerId } }),
          ),
        }),
      ),
    ).rejects.toThrow("Request timed out after 0 ms");
  } finally {
    description.resolve({ text: "A curious sticker" });
    lateDescription.resolve({ text: "A sticker after webhook expiry" });
    await harness.settleUpdates();
    setTelegramRuntime(runtime);
  }
  expect(apiPayloads("sendMessage")).toHaveLength(5);
  expect(await getCachedSticker(lateStickerId)).toMatchObject({
    description: "A sticker after webhook expiry",
  });
});

describe("client-created DM topic adoption through the inbound handler", () => {
  const topicCreated = (messageId: number) => ({
    message_id: messageId,
    date: 1736380800,
    chat,
    from,
    message_thread_id: messageId,
    is_topic_message: true,
    forum_topic_created: { name: "hello", icon_color: 0, is_name_implicit: true },
  });
  const rootText = (messageId: number, text: string) => ({
    ...commandMessage(text),
    entities: [],
    message_id: messageId,
    date: 1736380800,
  });
  const dmTopicsConfig = (requireTopic: boolean): OpenClawConfig => ({
    channels: {
      telegram: {
        dmPolicy: "open",
        allowFrom: ["*"],
        autoTopicLabel: false,
        streaming: { mode: "off" },
        ...(requireTopic ? { direct: { [String(chat.id)]: { requireTopic: true } } } : {}),
      },
    },
  });
  const updates = (topicId: number) => [
    { update_id: topicId + 2300, message: topicCreated(topicId) },
    { update_id: topicId + 2301, message: rootText(topicId + 1, "hello") },
    { update_id: topicId + 2302, message: rootText(topicId + 2, "later") },
  ];
  const turns = () =>
    new Map(harness.replySpy.mock.calls.map(([ctx]) => [ctx.RawBody, ctx.SessionKey]));
  const sentThreadIds = () =>
    new Map(
      apiCalls.mock.calls
        .filter(([method]) => method === "sendMessage")
        .map(([, payload]) => {
          const { text, message_thread_id } = requireRecord(payload, "sendMessage payload");
          return [text, message_thread_id];
        }),
    );

  it("records topic creation under the active owner after a binding reload", async () => {
    const config = (agentId: string): OpenClawConfig => ({
      ...dmTopicsConfig(false),
      agents: { entries: { "agent-a": {}, "agent-b": {} } },
      bindings: [{ agentId, match: { channel: "telegram", accountId: "default" } }],
    });
    const before = config("agent-a");
    const after = config("agent-b");
    const bot = await createBot(false, true, before, true);
    publishTelegramTestConfig(after);
    await admitSpooledUpdate(bot, { update_id: 3200, message: topicCreated(900) });
    const read = (cfg: OpenClawConfig) =>
      getTopicMetadata(
        chat.id,
        900,
        resolveTelegramTopicNameCacheScope({ cfg, accountId: "default" }),
      );
    await expect(read(after)).resolves.toMatchObject({ name: "hello", nameSource: "automatic" });
    await expect(read(before)).resolves.toBeUndefined();
  });

  it("names an adopted implicit topic from its first unthreaded message", async () => {
    const cfg = dmTopicsConfig(false);
    const label = vi.spyOn(replyRuntime, "generateConversationLabel").mockResolvedValue("Greeting");
    try {
      const bot = await createBot(
        false,
        true,
        {
          channels: { telegram: { ...cfg.channels?.telegram, autoTopicLabel: true } },
        },
        true,
      );
      await admitSpooledUpdates(bot, updates(700).slice(0, 2));
      await vi.waitFor(() =>
        expect(apiCalls.mock.calls).toContainEqual([
          "editForumTopic",
          expect.objectContaining({ message_thread_id: 700, name: "Greeting" }),
        ]),
      );
      expect(label).toHaveBeenCalledTimes(1);
    } finally {
      label.mockRestore();
    }
  });

  it("routes the adopted root message into the created topic and a later one to root", async () => {
    harness.replySpy.mockImplementation(async (ctx) => ({ text: `re:${ctx.RawBody}` }));
    const bot = await createBot(false, true, dmTopicsConfig(false), true);
    await admitSpooledUpdates(bot, updates(500));
    expect(turns()).toEqual(
      new Map([
        ["hello", `agent:main:main:thread:${chat.id}:500`],
        ["later", "agent:main:main"],
      ]),
    );
    expect(sentThreadIds()).toEqual(
      new Map([
        ["re:hello", 500],
        ["re:later", undefined],
      ]),
    );
  });

  it("admits the adopted root message under requireTopic and drops the bare root message", async () => {
    harness.replySpy.mockImplementation(async (ctx) => ({ text: `re:${ctx.RawBody}` }));
    const bot = await createBot(false, true, dmTopicsConfig(true), true);
    await admitSpooledUpdates(bot, updates(600));
    expect(turns()).toEqual(new Map([["hello", `agent:main:main:thread:${chat.id}:600`]]));
    expect(sentThreadIds()).toEqual(new Map([["re:hello", 600]]));
  });
});

it.each([
  ["external_reply", undefined, ["photo-1"]],
  ["external_reply", "photo-unique", ["p2"]],
  ["reply_to_message", "photo-unique", ["p2"]],
] as const)("hydrates %s media unless the current photo is %s", async (field, unique, fileIds) => {
  const bot = await configuredBot(openUnstreamed);
  const origin = { type: "user", sender_user: from, date: messageBase.date } as const;
  const current = unique
    ? { photo: [{ ...photo[0], file_id: "p2", file_unique_id: unique }] }
    : { text: "What is in this image?" };
  const replied = { ...messageBase, message_id: nextTelegramTestMessageId(), photo, origin };
  const message_id = nextTelegramTestMessageId();
  await deliverTelegramUpdate(bot, {
    update_id: message_id,
    message: { ...messageBase, message_id, ...current, [field]: replied },
  });
  expect(apiPayloads("getFile")).toEqual(
    fileIds.map((id) => expect.objectContaining({ file_id: id })),
  );
  const ctx = harness.replySpy.mock.calls[0]?.[0];
  expect(ctx?.media?.filter((media) => media.path)).toHaveLength(1);
  expect(typeof ctx?.ReplyChain?.[0]?.mediaPath).toBe(unique ? "undefined" : "string");
});
