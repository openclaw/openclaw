import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discordPlugin } from "../extensions/discord/api.js";
import { slackPlugin } from "../extensions/slack/api.js";
import {
  buildTelegramRoutingTarget,
  normalizeTelegramMessagingTarget,
  resolveTelegramGroupRequireMention,
  telegramPlugin,
} from "../extensions/telegram/api.js";
import { whatsappPlugin } from "../extensions/whatsapp/api.js";
import { prepareReadyReply } from "../src/auto-reply/reply/get-reply-run-context.test-support.js";
import {
  buildGroupIntro,
  defaultGroupActivation,
  resolveGroupRequireMention,
} from "../src/auto-reply/reply/groups.js";
import { finalizeInboundContext } from "../src/auto-reply/reply/inbound-context.js";
import {
  prepareReplyConversation,
  resolveConversationSystemPrompt,
  selectSystemPromptConversation,
} from "../src/auto-reply/reply/prompt-session-context.js";
import { deriveSessionMetaPatch } from "../src/config/sessions/metadata.js";
import type { SessionEntry } from "../src/config/sessions/types.js";
import { makeCronJob } from "../src/cron/delivery.test-helpers.js";
import { resolveCronSourceDeliveryPlan } from "../src/cron/isolated-agent/source-delivery-plan.js";
import { TEST_SCHEDULED_TURN } from "../src/cron/scheduled-occurrence.test-support.js";
import { telegramMessagingForTest } from "../src/infra/outbound/targets.test-helpers.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../src/plugins/runtime.js";
import { createTestRegistry } from "../src/test-utils/channel-plugins.js";
import { normalizeSessionDeliveryState } from "../src/utils/delivery-context.shared.js";
import { heartbeatRunnerTelegramPlugin } from "./helpers/infra/heartbeat-runner-channel-plugins.js";

const stored: SessionEntry = {
  sessionId: "conversation",
  updatedAt: 1,
  chatType: "channel",
  groupId: "C123",
  subject: "Operations",
  groupChannel: "#ops",
  space: "workspace",
  groupActivation: "always",
  delivery: normalizeSessionDeliveryState({
    context: { channel: "slack", to: "C123", accountId: "work", threadId: "42" },
    origin: { provider: "slack", surface: "slack", chatType: "channel" },
  }),
};

describe("prepared reply conversation", () => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
  });
  afterEach(() => {
    resetPluginRuntimeStateForTest();
  });
  it.each([
    { name: "matching topic", topic: 77, account: "work", mention: false, inherits: true },
    { name: "different topic", topic: 88, account: "work", mention: true, inherits: false },
    { name: "different account", topic: 77, account: "personal", mention: true, inherits: false },
  ])(
    "preserves Telegram's native topic policy for $name",
    ({ topic, account, mention, inherits }) => {
      const target = (id: number) =>
        normalizeTelegramMessagingTarget(buildTelegramRoutingTarget(-1001, { scope: "forum", id }));
      const entry: SessionEntry = {
        ...stored,
        chatType: "group",
        groupId: "-1001:topic:77",
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to: target(77), accountId: "work", threadId: 77 },
        }),
      };
      const conversation = prepareReplyConversation({
        ctx: {
          InternalTurnSource: "exec",
          OriginatingChannel: "telegram",
          OriginatingTo: target(topic),
          AccountId: account,
          MessageThreadId: topic,
          ChatType: "group",
        },
        sessionEntry: entry,
      });
      expect(conversation.fields.OriginatingTo).toBe(`telegram:-1001:topic:${topic}`);
      expect(conversation.group.groupId).toBe(`-1001:topic:${topic}`);
      expect(
        resolveTelegramGroupRequireMention({
          ...conversation.group,
          cfg: {
            channels: {
              telegram: {
                groups: { "*": { requireMention: true } },
                accounts: {
                  work: {
                    groups: {
                      "-1001": {
                        requireMention: true,
                        topics: { "77": { requireMention: false } },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      ).toBe(mention);
      expect(
        buildGroupIntro({ activation: conversation.activation, defaultActivation: "mention" }),
      ).toContain(inherits ? "Activation: always-on" : "Activation: trigger-only");
    },
  );

  it.each([
    {
      name: "split topic 88",
      topic: 88,
      parentMention: false,
      topicMention: true,
      storedTopic: 77,
      storedGroupId: "-1001:topic:77",
      liveRoute: true,
      inherits: false,
      sessionActivation: "always" as const,
    },
    {
      name: "General topic 1",
      topic: 1,
      parentMention: true,
      topicMention: false,
      storedTopic: 77,
      storedGroupId: "-1001:topic:77",
      liveRoute: true,
      inherits: false,
      sessionActivation: "always" as const,
    },
    {
      name: "matched bare topic 88",
      topic: 88,
      parentMention: false,
      topicMention: true,
      storedTopic: 88,
      storedGroupId: "-1001",
      liveRoute: true,
      inherits: true,
      sessionActivation: undefined,
    },
    {
      name: "inherited bare General topic 1",
      topic: 1,
      parentMention: true,
      topicMention: false,
      storedTopic: 1,
      storedGroupId: "-1001",
      liveRoute: false,
      inherits: true,
      sessionActivation: undefined,
    },
    {
      name: "inherited encoded topic with activation override",
      topic: 77,
      parentMention: false,
      topicMention: true,
      storedTopic: 77,
      storedGroupId: "-1001:topic:77",
      liveRoute: false,
      inherits: true,
      sessionActivation: "always" as const,
    },
  ])(
    "resolves Telegram topic policy from separate route metadata for $name",
    async ({
      topic,
      parentMention,
      topicMention,
      storedTopic,
      storedGroupId,
      liveRoute,
      inherits,
      sessionActivation,
    }) => {
      const originatingTo = normalizeTelegramMessagingTarget(
        buildTelegramRoutingTarget(-1001, topic === 1 ? { scope: "forum", id: topic } : undefined),
      );
      expect(originatingTo).toBe("telegram:-1001");
      const persistedTo = buildTelegramRoutingTarget(-1001, { scope: "forum", id: storedTopic });
      const cfg = {
        channels: {
          telegram: {
            accounts: {
              work: {
                groups: {
                  "-1001": {
                    requireMention: parentMention,
                    topics: { [String(topic)]: { requireMention: topicMention } },
                  },
                },
              },
            },
          },
        },
      };
      expect(resolveTelegramGroupRequireMention({ cfg, accountId: "work", groupId: "-1001" })).toBe(
        parentMention,
      );
      expect(
        resolveTelegramGroupRequireMention({
          cfg,
          accountId: "work",
          groupId: `-1001:topic:${topic}`,
        }),
      ).toBe(topicMention);
      const entry: SessionEntry = {
        ...stored,
        chatType: "group",
        groupId: storedGroupId,
        groupActivation: sessionActivation,
        delivery: normalizeSessionDeliveryState({
          context: {
            channel: "telegram",
            to: persistedTo,
            accountId: "work",
            threadId: storedTopic,
          },
        }),
      };
      const metadata = inherits
        ? deriveSessionMetaPatch({
            ctx: {
              Provider: "telegram",
              From: `telegram:group:${storedGroupId}`,
              OriginatingChannel: "telegram",
              OriginatingTo: persistedTo,
              AccountId: "work",
              MessageThreadId: storedTopic,
              ChatType: "group",
              GroupSubject: stored.subject,
            },
            sessionKey: `agent:main:telegram:group:${storedGroupId}`,
            existing: entry,
          })
        : undefined;
      if (inherits) {
        expect(metadata?.groupId).toBe(storedGroupId);
      }
      const conversation = prepareReplyConversation({
        ctx: {
          InternalTurnSource: "exec",
          ...(liveRoute
            ? {
                OriginatingChannel: "telegram",
                OriginatingTo: originatingTo,
                AccountId: "work",
                MessageThreadId: topic,
                ChatType: "group",
              }
            : {}),
        },
        sessionEntry: { ...entry, ...metadata },
      });
      expect(conversation.fields.OriginatingTo).toBe(liveRoute ? originatingTo : persistedTo);
      expect(conversation.fields.MessageThreadId).toBe(topic);
      expect(conversation.fields.GroupSubject).toBe(inherits ? stored.subject : undefined);
      expect(conversation.activation).toBe(inherits ? sessionActivation : undefined);
      const requireMention = resolveTelegramGroupRequireMention({ cfg, ...conversation.group });
      expect(requireMention).toBe(topicMention);
      await expect(resolveGroupRequireMention({ cfg, group: conversation.group })).resolves.toBe(
        topicMention,
      );
      if (requireMention === undefined) {
        throw new Error("Configured Telegram topic policy did not resolve");
      }
      expect(
        buildGroupIntro({
          activation: conversation.activation,
          defaultActivation: defaultGroupActivation(requireMention),
        }),
      ).toContain(
        inherits && sessionActivation === "always"
          ? "Activation: always-on"
          : topicMention
            ? "Activation: trigger-only"
            : "Activation: always-on",
      );
    },
  );

  it.each([
    { name: "bare current and encoded stored", currentEncoded: false },
    { name: "encoded current and bare stored", currentEncoded: true },
  ])("preserves stored Telegram topic context for $name", ({ currentEncoded }) => {
    const bare = normalizeTelegramMessagingTarget(buildTelegramRoutingTarget(-1001));
    const encoded = normalizeTelegramMessagingTarget(
      buildTelegramRoutingTarget(-1001, { scope: "forum", id: 77 }),
    );
    const currentTo = currentEncoded ? encoded : bare;
    const persistedTo = currentEncoded ? bare : encoded;
    const conversation = prepareReplyConversation({
      ctx: {
        InternalTurnSource: "exec",
        OriginatingChannel: "telegram",
        OriginatingTo: currentTo,
        AccountId: "work",
        MessageThreadId: 77,
        ChatType: "group",
      },
      sessionEntry: {
        ...stored,
        subject: "Stored topic",
        chatType: "group",
        groupId: "-1001:topic:77",
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to: persistedTo, accountId: "work", threadId: 77 },
        }),
      },
    });
    expect(conversation.fields.GroupSubject).toBe("Stored topic");
    expect(conversation.activation).toBe("always");
    expect(conversation.fields.OriginatingTo).toBe(currentTo);
    expect(conversation.fields.MessageThreadId).toBe(77);
    expect(
      buildGroupIntro({ activation: conversation.activation, defaultActivation: "mention" }),
    ).toContain("Activation: always-on");
  });
});

describe("configured Telegram prompt", () => {
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
  });
  afterEach(() => resetPluginRuntimeStateForTest());
  const cfg = {
    channels: {
      telegram: {
        groups: {
          "-1001": { systemPrompt: "Group rule", topics: { "77": { systemPrompt: "Topic rule" } } },
          "-1002": { systemPrompt: "Unrelated parent rule" },
        },
        direct: { "42": { systemPrompt: "Direct rule" } },
      },
    },
  };
  it.each([
    [
      "group topic",
      "group",
      "telegram:group:-1001:topic:77",
      "telegram:-1001",
      77,
      "Group rule\n\nTopic rule",
    ],
    ["other topic", "group", "telegram:group:-1001:topic:88", "telegram:-1001", 88, "Group rule"],
    ["direct chat", "direct", "telegram:42", "telegram:42", undefined, "Direct rule"],
    ["direct chat without config", "direct", "telegram:43", "telegram:43", undefined, undefined],
  ] as const)(
    "is the same for a message and a wake in a %s",
    (_name, ChatType, From, to, thread, expected) => {
      const ctx = {
        Provider: "telegram",
        From,
        OriginatingChannel: "telegram",
        OriginatingTo: to,
        AccountId: "default",
        MessageThreadId: thread,
        ThreadParentId: thread === undefined ? undefined : "-1002",
        ChatType,
      };
      const sessionEntry: SessionEntry = {
        sessionId: "conversation",
        updatedAt: 1,
        chatType: ChatType,
        groupId: "-1001",
        delivery: normalizeSessionDeliveryState({
          context: { channel: "telegram", to, accountId: "default", threadId: thread },
          origin: { provider: "telegram", threadId: thread, threadParentId: ctx.ThreadParentId },
        }),
      };
      const message = prepareReplyConversation({ ctx, sessionEntry });
      const wake = prepareReplyConversation({ ctx: { InternalTurnSource: "exec" }, sessionEntry });
      for (const conversation of [message, wake]) {
        expect(
          resolveConversationSystemPrompt({
            cfg,
            conversation,
            recorded: conversation === wake,
            messagePrompt: "Ignored",
          }),
        ).toBe(expected);
      }
    },
  );
});

describe("system prompt conversation for an event", () => {
  const plugins = [
    ["telegram", telegramPlugin],
    ["discord", discordPlugin],
    ["slack", slackPlugin],
    ["whatsapp", whatsappPlugin],
  ] as const;
  beforeEach(() => {
    setActivePluginRegistry(
      createTestRegistry(
        plugins.map(([pluginId, plugin]) => ({ pluginId, source: "test", plugin })),
      ),
    );
  });
  afterEach(() => resetPluginRuntimeStateForTest());
  const cfg = {
    channels: {
      telegram: {
        groups: {
          "-1001": {
            systemPrompt: "Group",
            topics: { "77": { systemPrompt: "Topic" }, "88": { systemPrompt: "Other topic" } },
          },
        },
        direct: { "42": { systemPrompt: "A" }, "43": { systemPrompt: "B" } },
      },
      whatsapp: {
        groups: { "1203630@g.us": { systemPrompt: "Group" } },
        direct: { "+15550000001": { systemPrompt: "A" }, "+15550000002": { systemPrompt: "B" } },
      },
      slack: { channels: { "#ops": { systemPrompt: "Ops" } } },
      discord: {
        guilds: {
          "900": {
            channels: {
              "501": { systemPrompt: "Parent one" },
              "502": { systemPrompt: "Parent two" },
              ops: { systemPrompt: "Ops" },
            },
          },
        },
      },
    },
  };
  type Chat = {
    channel: string;
    to: string;
    chatType: "direct" | "group" | "channel";
    threadId?: string | number;
    parent?: string;
    name?: string;
  };
  const telegram = (to: string, threadId?: number): Chat => ({
    channel: "telegram",
    to,
    chatType: to.includes("-") ? "group" : "direct",
    threadId,
  });
  const whatsapp = (to: string): Chat => ({
    channel: "whatsapp",
    to,
    chatType: to.endsWith("@g.us") ? "group" : "direct",
  });
  const slack: Chat = {
    channel: "slack",
    to: "channel:C1",
    chatType: "channel",
    threadId: "7.1",
    name: "#ops",
  };
  const discord = (to: string, parent?: string): Chat => ({
    channel: "discord",
    to: `channel:${to}`,
    chatType: "channel",
    name: "#ops",
    ...(parent ? { threadId: to, parent } : {}),
  });
  type Event = { channel?: string; to?: string; threadId?: string | number; accountId?: string };
  it.each<[string, Chat, Event, string | undefined]>([
    [
      "another Telegram sender",
      telegram("telegram:43"),
      { channel: "telegram", to: "telegram:42" },
      "A",
    ],
    [
      "a Telegram sender after a group",
      telegram("telegram:-1001", 77),
      { channel: "telegram", to: "telegram:42" },
      "A",
    ],
    [
      "a Telegram topic after a sender",
      telegram("telegram:43"),
      { channel: "telegram", to: "telegram:-1001", threadId: 77 },
      "Group\n\nTopic",
    ],
    [
      "a Telegram topic after another topic",
      telegram("telegram:-1001", 88),
      { channel: "telegram", to: "telegram:-1001", threadId: 77 },
      "Group\n\nTopic",
    ],
    ...(["slack", "discord"] as const).flatMap((channel): Array<[string, Chat, Event, string]> => {
      const latest: Chat = { channel, to: "user:U1", chatType: "direct" };
      return [
        [
          `a WhatsApp sender after a ${channel} direct chat`,
          latest,
          { channel: "whatsapp", to: "+15550000001", accountId: "default" },
          "A",
        ],
        [
          `a Telegram sender after a ${channel} direct chat`,
          latest,
          { channel: "telegram", to: "telegram:42", accountId: "default" },
          "A",
        ],
      ];
    }),
    [
      "a Telegram group after one of its topics",
      telegram("telegram:-1001", 77),
      { channel: "telegram", to: "telegram:-1001" },
      "Group",
    ],
    [
      "an unknown Telegram address",
      telegram("telegram:43"),
      { channel: "telegram", to: "@operations" },
      undefined,
    ],
    [
      "another WhatsApp sender",
      whatsapp("+15550000002"),
      { channel: "whatsapp", to: "+15550000001" },
      "A",
    ],
    [
      "a WhatsApp group after a sender",
      whatsapp("+15550000002"),
      { channel: "whatsapp", to: "1203630@g.us" },
      "Group",
    ],
    [
      "a WhatsApp sender after a group",
      whatsapp("1203630@g.us"),
      { channel: "whatsapp", to: "+15550000001" },
      "A",
    ],
    ["its own Slack channel by name", slack, { channel: "slack", to: "channel:C1" }, "Ops"],
    [
      "its own Slack channel from another thread",
      slack,
      { channel: "slack", to: "channel:C1", threadId: "7.2", accountId: "default" },
      "Ops",
    ],
    [
      "its own Discord channel by name",
      discord("500"),
      { channel: "discord", to: "channel:500" },
      "Ops",
    ],
    [
      "its own Discord thread",
      discord("602", "502"),
      { channel: "discord", to: "channel:602", threadId: "602" },
      "Parent two",
    ],
    [
      "another Discord thread",
      discord("602", "502"),
      { channel: "discord", to: "channel:601", threadId: "601" },
      undefined,
    ],
    ["a turn without an address", whatsapp("+15550000002"), {}, "B"],
    [
      "an internal target",
      whatsapp("+15550000002"),
      { channel: "heartbeat", to: "heartbeat" },
      "B",
    ],
    [
      "the Control UI",
      whatsapp("+15550000002"),
      { channel: "webchat", to: "agent:main:main" },
      "B",
    ],
  ])("uses the right rule for %s", (_name, latest, event, expected) => {
    const sessionEntry: SessionEntry = {
      sessionId: "conversation",
      updatedAt: 1,
      chatType: latest.chatType,
      groupChannel: latest.name,
      space: latest.channel === "discord" ? "900" : undefined,
      delivery: normalizeSessionDeliveryState({
        context: {
          channel: latest.channel,
          to: latest.to,
          accountId: "default",
          threadId: latest.threadId,
        },
        origin: {
          provider: latest.channel,
          chatType: latest.chatType,
          threadId: latest.threadId,
          threadParentId: latest.parent,
        },
      }),
    };
    const conversation = prepareReplyConversation({
      ctx: {
        InternalTurnSource: "event",
        Provider: event.channel,
        OriginatingChannel: event.channel,
        OriginatingTo: event.to,
        AccountId: event.accountId,
        MessageThreadId: event.threadId,
      },
      sessionEntry,
    });
    const recorded = prepareReplyConversation({
      ctx: { InternalTurnSource: "event" },
      sessionEntry,
    });
    expect(
      resolveConversationSystemPrompt({
        cfg,
        conversation: selectSystemPromptConversation(conversation, recorded, sessionEntry),
        recorded: true,
      }),
    ).toBe(expected);
  });

  it.each([
    ["a background command", { provider: "whatsapp", to: "+15550000001", scheduled: false }, "A"],
    ["a scheduled turn", { provider: "whatsapp", to: "+15550000001", scheduled: true }, "A"],
    [
      "a Telegram scheduled turn",
      { provider: "telegram", to: "telegram:42", scheduled: true },
      "A",
    ],
    [
      "a scheduled turn for a chat without a rule",
      { provider: "whatsapp", to: "+15550000003", scheduled: true },
      undefined,
    ],
    [
      "a scheduled turn without an address",
      { provider: undefined, to: undefined, scheduled: true },
      "B",
    ],
    ["a Control UI turn", { provider: "webchat", to: "+15550000001", scheduled: false }, "B"],
  ] as const)("prepares %s after B wrote", async (_name, turn, expected) => {
    const sessionEntry: SessionEntry = {
      sessionId: "conversation",
      updatedAt: 1,
      chatType: "direct",
      delivery: normalizeSessionDeliveryState({
        context: { channel: "whatsapp", to: "+15550000002", accountId: "default" },
        origin: { provider: "whatsapp", surface: "whatsapp", chatType: "direct" },
      }),
    };
    const webchat = turn.provider === "webchat";
    const ctx = finalizeInboundContext({
      Body: "Finished.",
      BodyStripped: "Finished.",
      Provider: turn.provider,
      Surface: turn.provider,
      OriginatingChannel: webchat ? "whatsapp" : turn.provider,
      OriginatingTo: turn.to,
      AccountId: "default",
      ...(webchat
        ? { ChatType: "direct" }
        : {
            InternalTurnSource: "event" as const,
            InputProvenance: { kind: "internal_system" as const, sourceTool: "exec" },
          }),
    });
    const prepared = await prepareReadyReply({
      cfg,
      ctx,
      sessionCtx: ctx,
      conversation: prepareReplyConversation({ ctx, sessionEntry }),
      sessionEntry,
      isNewSession: false,
      opts: turn.scheduled
        ? {
            scheduledAutomation: {
              ...TEST_SCHEDULED_TURN,
              job: makeCronJob({}),
              sourceDelivery: resolveCronSourceDeliveryPlan({
                deliveryPlan: { mode: "none", source: "delivery", requested: false },
                resolvedDelivery: { ok: false },
              }),
            },
          }
        : {},
    });
    expect(["A", "B"].filter((rule) => prepared.extraSystemPromptParts.includes(rule))).toEqual(
      expected ? [expected] : [],
    );
  });

  it.each([
    ["whatsapp", "+15550000001"],
    ["telegram", "telegram:42"],
  ])("uses the turn's %s account when the saved chat has none", (channel, to) => {
    const direct = (systemPrompt: string) => ({
      direct: { [to.replace("telegram:", "")]: { systemPrompt } },
    });
    const sessionEntry: SessionEntry = {
      sessionId: "conversation",
      updatedAt: 1,
      chatType: "direct",
      delivery: normalizeSessionDeliveryState({
        context: { channel, to },
        origin: { provider: channel, chatType: "direct" },
      }),
    };
    const prepare = (ctx: Parameters<typeof prepareReplyConversation>[0]["ctx"]) =>
      prepareReplyConversation({ ctx: { InternalTurnSource: "event", ...ctx }, sessionEntry });
    const recorded = prepare({});
    expect(recorded.group.accountId).toBeUndefined();
    expect(
      resolveConversationSystemPrompt({
        cfg: {
          channels: {
            [channel]: {
              defaultAccount: "home",
              accounts: { home: direct("Home"), work: direct("Work") },
            },
          },
        },
        conversation: selectSystemPromptConversation(
          prepare({
            Provider: channel,
            OriginatingChannel: channel,
            OriginatingTo: to,
            AccountId: "work",
          }),
          recorded,
          sessionEntry,
        ),
        recorded: true,
      }),
    ).toBe("Work");
  });
});

describe("Telegram test target classification", () => {
  it.each([
    { name: "completion topic 42", to: "telegram:-100155462274:topic:42", expected: "group" },
    { name: "basic negative group", to: "-123456789", expected: "group" },
    { name: "positive direct chat", to: "123456789", expected: "direct" },
    { name: "unresolved username", to: "@operations", expected: undefined },
    { name: "nonnumeric negative target", to: "-not-a-number", expected: undefined },
  ])("keeps test fixtures aligned with the public plugin for $name", ({ to, expected }) => {
    const inferTargetChatType = telegramPlugin.messaging?.inferTargetChatType;
    if (!inferTargetChatType) {
      throw new Error("Telegram must provide target chat classification");
    }
    const actual = inferTargetChatType({ to });
    expect(actual).toBe(expected);
    expect(telegramMessagingForTest.inferTargetChatType?.({ to })).toBe(actual);
    expect(heartbeatRunnerTelegramPlugin.messaging?.inferTargetChatType?.({ to })).toBe(actual);
  });
});
