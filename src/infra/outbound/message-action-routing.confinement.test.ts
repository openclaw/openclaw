import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelMessageActionName,
  ChannelPlugin,
  ChannelThreadingToolContext,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { createTestPluginRegistry } from "../../plugins/registry-runtime.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-fixtures.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { runMessageAction } from "./message-action-runner.js";

type Decision = "allowed" | "denied";
type Request = {
  name: string;
  action?: ChannelMessageActionName;
  params: Record<string, unknown>;
  confined: Decision;
};

function registerPlugin(plugin: ChannelPlugin) {
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: plugin.id, plugin, source: "test", origin: "bundled" }]),
  );
}

function registerReadablePlugin(plugin: ChannelPlugin) {
  const owner = createTestPluginRegistry();
  const record = createPluginRecord({ id: plugin.id, origin: "bundled" });
  owner.registry.plugins.push(record);
  owner
    .createApi(record, { config: {}, registrationMode: "full" })
    .registerChannel({ plugin: { ...plugin, status: undefined } });
  setActivePluginRegistry(owner.registry);
}

async function decide(call: {
  cfg: OpenClawConfig;
  action: ChannelMessageActionName;
  params: Record<string, unknown>;
  toolContext: ChannelThreadingToolContext;
  chatType: "group" | "channel";
}) {
  const plan = (crossContext: {
    allowWithinProvider?: false;
    confineChatTypes?: ("group" | "channel")[];
  }) =>
    runMessageAction({
      cfg: { ...call.cfg, tools: { message: { crossContext } } },
      action: call.action,
      params: { ...call.params },
      toolContext: {
        ...call.toolContext,
        currentChatType: call.chatType,
        skipCrossContextDecoration: true,
      },
      requesterAccountId: "default",
      dryRun: true,
    }).then(
      (): string => "allowed",
      (error: unknown) =>
        error instanceof MessageActionDeniedError &&
        error.reasonCode === "message_cross_context_denied"
          ? "denied"
          : String(error),
    );
  return {
    unset: await plan({}),
    strict: await plan({ allowWithinProvider: false }),
    confined: await plan({ confineChatTypes: [call.chatType] }),
  };
}

describe("confineChatTypes", () => {
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
  });

  it.each([
    { name: "delivers to another conversation by default", target: "channel:C2", confine: false },
    { name: "refuses another conversation when confined", target: "channel:C2", confine: true },
    { name: "delivers to its own conversation when confined", target: "channel:C1", confine: true },
  ])("a group turn's media send $name", async ({ target, confine }) => {
    const sendMedia = vi.fn().mockResolvedValue({ channel: "testchat", messageId: "m1" });
    const sendText = vi.fn();
    registerPlugin(
      createOutboundTestPlugin({
        id: "testchat",
        outbound: { deliveryMode: "direct", sendText, sendMedia },
      }),
    );
    const outcome = await runMessageAction({
      cfg: {
        channels: { testchat: { enabled: true } },
        tools: { message: { crossContext: confine ? { confineChatTypes: ["group"] } : {} } },
      } as OpenClawConfig,
      action: "send",
      params: { channel: "testchat", target, media: "https://example.com/cat.png" },
      toolContext: {
        currentChannelProvider: "testchat",
        currentChannelId: "channel:C1",
        currentChatType: "group",
        skipCrossContextDecoration: true,
      },
      dryRun: false,
    }).then(
      () => "delivered",
      (error: unknown) =>
        error instanceof MessageActionDeniedError ? error.message : String(error),
    );
    const refused = confine && target === "channel:C2";
    expect(outcome).toContain(refused ? "confineChatTypes keeps group turns" : "delivered");
    expect(sendMedia).toHaveBeenCalledTimes(refused ? 0 : 1);
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a reply tag", message: "[[reply_to:M9]] probe", reply: "M9", refused: true },
    {
      name: "a reply tag that citation cleanup completes",
      message: "[[reply_\uE200cite\uE202x\uE201to:M9]] probe",
      reply: "M9",
      refused: true,
    },
    {
      name: "a reply tag that repeated cleanup completes",
      message: "[[[[[[[[reply_to_current]]reply_to_current]]reply_to_current]]reply_to:M9]] probe",
      reply: "M9",
      refused: true,
    },
    {
      name: "a reply tag in the response prefix",
      message: "probe",
      responsePrefix: "[[reply_to:M9]]",
      reply: "M9",
      refused: true,
    },
    { name: "an implicit reply", message: "probe", reply: "M1", refused: false },
  ])("a thread turn's send with $name", async ({ message, responsePrefix, reply, refused }) => {
    const run = async (confine: boolean) => {
      const sent: unknown[] = [];
      registerPlugin({
        ...createOutboundTestPlugin({
          id: "testchat",
          outbound: {
            deliveryMode: "direct",
            sendText: async ({ threadId, replyToId }) => {
              sent.push({ threadId, replyToId: replyToId ?? undefined });
              return { channel: "testchat", messageId: "m1" };
            },
          },
        }),
        threading: {
          resolveReplyTransport: ({ threadId, replyToId }) => ({ threadId, replyToId }),
        },
      });
      const outcome = await runMessageAction({
        cfg: {
          channels: { testchat: { enabled: true } },
          messages: { responsePrefix },
          tools: { message: { crossContext: confine ? { confineChatTypes: ["group"] } : {} } },
        } as OpenClawConfig,
        action: "send",
        params: { channel: "testchat", target: "channel:C1", threadId: "T1", message },
        toolContext: {
          currentChannelProvider: "testchat",
          currentChannelId: "channel:C1",
          currentChatType: "group",
          currentThreadTs: "T1",
          currentMessageId: "M1",
          replyToMode: "all",
          skipCrossContextDecoration: true,
        },
        dryRun: false,
      }).then(
        () => "delivered",
        (error: unknown) => (error instanceof MessageActionDeniedError ? "denied" : String(error)),
      );
      return { outcome, sent };
    };
    expect(await run(false)).toEqual({
      outcome: "delivered",
      sent: [{ threadId: "T1", replyToId: reply }],
    });
    expect(await run(true)).toEqual({
      outcome: refused ? "denied" : "delivered",
      sent: refused ? [] : [{ threadId: "T1", replyToId: undefined }],
    });
  });

  const chat = "-1001234567890";
  const otherChat = "-1009999999999";
  const topic = `${chat}:topic:42`;
  const sibling = `${chat}:topic:99`;
  it.each<Request & { strict: [Decision, Decision] }>([
    {
      name: "a send to the chat id with the current topic id",
      params: { target: chat, threadId: "42" },
      strict: ["allowed", "allowed"],
      confined: "allowed",
    },
    {
      name: "a send to the chat id inheriting the current topic",
      params: { target: chat },
      strict: ["denied", "allowed"],
      confined: "allowed",
    },
    {
      name: "a send to the current topic",
      params: { target: topic },
      strict: ["allowed", "allowed"],
      confined: "allowed",
    },
    {
      name: "a send to another topic",
      params: { target: sibling },
      strict: ["denied", "denied"],
      confined: "denied",
    },
    {
      name: "a send to the chat's top level",
      params: { target: chat, topLevel: true },
      strict: ["denied", "allowed"],
      confined: "denied",
    },
    {
      name: "a send to the current topic with another topic id",
      params: { target: topic, threadId: "99" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a send to another topic with the current topic id",
      params: { target: sibling, threadId: "42" },
      strict: ["denied", "denied"],
      confined: "allowed",
    },
    {
      name: "a send to the current topic with another messageThreadId",
      params: { target: topic, messageThreadId: "99" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a send to the current topic with another numeric threadId",
      params: { target: topic, threadId: 99 },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a poll to the chat id inheriting the current topic",
      action: "poll",
      params: { target: chat, pollQuestion: "Lunch?", pollOption: ["yes", "no"] },
      strict: ["denied", "allowed"],
      confined: "allowed",
    },
    {
      name: "a sticker to the current topic",
      action: "sticker",
      params: { target: topic, fileId: "sticker-file" },
      strict: ["allowed", "allowed"],
      confined: "allowed",
    },
    {
      name: "a sticker to the current topic with another topic id",
      action: "sticker",
      params: { target: topic, threadId: "99", fileId: "sticker-file" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a new topic through the current topic",
      action: "topic-create",
      params: { target: topic, name: "New topic" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a rename of the current topic beside its bare chatId",
      action: "topic-edit",
      params: { target: topic, threadId: "42", chatId: chat, name: "Renamed" },
      strict: ["denied", "allowed"],
      confined: "allowed",
    },
    {
      name: "a rename of another topic through the current topic",
      action: "topic-edit",
      params: { target: topic, threadId: "99", name: "Renamed" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
    {
      name: "a rename beside another chat's chatId",
      action: "topic-edit",
      params: { target: topic, threadId: "42", chatId: otherChat, name: "Renamed" },
      strict: ["denied", "denied"],
      confined: "denied",
    },
    {
      name: "a reaction to the message that started the turn",
      action: "react",
      params: { target: topic, messageId: 77, emoji: "👀" },
      strict: ["allowed", "allowed"],
      confined: "allowed",
    },
    {
      name: "an edit of an earlier message",
      action: "edit",
      params: { target: topic, messageId: 500, message: "edited" },
      strict: ["allowed", "allowed"],
      confined: "denied",
    },
  ])("judges a Telegram topic turn: $name", async ({ action = "send", params, ...expected }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    registerPlugin(telegramPlugin);
    const decisions = [];
    for (const currentChannelId of [`telegram:${topic}`, `telegram:${chat}`]) {
      decisions.push(
        await decide({
          cfg: { channels: { telegram: { botToken: "123:test", actions: { sticker: true } } } },
          action,
          params: {
            channel: "telegram",
            ...(action === "send" ? { message: "probe" } : {}),
            ...params,
          },
          toolContext: {
            currentChannelProvider: "telegram",
            currentChannelId,
            currentThreadTs: "42",
            currentMessageId: "77",
          },
          chatType: "group",
        }),
      );
    }
    expect(decisions).toEqual(
      expected.strict.map((strict) => ({
        unset: "allowed",
        strict,
        confined: expected.confined,
      })),
    );
  });

  it.each<Request & { strict: Decision }>([
    {
      name: "a new topic",
      action: "topic-create",
      params: { target: chat, name: "New topic" },
      strict: "allowed",
      confined: "allowed",
    },
    {
      name: "a rename of a topic",
      action: "topic-edit",
      params: { target: chat, threadId: "99", name: "Renamed" },
      strict: "allowed",
      confined: "allowed",
    },
    {
      name: "a rename in another chat",
      action: "topic-edit",
      params: { target: otherChat, threadId: "99", name: "Renamed" },
      strict: "denied",
      confined: "denied",
    },
    {
      name: "a reply to an earlier message",
      params: { target: chat, replyTo: "500" },
      strict: "allowed",
      confined: "allowed",
    },
    {
      name: "a send into a topic",
      params: { target: chat, threadId: "99" },
      strict: "denied",
      confined: "denied",
    },
  ])("judges a Telegram chat turn: $name", async ({ action = "send", params, ...expected }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    registerPlugin(telegramPlugin);
    expect(
      await decide({
        cfg: { channels: { telegram: { botToken: "123:test" } } },
        action,
        params: {
          channel: "telegram",
          ...(action === "send" ? { message: "probe" } : {}),
          ...params,
        },
        toolContext: {
          currentChannelProvider: "telegram",
          currentChannelId: `telegram:${chat}`,
          currentMessageId: "77",
        },
        chatType: "group",
      }),
    ).toEqual({ unset: "allowed", strict: expected.strict, confined: expected.confined });
  });

  const root = "1712345678.123456";
  const trigger = "1712345688.654321";
  const elsewhere = "1712349999.000100";
  it.each<Request & { turn?: "top-level" | "managed-root"; responsePrefix?: string }>([
    { name: "a send inheriting the thread", params: {}, confined: "allowed" },
    { name: "a send to the thread id", params: { threadId: root }, confined: "allowed" },
    { name: "a send to another thread", params: { threadId: elsewhere }, confined: "denied" },
    { name: "a send to the top level", params: { topLevel: true }, confined: "denied" },
    { name: "a reply broadcast", params: { replyBroadcast: true }, confined: "denied" },
    {
      name: "a reply to the root beside another thread id",
      params: { replyTo: root, threadId: elsewhere },
      confined: "allowed",
    },
    {
      name: "a reply to another thread beside the current thread id",
      params: { replyTo: elsewhere, threadId: root },
      confined: "denied",
    },
    {
      name: "a reply to the message that started the turn",
      params: { replyTo: trigger },
      confined: "denied",
    },
    {
      name: "an unusable reply id inheriting the thread",
      params: { replyTo: "not-a-ts" },
      confined: "allowed",
    },
    {
      name: "a reply tag naming the root",
      params: { message: `[[reply_to:${root}]] probe` },
      confined: "allowed",
    },
    {
      name: "a reply tag naming the root beside another thread id",
      params: { threadId: elsewhere, message: `[[reply_to:${root}]] probe` },
      confined: "allowed",
    },
    {
      name: "a response prefix naming the root beside another thread id",
      params: { threadId: elsewhere },
      responsePrefix: `[[reply_to:${root}]]`,
      confined: "allowed",
    },
    {
      name: "a response prefix naming another thread",
      params: {},
      responsePrefix: `[[reply_to:${elsewhere}]]`,
      confined: "denied",
    },
    {
      name: "a response prefix naming the root on a send to the top level",
      params: { topLevel: true },
      responsePrefix: `[[reply_to:${root}]]`,
      confined: "allowed",
    },
    {
      name: "a reply elsewhere beside a response prefix naming the root",
      params: { replyTo: elsewhere },
      responsePrefix: `[[reply_to:${root}]]`,
      confined: "denied",
    },
    {
      name: "an unused caption's reply tag beside another thread id",
      params: { threadId: elsewhere, caption: `[[reply_to:${root}]] probe` },
      confined: "denied",
    },
    {
      name: "a reply tag naming another thread",
      params: { message: `[[reply_to:${elsewhere}]] probe` },
      confined: "denied",
    },
    {
      name: "an upload to the thread id",
      action: "upload-file",
      params: { filePath: "report.txt", threadId: root },
      confined: "allowed",
    },
    {
      name: "an upload to the thread beside a reply elsewhere",
      action: "upload-file",
      params: { filePath: "report.txt", replyTo: elsewhere, threadId: root },
      confined: "allowed",
    },
    {
      name: "an upload to another thread beside a reply to the root",
      action: "upload-file",
      params: { filePath: "report.txt", replyTo: root, threadId: elsewhere },
      confined: "denied",
    },
    {
      name: "an edit of the root",
      action: "edit",
      params: { messageId: root },
      confined: "allowed",
    },
    {
      name: "a delete of a message elsewhere",
      action: "delete",
      params: { messageId: elsewhere },
      confined: "denied",
    },
    {
      name: "a reaction to a message elsewhere",
      action: "react",
      params: { messageId: elsewhere, emoji: "eyes" },
      confined: "denied",
    },
    {
      name: "a send from a managed root",
      params: {},
      turn: "managed-root",
      confined: "allowed",
    },
    {
      name: "a send from a managed root to another thread",
      params: { threadId: elsewhere },
      turn: "managed-root",
      confined: "denied",
    },
    {
      name: "a send from the top level to a thread",
      params: { threadId: elsewhere },
      turn: "top-level",
      confined: "allowed",
    },
    {
      name: "an edit from the top level in a thread",
      action: "edit",
      params: { messageId: elsewhere },
      turn: "top-level",
      confined: "allowed",
    },
  ])("judges a Slack turn: $name", async ({ action = "send", params, turn, confined, ...row }) => {
    const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
      pluginId: "slack",
      artifactBasename: "channel-plugin-api.ts",
    });
    registerPlugin(slackPlugin);
    const cfg: OpenClawConfig = {
      channels: { slack: { botToken: "xoxb-test", appToken: "xapp-test" } },
      messages: { responsePrefix: row.responsePrefix },
    };
    const thread =
      turn === "top-level"
        ? {}
        : turn === "managed-root"
          ? { MessageThreadId: trigger, ReplyToMode: "off" as const }
          : { MessageThreadId: root };
    expect(
      await decide({
        cfg,
        action,
        params: { channel: "slack", target: "channel:C123", message: "probe", ...params },
        toolContext: {
          ...slackPlugin.threading?.buildToolContext?.({
            cfg,
            context: {
              To: "channel:C123",
              ChatType: "channel",
              CurrentMessageId: trigger,
              ...thread,
            },
          }),
          currentChannelProvider: "slack",
          currentMessageId: trigger,
        },
        chatType: "channel",
      }),
    ).toEqual({ unset: "allowed", strict: "allowed", confined });
  });

  it.each([
    { name: "message", message: `[[reply_to:${root}]] probe`, responsePrefix: undefined },
    { name: "response prefix", message: "probe", responsePrefix: `[[reply_to:${root}]]` },
  ])(
    "posts a Slack thread turn's send under the root its $name names",
    async ({ message, responsePrefix }) => {
      const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
        pluginId: "slack",
        artifactBasename: "channel-plugin-api.ts",
      });
      registerPlugin(slackPlugin);
      const run = async (confineChatTypes: "channel"[]) => {
        const slack = vi.fn().mockResolvedValue({ messageId: "m1", channelId: "C123" });
        const outcome = await runMessageAction({
          cfg: {
            channels: { slack: { botToken: "xoxb-test", appToken: "xapp-test" } },
            messages: { responsePrefix },
            tools: { message: { crossContext: { confineChatTypes } } },
          },
          action: "send",
          params: { channel: "slack", target: "channel:C123", threadId: elsewhere, message },
          toolContext: {
            currentChannelProvider: "slack",
            currentChannelId: "channel:C123",
            currentChatType: "channel",
            currentThreadTs: root,
            currentMessageId: trigger,
            replyToMode: "all",
            skipCrossContextDecoration: true,
          },
          deps: { slack },
          dryRun: false,
        }).then(
          () => "delivered",
          (error: unknown) => String(error),
        );
        return {
          outcome,
          sent: slack.mock.calls.map(([, text, options]) => [text, options.threadTs]),
        };
      };
      const delivered = { outcome: "delivered", sent: [["probe", root]] };
      expect(await run([])).toEqual(delivered);
      expect(await run(["channel"])).toEqual(delivered);
    },
  );

  it.each<Request & { topLevelTurn?: true; replyToMode?: "all" }>([
    { name: "a send inheriting the thread", params: {}, confined: "allowed" },
    {
      name: "a send with an implicit reply",
      params: {},
      replyToMode: "all",
      confined: "allowed",
    },
    {
      name: "a reply tag naming an unknown event",
      params: { message: "[[reply_to:$other]] probe" },
      confined: "denied",
    },
    { name: "a send to another thread", params: { threadId: "$other" }, confined: "denied" },
    { name: "a send to the timeline", params: { threadId: null }, confined: "denied" },
    { name: "a reply to an unknown event", params: { replyTo: "$other" }, confined: "denied" },
    {
      name: "a vote elsewhere beside the turn's own event",
      action: "poll-vote",
      params: { pollId: "$other", messageId: "$current", pollOptionId: "a1" },
      confined: "denied",
    },
    {
      name: "a vote in another room beside the current target",
      action: "poll-vote",
      params: { roomId: "!other:example.org", pollId: "$current", pollOptionId: "a1" },
      confined: "denied",
    },
    {
      name: "a read with a leftover thread_id",
      action: "read",
      params: { threadId: "$root", thread_id: "$other" },
      confined: "allowed",
    },
    {
      name: "a top-level turn's reply to its own event beside another thread",
      params: { replyTo: "$current", threadId: "$other" },
      topLevelTurn: true,
      confined: "denied",
    },
  ])("judges a Matrix turn: $name", async ({ action = "send", params, confined, ...turn }) => {
    const { matrixPlugin } = await loadBundledPluginFacade<{ matrixPlugin: ChannelPlugin }>({
      pluginId: "matrix",
      artifactBasename: "channel-plugin-api.ts",
    });
    registerReadablePlugin(matrixPlugin);
    const cfg: OpenClawConfig = {
      channels: {
        matrix: {
          homeserver: "https://matrix.example.org",
          accessToken: "test",
          userId: "@bot:example.org",
        },
      },
    };
    expect(
      await decide({
        cfg,
        action,
        params: { channel: "matrix", target: "room:!abc:example.org", message: "probe", ...params },
        toolContext: {
          ...matrixPlugin.threading?.buildToolContext?.({
            cfg,
            context: {
              To: "room:!abc:example.org",
              ...(turn.topLevelTurn ? {} : { MessageThreadId: "$root" }),
            },
          }),
          replyToMode: turn.replyToMode,
          currentChannelProvider: "matrix",
          currentMessageId: "$current",
        },
        chatType: "group",
      }),
    ).toEqual({ unset: "allowed", strict: "allowed", confined });
  });

  const teamsChannel = "conversation:19:abc@thread.tacv2";
  const teamsThread = `${teamsChannel};messageid=1700000000001`;
  it.each<
    Request & {
      replyStyle?: "thread" | "top-level";
      boundByTarget?: true;
      boundThreadId?: string;
      topLevelTurn?: true;
    }
  >([
    { name: "a send inheriting the thread", params: {}, confined: "allowed" },
    {
      name: "a send inheriting the top-level style",
      params: {},
      replyStyle: "top-level",
      confined: "denied",
    },
    {
      name: "a send to the thread id under the top-level style",
      params: { threadId: "1700000000001" },
      replyStyle: "top-level",
      confined: "allowed",
    },
    {
      name: "a target carrying another thread beside the thread id",
      params: {
        target: `${teamsChannel};messageid=1700000000009`,
        threadId: "1700000000001",
      },
      confined: "denied",
    },
    {
      name: "a target carrying the thread beside another thread id",
      params: { target: teamsThread, threadId: "1700000000009" },
      confined: "allowed",
    },
    {
      name: "an upload with the thread id",
      action: "upload-file",
      params: { filePath: "report.txt", threadId: "1700000000001" },
      confined: "denied",
    },
    {
      name: "an upload to a target carrying the thread",
      action: "upload-file",
      params: { filePath: "report.txt", target: teamsThread },
      confined: "allowed",
    },
    {
      name: "a send to the thread its binding's target carries",
      params: { target: teamsThread },
      boundByTarget: true,
      confined: "allowed",
    },
    {
      name: "a send out of the thread its binding's target carries",
      params: {},
      boundByTarget: true,
      confined: "denied",
    },
    {
      name: "a send whose binding names the same thread twice",
      params: {},
      boundByTarget: true,
      boundThreadId: "1700000000001",
      confined: "allowed",
    },
    {
      name: "a send whose binding names two threads",
      params: {},
      boundByTarget: true,
      boundThreadId: "1700000000009",
      confined: "denied",
    },
    {
      name: "a top-level turn's send inheriting the thread it opens",
      params: {},
      topLevelTurn: true,
      confined: "allowed",
    },
    {
      name: "a top-level turn's send that declines its thread with topLevel",
      params: { topLevel: true },
      topLevelTurn: true,
      confined: "denied",
    },
    {
      name: "a top-level turn's poll that declines its thread with a null threadId",
      action: "poll",
      params: { threadId: null, pollQuestion: "Lunch?", pollOption: ["yes", "no"] },
      topLevelTurn: true,
      confined: "denied",
    },
    {
      name: "a top-level turn's send to the top level under the top-level style",
      params: { topLevel: true },
      replyStyle: "top-level",
      topLevelTurn: true,
      confined: "allowed",
    },
  ])(
    "judges a Teams thread turn: $name",
    async ({
      action = "send",
      replyStyle = "thread",
      params,
      boundByTarget,
      boundThreadId = boundByTarget ? undefined : "1700000000001",
      topLevelTurn,
      confined,
    }) => {
      const { msteamsPlugin } = await loadBundledPluginFacade<{ msteamsPlugin: ChannelPlugin }>({
        pluginId: "msteams",
        artifactBasename: "channel-plugin-api.ts",
      });
      registerPlugin(msteamsPlugin);
      const cfg: OpenClawConfig = { channels: { msteams: { enabled: true, replyStyle } } };
      expect(
        await decide({
          cfg,
          action,
          params: { channel: "msteams", target: teamsChannel, message: "probe", ...params },
          toolContext: {
            ...msteamsPlugin.threading?.buildToolContext?.({
              cfg,
              context: {
                To: boundByTarget ? teamsThread : teamsChannel,
                ChatType: "channel",
                ...(boundThreadId ? { MessageThreadId: boundThreadId } : {}),
              },
            }),
            currentChannelProvider: "msteams",
            currentMessageId: topLevelTurn ? "1700000000001" : "1700000000002",
          },
          chatType: "channel",
        }),
      ).toEqual({ unset: "allowed", strict: "allowed", confined });
    },
  );

  it.each<Request & { topLevelTurn?: true; replyToMode?: "all" }>([
    { name: "a send to the topic's thread", params: { threadId: "om_root" }, confined: "allowed" },
    {
      name: "a send to the topic's thread with an implicit reply",
      params: { threadId: "om_root" },
      replyToMode: "all",
      confined: "allowed",
    },
    {
      name: "a reply tag naming a sibling",
      params: { threadId: "om_root", message: "[[reply_to:om_other]] probe" },
      confined: "denied",
    },
    {
      name: "a top-level turn's reply tag naming another message",
      params: { message: "[[reply_to:om_other]] probe" },
      topLevelTurn: true,
      confined: "denied",
    },
    { name: "a send without a thread id", params: {}, confined: "denied" },
    { name: "a reply to the topic's root", params: { replyTo: "om_root" }, confined: "denied" },
    {
      name: "a reply to the root beside the topic's thread id",
      params: { replyTo: "om_root", threadId: "om_root" },
      confined: "denied",
    },
    {
      name: "a thread-reply to the topic's root",
      action: "thread-reply",
      params: { messageId: "om_root" },
      confined: "allowed",
    },
    { name: "a reply to a sibling", params: { replyTo: "om_other" }, confined: "denied" },
    {
      name: "a sibling thread beside a reply id Feishu cannot answer",
      params: { replyTo: "omt_topic", threadId: "om_other" },
      confined: "denied",
    },
    {
      name: "a sticker in the topic",
      action: "sticker",
      params: { threadId: "om_root" },
      confined: "allowed",
    },
    {
      name: "a sticker under a sibling's message",
      action: "sticker",
      params: { threadId: "om_other" },
      confined: "denied",
    },
    {
      name: "a sticker at the top level",
      action: "sticker",
      params: { topLevel: true },
      confined: "denied",
    },
    {
      name: "a top-level turn's reply to its own message",
      params: { replyTo: "om_trigger" },
      topLevelTurn: true,
      confined: "allowed",
    },
    {
      name: "a top-level turn's reply to its own message beside another thread",
      params: { replyTo: "om_trigger", threadId: "om_other" },
      topLevelTurn: true,
      confined: "denied",
    },
    {
      name: "a top-level turn's reply to another message",
      params: { replyTo: "om_other" },
      topLevelTurn: true,
      confined: "denied",
    },
    {
      name: "a top-level turn's send into another thread",
      params: { threadId: "om_other" },
      topLevelTurn: true,
      confined: "denied",
    },
    {
      name: "a top-level turn's thread-reply to another message",
      action: "thread-reply",
      params: { messageId: "om_other" },
      topLevelTurn: true,
      confined: "denied",
    },
  ])("judges a Feishu turn: $name", async ({ action = "send", params, confined, ...turn }) => {
    const { feishuPlugin } = await loadBundledPluginFacade<{ feishuPlugin: ChannelPlugin }>({
      pluginId: "feishu",
      artifactBasename: "channel-plugin-api.ts",
    });
    registerPlugin(feishuPlugin);
    const cfg: OpenClawConfig = {
      channels: { feishu: { appId: "cli_test", appSecret: "test" } },
    };
    expect(
      await decide({
        cfg,
        action,
        params: {
          channel: "feishu",
          target: "chat:oc_group",
          ...(action === "sticker" ? { fileId: "sticker-file" } : { message: "probe" }),
          ...params,
        },
        toolContext: {
          ...feishuPlugin.threading?.buildToolContext?.({
            cfg,
            context: {
              To: "chat:oc_group",
              ChatType: "group",
              CurrentMessageId: "om_trigger",
              ...(turn.topLevelTurn ? {} : { MessageThreadId: "om_root" }),
            },
          }),
          replyToMode: turn.replyToMode,
          currentChannelProvider: "feishu",
        },
        chatType: "group",
      }),
    ).toEqual({ unset: "allowed", strict: "allowed", confined });
  });

  it.each<Request & { strict: Decision }>([
    { name: "its own channel", params: {}, strict: "allowed", confined: "allowed" },
    {
      name: "a thread of its own channel",
      params: { threadId: "222" },
      strict: "denied",
      confined: "denied",
    },
    {
      name: "another channel",
      params: { target: "channel:999" },
      strict: "denied",
      confined: "denied",
    },
  ])("judges a Discord channel turn's sticker to $name", async ({ params, strict, confined }) => {
    const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
      pluginId: "discord",
      artifactBasename: "channel-plugin-api.ts",
    });
    registerPlugin(discordPlugin);
    expect(
      await decide({
        cfg: { channels: { discord: { token: "test" } } },
        action: "sticker",
        params: { channel: "discord", target: "channel:111", stickerId: ["123"], ...params },
        toolContext: { currentChannelProvider: "discord", currentChannelId: "channel:111" },
        chatType: "channel",
      }),
    ).toEqual({ unset: "allowed", strict, confined });
  });

  it.each([
    {
      name: "a null threadId beside thread_id",
      params: { threadId: null, thread_id: "T9" },
      error: "Error: Action send received conflicting thread id values.",
    },
    {
      name: "a fractional threadId",
      params: { threadId: 42.5 },
      error: "Error: Action send received a numeric threadId that is not an exact id.",
    },
  ])("refuses $name only when confined", async ({ params, error }) => {
    registerPlugin(
      createOutboundTestPlugin({
        id: "testchat",
        outbound: { deliveryMode: "direct", sendText: vi.fn() },
      }),
    );
    expect(
      await decide({
        cfg: { channels: { testchat: { enabled: true } } } as OpenClawConfig,
        action: "send",
        params: { channel: "testchat", target: "channel:C1", message: "probe", ...params },
        toolContext: { currentChannelProvider: "testchat", currentChannelId: "channel:C1" },
        chatType: "channel",
      }),
    ).toEqual({ unset: "allowed", strict: "allowed", confined: error });
  });
});
