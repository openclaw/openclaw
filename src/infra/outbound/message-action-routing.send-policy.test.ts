import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { buffer } from "node:stream/consumers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import type {
  ChannelMessageActionName,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSessionStorePathCore as resolveStorePath } from "../../config/sessions/paths.js";
import { createPluginStateKeyedStoreForTests } from "../../plugin-sdk/plugin-state-test-runtime.js";
import { createPluginRuntimeMock } from "../../plugin-sdk/test-helpers/plugin-runtime-mock.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type { PluginRuntime } from "../../plugins/runtime/types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { mockFirstRecordArg } from "../../test-utils/mock-call-assertions.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { getToolResult, runMessageAction } from "./message-action-runner.js";
import { registerSlackTextPlugin } from "./message-action-runner.test-support.js";

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: unknown }) => params.payload),
}));

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: ttsMocks.maybeApplyTtsToPayload,
}));

type TelegramTestApi = {
  createTelegramMessageCache: (params: { scope: string }) => {
    record: (params: {
      accountId: string;
      chatId: number;
      msg: Record<string, unknown>;
      threadId: number;
      providerObservedThread?: { scope: "forum"; id: number };
    }) => Promise<unknown>;
  };
  resolveTelegramMessageCacheScope: (storePath: string) => string;
  clearTelegramRuntimeForTest: () => void;
  resetTelegramMessageCacheForTest: () => void;
};

const slackConfig = {
  channels: {
    slack: {
      enabled: true,
    },
  },
} as OpenClawConfig;

describe("runMessageAction core send routing", () => {
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    ttsMocks.maybeApplyTtsToPayload
      .mockReset()
      .mockImplementation(async (params: { payload: unknown }) => params.payload);
  });

  it("tells a routeless caller how to recover from a targetless send", async () => {
    const sendText = registerSlackTextPlugin();
    await expect(
      runMessageAction({
        cfg: slackConfig,
        action: "send",
        params: { message: "progress" },
      }),
    ).rejects.toThrow(
      "This turn has no current conversation; pass an explicit target, or reply in normal text.",
    );
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    { name: "agent opt-in", global: false, agent: true, allowed: true },
    { name: "agent restriction", global: true, agent: false, allowed: false },
  ])("preserves $name when WebChat sends to a channel", async (policy) => {
    const sendText = registerSlackTextPlugin();
    const cfg: OpenClawConfig = {
      ...slackConfig,
      tools: {
        message: { crossContext: { allowAcrossProviders: policy.global } },
      },
      agents: {
        entries: {
          main:
            policy.agent === undefined
              ? {}
              : {
                  tools: { message: { crossContext: { allowAcrossProviders: policy.agent } } },
                },
        },
      },
    };
    const send = runMessageAction({
      cfg,
      agentId: "main",
      action: "send",
      params: {
        channel: "slack",
        target: "channel:C123",
        message: "synthetic channel policy probe",
        bestEffort: true,
      },
      toolContext: { currentChannelProvider: "webchat" },
      dryRun: false,
    });
    if (!policy.allowed) {
      await expect(send).rejects.toMatchObject({
        reasonCode: "message_cross_context_denied",
        policyRef: "message-cross-context:provider",
      });
      expect(sendText).not.toHaveBeenCalled();
      return;
    }
    await expect(send).resolves.toMatchObject({
      kind: "send",
      channel: "slack",
      to: "channel:C123",
    });
    expect(sendText).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      to: "channel:C123",
      text: "synthetic channel policy probe",
    });
  });

  it.each([
    { name: "delivers another conversation by default", target: "channel:C999" },
    { name: "refuses another conversation when confined", target: "channel:C999", confine: true },
    { name: "delivers its own conversation when confined", target: "channel:C123", confine: true },
  ])("group turn send $name", async ({ target, confine }) => {
    const sendText = registerSlackTextPlugin();
    const send = runMessageAction({
      cfg: {
        ...slackConfig,
        tools: { message: { crossContext: confine ? { confineChatTypes: ["group"] } : {} } },
      },
      action: "send",
      params: { channel: "slack", target, message: "group turn probe" },
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "channel:C123",
        currentChatType: "group",
        skipCrossContextDecoration: true,
      },
      dryRun: false,
    });
    if (confine && target === "channel:C999") {
      await expect(send).rejects.toMatchObject({
        message: expect.stringContaining("confineChatTypes keeps group turns"),
        reasonCode: "message_cross_context_denied",
        policyRef: "message-cross-context:target",
      });
      expect(sendText).not.toHaveBeenCalled();
      return;
    }
    await expect(send).resolves.toMatchObject({ kind: "send", channel: "slack", to: target });
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      to: target,
      text: "group turn probe",
    });
  });

  it.each<{
    name: string;
    action?: ChannelMessageActionName;
    params: Record<string, unknown>;
    denied?: boolean;
    boundToChat?: boolean;
  }>([
    { name: "the chat id with the current topic id", params: { threadId: "42" } },
    { name: "the chat id inheriting the current topic", params: {} },
    { name: "the current topic target", params: { target: "-1001234567890:topic:42" } },
    { name: "the chat id with another topic id", params: { threadId: "99" }, denied: true },
    { name: "another topic target", params: { target: "-1001234567890:topic:99" }, denied: true },
    { name: "the top-level chat", params: { topLevel: true }, denied: true },
    // Delivery lets an explicit thread id outrank the topic encoded in the target.
    {
      name: "the current topic target with another topic id",
      params: { target: "-1001234567890:topic:42", threadId: "99" },
      denied: true,
    },
    {
      name: "another topic target with the current topic id",
      params: { target: "-1001234567890:topic:99", threadId: "42" },
    },
    {
      name: "the current topic target with another messageThreadId",
      params: { target: "-1001234567890:topic:42", messageThreadId: "99" },
      denied: true,
    },
    {
      name: "the current topic target with another message_thread_id",
      params: { target: "-1001234567890:topic:42", message_thread_id: "99" },
      denied: true,
    },
    {
      name: "the current topic target with another numeric threadId",
      params: { target: "-1001234567890:topic:42", threadId: 99 },
      denied: true,
    },
    // Sends and polls are delivered into the inherited topic. Telegram creates a topic in the
    // base chat and edits the topic its thread id names.
    {
      name: "a poll to the chat id inheriting the current topic",
      action: "poll",
      params: { pollQuestion: "Lunch?", pollOption: ["yes", "no"] },
    },
    {
      name: "a new topic in the chat id",
      action: "topic-create",
      params: { name: "New topic" },
      denied: true,
    },
    {
      name: "a new topic in the chat id with the current topic id",
      action: "topic-create",
      params: { name: "New topic", threadId: "42" },
      denied: true,
    },
    // Naming the current topic does not move a new topic out of the base chat.
    {
      name: "a new topic through the current topic target",
      action: "topic-create",
      params: { target: "-1001234567890:topic:42", name: "New topic" },
      denied: true,
    },
    {
      name: "a new topic through the current topic target and id",
      action: "topic-create",
      params: { target: "-1001234567890:topic:42", threadId: "42", name: "New topic" },
      denied: true,
    },
    {
      name: "a new topic in the chat its turn is bound to",
      action: "topic-create",
      params: { name: "New topic" },
      boundToChat: true,
    },
    {
      name: "a new topic through another topic target of the chat its turn is bound to",
      action: "topic-create",
      params: { target: "-1001234567890:topic:99", name: "New topic" },
      boundToChat: true,
      denied: true,
    },
    // Telegram posts a sticker into the topic its thread id names, ahead of the target's topic.
    {
      name: "a sticker through the current topic target",
      action: "sticker",
      params: { target: "-1001234567890:topic:42", fileId: "sticker-file" },
    },
    {
      name: "a sticker through the current topic target with another topic id",
      action: "sticker",
      params: { target: "-1001234567890:topic:42", threadId: "99", fileId: "sticker-file" },
      denied: true,
    },
    {
      name: "a rename of the current topic through the chat id",
      action: "topic-edit",
      params: { name: "Renamed", threadId: "42" },
      denied: true,
    },
    {
      name: "a rename of the current topic",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", name: "Renamed" },
    },
    {
      name: "a rename of another topic through the current topic target",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "99", name: "Renamed" },
      denied: true,
    },
    {
      name: "a rename of another topic through the chat id",
      action: "topic-edit",
      params: { name: "Renamed", threadId: "99" },
      denied: true,
    },
    // A turn bound to the chat itself may rename any topic in it, but none in another chat.
    {
      name: "a rename of a topic in the chat its turn is bound to",
      action: "topic-edit",
      params: { name: "Renamed", threadId: "99" },
      boundToChat: true,
    },
    {
      name: "a rename through a topic target in the chat its turn is bound to",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:99", threadId: "99", name: "Renamed" },
      boundToChat: true,
    },
    {
      name: "a rename of a topic in another chat from a turn bound to the chat",
      action: "topic-edit",
      params: { target: "-1009999999999", threadId: "99", name: "Renamed" },
      boundToChat: true,
      denied: true,
    },
    // Telegram acts on a chatId ahead of the target, so a restricted turn refuses one naming
    // another chat. Core folds channel_id into channelId and drops it beside a target.
    {
      name: "a rename through the current topic target and another chatId",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", chatId: "-1009999999999" },
      denied: true,
    },
    {
      name: "a rename through the current topic target and another channel_id",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", channel_id: "-1009999999999" },
    },
    {
      name: "a rename through another chatId alone",
      action: "topic-edit",
      params: { target: undefined, threadId: "42", chatId: "-1009999999999" },
      denied: true,
    },
    // The target can carry the topic, so a bare chatId of the same chat names one destination.
    {
      name: "a rename through the current topic target and its bare chatId",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", chatId: "-1001234567890" },
    },
    {
      name: "a rename through the current topic target and its bare numeric chat_id",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", chat_id: -1001234567890 },
    },
    {
      name: "a rename through the current topic target and another numeric chat_id",
      action: "topic-edit",
      params: { target: "-1001234567890:topic:42", threadId: "42", chat_id: -1009999999999 },
      denied: true,
    },
    {
      name: "a rename through the current topic target and the same chatId",
      action: "topic-edit",
      params: {
        target: "-1001234567890:topic:42",
        threadId: "42",
        chatId: "-1001234567890:topic:42",
      },
    },
    {
      name: "a new topic through another chatId alone from a turn bound to the chat",
      action: "topic-create",
      params: { target: undefined, chatId: "-1009999999999", name: "New topic" },
      boundToChat: true,
      denied: true,
    },
    {
      name: "a new topic through the chatId of the chat its turn is bound to",
      action: "topic-create",
      params: { target: undefined, chatId: "-1001234567890", name: "New topic" },
      boundToChat: true,
    },
    // Telegram also reads a numeric channelId ahead of the target.
    {
      name: "a new topic through a numeric channelId of another chat",
      action: "topic-create",
      params: { target: undefined, channelId: -1009999999999, name: "New topic" },
      boundToChat: true,
      denied: true,
    },
    {
      name: "a new topic through the numeric channelId of the chat its turn is bound to",
      action: "topic-create",
      params: { target: undefined, channelId: -1001234567890, name: "New topic" },
      boundToChat: true,
    },
    {
      name: "a rename through a numeric channelId of another chat",
      action: "topic-edit",
      params: { target: undefined, threadId: "42", channelId: -1009999999999 },
      denied: true,
    },
  ])("judges a restricted Telegram turn's request for $name", async (scenario) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
    );
    // Every other row is bound to topic 42 of the same chat, either through a topic target or
    // through the chat with a separate thread (as `/tools/invoke` headers can bind it).
    const bindings = scenario.boundToChat
      ? [{ currentChannelId: "telegram:-1001234567890" }]
      : [
          { currentChannelId: "telegram:-1001234567890:topic:42", currentThreadTs: "42" },
          { currentChannelId: "telegram:-1001234567890", currentThreadTs: "42" },
        ];
    // Both the chat-type confinement and the existing same-provider switch share this check.
    const outcomes: string[] = [];
    for (const binding of bindings) {
      for (const crossContext of [
        { confineChatTypes: ["group" as const] },
        { allowWithinProvider: false },
      ]) {
        const run = runMessageAction({
          cfg: {
            channels: { telegram: { botToken: "123:test", actions: { sticker: true } } },
            tools: { message: { crossContext } },
          },
          action: scenario.action ?? "send",
          params: {
            channel: "telegram",
            target: "-1001234567890",
            message: "topic probe",
            ...scenario.params,
          },
          toolContext: {
            currentChannelProvider: "telegram",
            ...binding,
            currentChatType: "group",
          },
          dryRun: true,
        });
        outcomes.push(
          await run.then(
            () => "allowed",
            (error: unknown) =>
              error instanceof MessageActionDeniedError ? error.reasonCode : String(error),
          ),
        );
      }
    }
    const expected = scenario.denied ? "message_cross_context_denied" : "allowed";
    expect(outcomes).toEqual(bindings.flatMap(() => [expected, expected]));
  });

  // Slack keeps the thread apart from the channel target, and delivery posts into the thread a
  // send selects, from replyTo ahead of threadId.
  it.each<{
    name: string;
    action?: ChannelMessageActionName;
    params: Record<string, unknown>;
    turn?: "top-level" | "managed-root" | "headers";
    denied?: boolean;
    /** The placement a denial must name. */
    deniedAt?: string;
  }>([
    { name: "the channel inheriting the current thread", params: {} },
    { name: "the current thread id", params: { threadId: "1712345678.123456" } },
    { name: "a reply into the current thread", params: { replyTo: "1712345678.123456" } },
    // Slack wants the root as thread_ts; a reply's ts can post outside the thread.
    {
      name: "a reply to the message that started the turn",
      params: { replyTo: "1712345688.654321" },
      denied: true,
    },
    {
      name: "the message that started the turn as thread id",
      params: { threadId: "1712345688.654321" },
      denied: true,
    },
    { name: "another thread id", params: { threadId: "1712349999.000100" }, denied: true },
    { name: "a reply into another thread", params: { replyTo: "1712349999.000100" }, denied: true },
    { name: "the channel's top level", params: { topLevel: true }, denied: true },
    // Slack posts into the replied message's thread whatever thread id comes with it.
    {
      name: "a reply into the current thread with another thread id",
      params: { replyTo: "1712345678.123456", threadId: "1712349999.000100" },
    },
    {
      name: "a reply into another thread with the current thread id",
      params: { replyTo: "1712349999.000100", threadId: "1712345678.123456" },
      denied: true,
    },
    // Slack drops a replyTo that isn't a message timestamp and posts into the thread id, or the
    // inherited thread, instead.
    {
      name: "an unusable reply anchor with the current thread id",
      params: { replyTo: "not-a-ts", threadId: "1712345678.123456" },
    },
    {
      name: "an unusable reply anchor with another thread id",
      params: { replyTo: "not-a-ts", threadId: "1712349999.000100" },
      denied: true,
      deniedAt: 'thread="1712349999.000100"',
    },
    {
      name: "an unusable reply anchor inheriting the current thread",
      params: { replyTo: "not-a-ts" },
    },
    // Slack uploads into the thread it selects too, threadId ahead of replyTo.
    {
      name: "an upload into the current thread",
      action: "upload-file",
      params: { filePath: "report.txt", threadId: "1712345678.123456" },
    },
    {
      name: "an upload into another thread",
      action: "upload-file",
      params: { filePath: "report.txt", threadId: "1712349999.000100" },
      denied: true,
    },
    {
      name: "an upload into the current thread with a reply into another",
      action: "upload-file",
      params: {
        filePath: "report.txt",
        replyTo: "1712349999.000100",
        threadId: "1712345678.123456",
      },
    },
    {
      name: "an upload into another thread with a reply into the current one",
      action: "upload-file",
      params: {
        filePath: "report.txt",
        replyTo: "1712345678.123456",
        threadId: "1712349999.000100",
      },
      denied: true,
    },
    // A reply broadcast is also posted at the channel's top level.
    { name: "a reply broadcast", params: { replyBroadcast: true }, denied: true },
    // Slack edits and deletes by channel and message ts, whatever thread holds the message.
    {
      name: "an edit of the thread's root message",
      action: "edit",
      params: { messageId: "1712345678.123456", message: "edited" },
    },
    {
      name: "an edit of a message in another thread",
      action: "edit",
      params: { messageId: "1712349999.000200", message: "edited" },
      denied: true,
    },
    {
      name: "a delete of a message in another thread",
      action: "delete",
      params: { messageId: "1712349999.000200" },
      denied: true,
    },
    {
      name: "a reaction to the message that started the turn",
      action: "react",
      params: { messageId: "1712345688.654321", emoji: "eyes" },
    },
    {
      name: "a reaction to a message in another thread",
      action: "react",
      params: { messageId: "1712349999.000200", emoji: "eyes" },
      denied: true,
    },
    // A Slack-managed root (Agent View) is its own thread, whose id is the root message's own.
    { name: "the channel from a managed root turn", params: {}, turn: "managed-root" },
    {
      name: "another thread from a managed root turn",
      params: { threadId: "1712349999.000100" },
      turn: "managed-root",
      denied: true,
    },
    {
      name: "an edit of a message elsewhere from a managed root turn",
      action: "edit",
      params: { messageId: "1712349999.000200", message: "edited" },
      turn: "managed-root",
      denied: true,
    },
    // A top-level turn is bound to the channel, which keeps the threads nested in it.
    { name: "the channel from a top-level turn", params: {}, turn: "top-level" },
    {
      name: "an edit of a message in a thread from a top-level turn",
      action: "edit",
      params: { messageId: "1712349999.000200", message: "edited" },
      turn: "top-level",
    },
    {
      name: "a reaction to a message in a thread from a top-level turn",
      action: "react",
      params: { messageId: "1712349999.000200", emoji: "eyes" },
      turn: "top-level",
    },
    {
      name: "a thread under the current message from a top-level turn",
      params: { threadId: "1712345688.654321" },
      turn: "top-level",
    },
    {
      name: "another thread from a top-level turn",
      params: { threadId: "1712349999.000100" },
      turn: "top-level",
    },
    // `/tools/invoke` can bind the channel and the thread through separate headers. Without a
    // reply mode, a bare send from there is posted at the channel's top level.
    {
      name: "the bound thread id from a header-bound call",
      params: { threadId: "1712345678.123456" },
      turn: "headers",
    },
    { name: "the channel from a header-bound call", params: {}, turn: "headers", denied: true },
  ])("judges a restricted Slack turn's send to $name", async (scenario) => {
    const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
      pluginId: "slack",
      artifactBasename: "channel-plugin-api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
    );
    const cfg: OpenClawConfig = {
      channels: { slack: { botToken: "xoxb-test", appToken: "xapp-test" } },
    };
    const thread = "1712345678.123456";
    const currentMessageId = "1712345688.654321";
    // A turn's context comes from Slack's own builder; core adds the current message id.
    const toolContext =
      scenario.turn === "headers"
        ? { currentChannelId: "channel:C123", currentThreadTs: thread }
        : {
            ...slackPlugin.threading?.buildToolContext?.({
              cfg,
              context: {
                To: "channel:C123",
                ChatType: "channel",
                CurrentMessageId: currentMessageId,
                ...(scenario.turn === "top-level"
                  ? {}
                  : scenario.turn === "managed-root"
                    ? { MessageThreadId: currentMessageId, ReplyToMode: "off" as const }
                    : { MessageThreadId: thread }),
              },
            }),
            currentMessageId,
          };
    const outcomes: string[] = [];
    for (const crossContext of [
      {},
      { confineChatTypes: ["channel" as const] },
      { allowWithinProvider: false },
    ]) {
      const run = runMessageAction({
        cfg: { ...cfg, tools: { message: { crossContext } } },
        action: scenario.action ?? "send",
        params: {
          channel: "slack",
          target: "channel:C123",
          message: "thread probe",
          ...scenario.params,
        },
        toolContext: {
          ...toolContext,
          currentChannelProvider: "slack",
          currentChatType: "channel",
          skipCrossContextDecoration: true,
        },
        // Edits and deletes also pass the delegated read gate, which needs the requester's account.
        requesterAccountId: "default",
        dryRun: true,
      });
      outcomes.push(
        await run.then(
          () => "allowed",
          (error: unknown) =>
            error instanceof MessageActionDeniedError &&
            (!scenario.deniedAt || error.message.includes(scenario.deniedAt))
              ? error.reasonCode
              : String(error),
        ),
      );
    }
    // Without a restriction every send is planned where it asked to go.
    const expected = scenario.denied ? "message_cross_context_denied" : "allowed";
    expect(outcomes).toEqual(["allowed", expected, expected]);
  });

  // Matrix also carries the thread apart from the room target, and a send that opts out of the
  // inherited thread reaches the room timeline.
  it.each<{
    name: string;
    action?: ChannelMessageActionName;
    params: Record<string, unknown>;
    denied?: boolean;
  }>([
    { name: "the room inheriting the current thread", params: {} },
    { name: "another thread in the room", params: { threadId: "$other" }, denied: true },
    { name: "the room timeline through topLevel", params: { topLevel: true }, denied: true },
    {
      name: "the room timeline through a null thread id",
      params: { threadId: null },
      denied: true,
    },
    // Matrix edits and reacts by room and event id, whatever thread holds the event.
    {
      name: "an edit of an event in another thread",
      action: "edit",
      params: { messageId: "$elsewhere", message: "edited" },
      denied: true,
    },
    {
      name: "a reaction to an event in another thread",
      action: "react",
      params: { messageId: "$elsewhere", emoji: "ok" },
      denied: true,
    },
    // Matrix votes on `pollId` ahead of `messageId`.
    {
      name: "a vote on a poll in another thread beside the turn's own event",
      action: "poll-vote",
      params: { pollId: "$elsewhere", messageId: "$current", pollOptionId: "a1" },
      denied: true,
    },
  ])(
    "judges a confined Matrix thread turn's request for $name",
    async ({ action, params, denied }) => {
      const { matrixPlugin } = await loadBundledPluginFacade<{ matrixPlugin: ChannelPlugin }>({
        pluginId: "matrix",
        artifactBasename: "channel-plugin-api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "matrix", plugin: matrixPlugin, source: "test" }]),
      );
      const cfg: OpenClawConfig = {
        channels: {
          matrix: {
            homeserver: "https://matrix.example.org",
            accessToken: "test",
            userId: "@bot:example.org",
          },
        },
        tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
      };
      const send = runMessageAction({
        cfg,
        action: action ?? "send",
        params: {
          channel: "matrix",
          target: "room:!abc:example.org",
          message: "probe",
          ...params,
        },
        toolContext: {
          ...matrixPlugin.threading?.buildToolContext?.({
            cfg,
            context: { To: "room:!abc:example.org", MessageThreadId: "$root" },
          }),
          currentChannelProvider: "matrix",
          currentChatType: "group",
          currentMessageId: "$current",
        },
        requesterAccountId: "default",
        dryRun: true,
      });
      if (denied) {
        await expect(send).rejects.toMatchObject({ reasonCode: "message_cross_context_denied" });
        return;
      }
      await expect(send).resolves.toMatchObject({ channel: "matrix" });
    },
  );

  // Teams posts a bare send at the channel's top level when the route's reply style says so, and
  // its thread resolver then reports no thread for it.
  it.each([
    { replyStyle: "thread" as const, threadId: undefined, denied: false },
    { replyStyle: "top-level" as const, threadId: undefined, denied: true },
    { replyStyle: "top-level" as const, threadId: "1700000000001", denied: false },
  ])(
    "judges a confined Teams thread turn's send under the $replyStyle style with thread $threadId",
    async ({ replyStyle, threadId, denied }) => {
      const { msteamsPlugin } = await loadBundledPluginFacade<{ msteamsPlugin: ChannelPlugin }>({
        pluginId: "msteams",
        artifactBasename: "channel-plugin-api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "msteams", plugin: msteamsPlugin, source: "test" }]),
      );
      const cfg: OpenClawConfig = {
        channels: { msteams: { enabled: true, replyStyle } },
        tools: { message: { crossContext: { confineChatTypes: ["channel"] } } },
      };
      const target = "conversation:19:abc@thread.tacv2";
      const send = runMessageAction({
        cfg,
        action: "send",
        params: {
          channel: "msteams",
          target,
          message: "probe",
          ...(threadId ? { threadId } : {}),
        },
        toolContext: {
          ...msteamsPlugin.threading?.buildToolContext?.({
            cfg,
            context: { To: target, ChatType: "channel", MessageThreadId: "1700000000001" },
          }),
          currentChannelProvider: "msteams",
          currentMessageId: "1700000000002",
        },
        dryRun: true,
      });
      if (denied) {
        await expect(send).rejects.toMatchObject({ reasonCode: "message_cross_context_denied" });
        return;
      }
      await expect(send).resolves.toMatchObject({ kind: "send", channel: "msteams" });
    },
  );

  // Feishu replies to an explicit anchor ahead of any thread id, wherever that message is.
  it.each([
    { name: "the topic's root", replyTo: "om_root", denied: false },
    { name: "a message in a sibling topic", replyTo: "om_sibling", denied: true },
  ])("judges a confined Feishu topic turn's reply to $name", async ({ replyTo, denied }) => {
    const { feishuPlugin } = await loadBundledPluginFacade<{ feishuPlugin: ChannelPlugin }>({
      pluginId: "feishu",
      artifactBasename: "channel-plugin-api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "feishu", plugin: feishuPlugin, source: "test" }]),
    );
    const cfg: OpenClawConfig = {
      channels: { feishu: { appId: "cli_test", appSecret: "test" } },
      tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
    };
    const send = runMessageAction({
      cfg,
      action: "send",
      params: { channel: "feishu", target: "chat:oc_group", message: "probe", replyTo },
      toolContext: {
        ...feishuPlugin.threading?.buildToolContext?.({
          cfg,
          context: {
            To: "chat:oc_group",
            ChatType: "group",
            MessageThreadId: "om_root",
            CurrentMessageId: "om_trigger",
          },
        }),
        currentChannelProvider: "feishu",
      },
      dryRun: true,
    });
    if (denied) {
      await expect(send).rejects.toMatchObject({ reasonCode: "message_cross_context_denied" });
      return;
    }
    await expect(send).resolves.toMatchObject({ kind: "send", channel: "feishu" });
  });

  // A Feishu reply posts into the chat that holds its anchor, so a turn outside any thread can
  // name its own chat as the target and still reach another chat through the anchor.
  it.each([
    { name: "its own message", params: { replyTo: "om_trigger" } },
    { name: "a message in another chat", params: { replyTo: "om_elsewhere" }, denied: true },
    {
      name: "a thread under another chat's message",
      params: { threadId: "om_elsewhere" },
      denied: true,
    },
    {
      name: "another chat's message by thread-reply",
      action: "thread-reply" as const,
      params: { messageId: "om_elsewhere" },
      denied: true,
    },
    {
      name: "a message in another chat when unconfined",
      params: { replyTo: "om_elsewhere" },
      unconfined: true,
    },
  ])(
    "judges a top-level Feishu group turn's reply to $name",
    async ({ action = "send" as const, params, denied, unconfined }) => {
      const { feishuPlugin } = await loadBundledPluginFacade<{ feishuPlugin: ChannelPlugin }>({
        pluginId: "feishu",
        artifactBasename: "channel-plugin-api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "feishu", plugin: feishuPlugin, source: "test" }]),
      );
      const cfg: OpenClawConfig = {
        channels: { feishu: { appId: "cli_test", appSecret: "test" } },
        ...(unconfined
          ? {}
          : { tools: { message: { crossContext: { confineChatTypes: ["group"] } } } }),
      };
      const send = runMessageAction({
        cfg,
        action,
        params: { channel: "feishu", target: "chat:oc_group", message: "probe", ...params },
        toolContext: {
          ...feishuPlugin.threading?.buildToolContext?.({
            cfg,
            context: {
              To: "chat:oc_group",
              NativeChannelId: "oc_group",
              ChatType: "group",
              CurrentMessageId: "om_trigger",
            },
          }),
          currentChannelProvider: "feishu",
        },
        dryRun: true,
      });
      if (denied) {
        await expect(send).rejects.toMatchObject({
          reasonCode: "message_cross_context_denied",
          message: expect.stringContaining('reply to message="om_elsewhere"'),
        });
        return;
      }
      await expect(send).resolves.toMatchObject({ kind: "send", channel: "feishu" });
    },
  );

  // Discord sends a sticker into the thread a thread id names, otherwise to its target channel.
  it.each([
    { name: "its own channel", target: "channel:111", threadId: undefined, denied: false },
    { name: "a thread of its own channel", target: "channel:111", threadId: "222", denied: true },
    { name: "another channel", target: "channel:999", threadId: "222", denied: true },
  ])(
    "judges a restricted Discord channel turn's sticker to $name",
    async ({ target, threadId, denied }) => {
      const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
        pluginId: "discord",
        artifactBasename: "channel-plugin-api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "discord", plugin: discordPlugin, source: "test" }]),
      );
      const sticker = runMessageAction({
        cfg: {
          channels: { discord: { token: "test" } },
          tools: { message: { crossContext: { allowWithinProvider: false } } },
        },
        action: "sticker",
        params: {
          channel: "discord",
          target,
          stickerId: ["123"],
          ...(threadId ? { threadId } : {}),
        },
        toolContext: {
          currentChannelProvider: "discord",
          currentChannelId: "channel:111",
          currentChatType: "channel",
        },
        dryRun: true,
      });
      if (denied) {
        await expect(sticker).rejects.toMatchObject({ reasonCode: "message_cross_context_denied" });
        return;
      }
      await expect(sticker).resolves.toMatchObject({ channel: "discord" });
    },
  );

  // Without a restriction that judges the thread, a canonical `threadId: null` keeps the send at the
  // top level beside a legacy `thread_id`, which is dropped; with one, the pair is refused.
  it.each([
    { name: "sends at the top level without a restriction", crossContext: {} },
    {
      name: "is refused under confinement",
      crossContext: { confineChatTypes: ["channel" as const] },
      refused: true,
    },
    {
      name: "is refused with allowWithinProvider false",
      crossContext: { allowWithinProvider: false },
      refused: true,
    },
  ])("a thread turn's threadId null beside thread_id $name", async ({ crossContext, refused }) => {
    const sendText = vi.fn().mockResolvedValue({ channel: "testchat", messageId: "m1" });
    const plugin: ChannelPlugin = {
      ...createOutboundTestPlugin({
        id: "testchat",
        outbound: { deliveryMode: "direct", sendText },
      }),
      threading: { resolveAutoThreadId: ({ toolContext }) => toolContext?.currentThreadTs },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "testchat", source: "test", plugin }]));
    const send = runMessageAction({
      cfg: {
        channels: { testchat: { enabled: true } },
        tools: { message: { crossContext } },
      } as OpenClawConfig,
      action: "send",
      params: {
        channel: "testchat",
        target: "channel:C1",
        message: "top-level probe",
        threadId: null,
        thread_id: "T9",
      },
      toolContext: {
        currentChannelProvider: "testchat",
        currentChannelId: "channel:C1",
        currentThreadTs: "T1",
        currentMessageId: "M1",
        currentChatType: "channel",
        skipCrossContextDecoration: true,
      },
      dryRun: false,
    });
    if (refused) {
      await expect(send).rejects.toThrow("conflicting thread id values");
      expect(sendText).not.toHaveBeenCalled();
      return;
    }
    await expect(send).resolves.toMatchObject({ kind: "send", to: "channel:C1" });
    expect(mockFirstRecordArg(sendText, "send text").threadId ?? null).toBeNull();
  });

  // Telegram changes a message by chat and message id, whatever topic holds it. From a topic turn
  // its handler changes an earlier message only once a provider-observed binding puts it in that
  // topic (#112794), so a restriction leaves that check to the handler.
  it("leaves a restricted Telegram topic turn's message changes to its topic binding", async () => {
    await withOpenClawTestState(
      { label: "telegram-topic-mutations", layout: "state-only" },
      async () => {
        const [{ telegramPlugin }, { setTelegramRuntime }, telegramTest] = await Promise.all([
          loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
            pluginId: "telegram",
            artifactBasename: "api.ts",
          }),
          loadBundledPluginFacade<{ setTelegramRuntime: (runtime: PluginRuntime) => void }>({
            pluginId: "telegram",
            artifactBasename: "runtime-setter-api.ts",
          }),
          loadBundledPluginFacade<TelegramTestApi>({
            pluginId: "telegram",
            artifactBasename: "test-api.ts",
          }),
        ]);
        setTelegramRuntime(
          createPluginRuntimeMock({
            state: {
              openKeyedStore: (options) => createPluginStateKeyedStoreForTests("telegram", options),
            },
          }),
        );
        const botApiCalls: Array<Record<string, unknown>> = [];
        const server = createServer((request, response) => {
          void buffer(request).then((body) => {
            const fields = JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>;
            botApiCalls.push(fields);
            // An edited topic message comes back with its topic, which Telegram records again.
            const result = request.url?.endsWith("/editMessageText")
              ? {
                  message_id: fields.message_id,
                  message_thread_id: 42,
                  is_topic_message: true,
                  date: 1,
                  chat: { id: Number(fields.chat_id), type: "supergroup", is_forum: true },
                  text: fields.text,
                }
              : true;
            response.setHeader("content-type", "application/json");
            response.setHeader("connection", "close");
            response.end(JSON.stringify({ ok: true, result }));
          });
        });
        await new Promise<void>((resolve) => {
          server.listen(0, "127.0.0.1", resolve);
        });
        const handleAction = vi.fn(telegramPlugin.actions!.handleAction!);
        try {
          const { port } = server.address() as AddressInfo;
          const cfg: OpenClawConfig = {
            channels: {
              telegram: { botToken: "123:test", apiRoot: `http://127.0.0.1:${port}` },
            },
          };
          const cache = telegramTest.createTelegramMessageCache({
            scope: telegramTest.resolveTelegramMessageCacheScope(
              resolveStorePath(cfg.session?.store, { agentId: "main" }),
            ),
          });
          // One chat per action: Telegram spaces calls into the same group a second apart.
          const actions = [
            ["edit", -1001234567890],
            ["delete", -1001234567891],
            ["react", -1001234567892],
          ] as const;
          for (const [, chatId] of actions) {
            // 500 was seen in the turn's topic; 600 was cached without a topic binding.
            for (const [id, observed] of [
              [500, true],
              [600, false],
            ] as const) {
              await cache.record({
                accountId: "default",
                chatId,
                msg: {
                  message_id: id,
                  message_thread_id: 42,
                  is_topic_message: true,
                  date: 1,
                  chat: { id: chatId, type: "supergroup", title: "QA", is_forum: true },
                  text: "earlier",
                },
                threadId: 42,
                ...(observed ? { providerObservedThread: { scope: "forum", id: 42 } } : {}),
              });
            }
          }
          const register = (origin?: "bundled") =>
            setActivePluginRegistry(
              createTestRegistry([
                {
                  pluginId: "telegram",
                  plugin: {
                    ...telegramPlugin,
                    actions: { ...telegramPlugin.actions!, handleAction },
                  },
                  source: "test",
                  ...(origin ? { origin } : {}),
                },
              ]),
            );
          const change = (params: {
            action: (typeof actions)[number][0];
            chatId: number;
            messageId: number;
            crossContext: NonNullable<
              NonNullable<OpenClawConfig["tools"]>["message"]
            >["crossContext"];
            binding?: { currentThreadTs?: string };
            targetTopic?: number;
            dryRun?: boolean;
            operator?: boolean;
          }) =>
            runMessageAction({
              cfg: { ...cfg, tools: { message: { crossContext: params.crossContext } } },
              action: params.action,
              params: {
                channel: "telegram",
                target: `${params.chatId}:topic:${params.targetTopic ?? 42}`,
                messageId: params.messageId,
                message: "edited",
                emoji: "👀",
              },
              toolContext: {
                currentChannelProvider: "telegram",
                currentChannelId: `telegram:${params.chatId}:topic:42`,
                ...(params.binding ?? { currentThreadTs: "42" }),
                currentMessageId: "77",
                currentChatType: "group",
              },
              ...(params.operator
                ? { conversationReadOrigin: "direct-operator" as const }
                : { requesterAccountId: "default" }),
              dryRun: params.dryRun ?? false,
            }).then(
              (result) =>
                (getToolResult(result)?.details as { ok?: boolean } | undefined)?.ok === false
                  ? "refused by Telegram"
                  : "changed",
              (error: unknown) =>
                error instanceof MessageActionDeniedError
                  ? error.reasonCode
                  : String(error).includes("provider-observed binding")
                    ? "refused by Telegram"
                    : String(error),
            );
          register("bundled");
          // Both restrictions and both binding shapes now leave an earlier message to Telegram.
          const planned: string[] = [];
          for (const crossContext of [
            { confineChatTypes: ["group" as const] },
            { allowWithinProvider: false },
          ]) {
            for (const binding of [{ currentThreadTs: "42" }, {}]) {
              for (const [action, chatId] of actions) {
                planned.push(
                  await change({
                    action,
                    chatId,
                    messageId: 500,
                    crossContext,
                    binding,
                    dryRun: true,
                  }),
                );
              }
            }
          }
          expect(planned).toEqual(Array.from({ length: 12 }, () => "changed"));
          // Delivered, Telegram changes the bound message and refuses the unbound one before the
          // Bot API is called.
          const outcomes: string[] = [];
          for (const [action, chatId] of actions) {
            for (const messageId of [500, 600]) {
              const calls = botApiCalls.length;
              const outcome = await change({
                action,
                chatId,
                messageId,
                crossContext: { confineChatTypes: ["group"] },
              });
              const reached = botApiCalls
                .slice(calls)
                .map((fields) => `${String(fields.chat_id)}/${String(fields.message_id)}`);
              outcomes.push(`${action} ${messageId}: ${outcome} [${reached.join(",")}]`);
            }
          }
          expect(outcomes).toEqual(
            actions.flatMap(([action, chatId]) => [
              `${action} 500: changed [${chatId}/500]`,
              `${action} 600: refused by Telegram []`,
            ]),
          );
          expect(handleAction).toHaveBeenCalledTimes(6);
          // A direct operator's change (`/tools/invoke` bound by its headers) reaches Telegram's
          // handler unchecked, so a confined one keeps the policy's rule; an unconfined one acts.
          const operatorOutcomes: string[] = [];
          for (const [confined, chatId] of [
            [true, -1001234567893],
            [false, -1001234567894],
          ] as const) {
            const calls = botApiCalls.length;
            const outcome = await change({
              action: "delete",
              chatId,
              messageId: 700,
              crossContext: confined ? { confineChatTypes: ["group"] } : {},
              operator: true,
            });
            const reached = botApiCalls
              .slice(calls)
              .map((fields) => `${String(fields.chat_id)}/${String(fields.message_id)}`);
            operatorOutcomes.push(`${outcome} [${reached.join(",")}]`);
          }
          expect(operatorOutcomes).toEqual([
            "message_cross_context_denied []",
            "changed [-1001234567894/700]",
          ]);
          // Another topic is still refused by the policy, and so is an earlier message through an
          // unverified registration, which keeps the policy's own rule.
          const restricted = { allowWithinProvider: false };
          const [[, chatId]] = actions;
          await expect(
            change({
              action: "edit",
              chatId,
              messageId: 500,
              crossContext: restricted,
              targetTopic: 43,
              dryRun: true,
            }),
          ).resolves.toBe("message_cross_context_denied");
          register();
          await expect(
            change({
              action: "edit",
              chatId,
              messageId: 500,
              crossContext: restricted,
              dryRun: true,
            }),
          ).resolves.toBe("message_cross_context_denied");
        } finally {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
          });
          telegramTest.clearTelegramRuntimeForTest();
          telegramTest.resetTelegramMessageCacheForTest();
        }
      },
    );
  });

  it("refuses a fractional Telegram thread id before the topic edit reaches the handler", async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: { ...telegramPlugin, actions: { ...telegramPlugin.actions, handleAction } },
        },
      ]),
    );
    const edit = runMessageAction({
      cfg: { channels: { telegram: { botToken: "123:test" } } },
      action: "topic-edit",
      params: { channel: "telegram", target: "-1001234567890", threadId: 42.5, name: "Renamed" },
      dryRun: false,
    });
    await expect(edit).rejects.toThrow("received a numeric threadId that is not an exact id");
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("drops a numeric channelId that disagrees with a Telegram topic target before the action runs", async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: { ...telegramPlugin, actions: { ...telegramPlugin.actions, handleAction } },
        },
      ]),
    );
    await runMessageAction({
      cfg: {
        channels: { telegram: { botToken: "123:test" } },
        tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
      },
      action: "topic-create",
      params: {
        channel: "telegram",
        target: "-1001234567890",
        channelId: -1009999999999,
        name: "New topic",
      },
      toolContext: {
        currentChannelProvider: "telegram",
        currentChannelId: "telegram:-1001234567890",
        currentChatType: "group",
      },
      dryRun: false,
    });
    const { params } = mockFirstRecordArg(handleAction, "handle action");
    expect(params).not.toHaveProperty("channelId");
    expect(params).toMatchObject({ to: "telegram:-1001234567890" });
  });

  it.each([
    [{ chatId: "-1009999999999" }, { chatId: "-1009999999999" }],
    [{ channel_id: "-1009999999999" }, {}],
  ])(
    "runs an unrestricted Telegram topic rename beside the current topic target with %j",
    async (alias, kept) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: { ...telegramPlugin, actions: { ...telegramPlugin.actions, handleAction } },
          },
        ]),
      );
      await runMessageAction({
        cfg: { channels: { telegram: { botToken: "123:test" } } },
        action: "topic-edit",
        params: {
          channel: "telegram",
          target: "-1001234567890:topic:42",
          threadId: "42",
          name: "Renamed",
          ...alias,
        },
        toolContext: {
          currentChannelProvider: "telegram",
          currentChannelId: "telegram:-1001234567890:topic:42",
          currentThreadTs: "42",
          currentChatType: "group",
        },
        dryRun: false,
      });
      const { params } = mockFirstRecordArg(handleAction, "handle action");
      expect(params).toEqual({
        channel: "telegram",
        name: "Renamed",
        target: "-1001234567890:topic:42",
        threadId: "42",
        to: "telegram:-1001234567890:topic:42",
        ...kept,
      });
    },
  );

  it("accepts Telegram numeric forum topic targets through plugin-owned grammar", async () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            outbound: {
              deliveryMode: "direct",
              sendText: vi.fn(),
            },
            messaging: {
              normalizeTarget: (raw) =>
                raw === "-1001234567890:topic:42" ? "telegram:-1001234567890:topic:42" : undefined,
              targetResolver: {
                looksLikeId: (raw) => raw === "-1001234567890:topic:42",
              },
            },
          }),
        },
      ]),
    );

    const result = await runMessageAction({
      cfg: {
        channels: {
          telegram: {
            botToken: "123:test",
          },
        },
      } as OpenClawConfig,
      action: "send",
      params: {
        channel: "telegram",
        target: "-1001234567890:topic:42",
        message: "topic hello",
      },
      dryRun: true,
    });

    if (result.kind !== "send") {
      throw new Error(`Expected send result, got ${result.kind}`);
    }
    const payload = result.payload as { dryRun?: boolean; to?: string };
    expect(result.to).toBe("telegram:-1001234567890:topic:42");
    expect(payload.to).toBe("telegram:-1001234567890:topic:42");
    expect(payload.dryRun).toBe(true);
  });

  it("uses best-effort delivery for implicit message-tool-only source replies", async () => {
    const sendText = registerSlackTextPlugin();

    const result = await runMessageAction({
      cfg: slackConfig,
      action: "send",
      params: {
        message: "visible source reply",
        bestEffort: false,
      },
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "channel:C123",
      },
      sessionKey: "agent:main:slack:channel:C123",
      sourceReplyDeliveryMode: "message_tool_only",
      dryRun: false,
    });

    expect(result.kind).toBe("send");
    expect(sendText).toHaveBeenCalledOnce();
  });

  it.each(["channel:agent:main:main"])(
    "rejects implicit delivery to internal session %s before sending",
    async (currentChannelId) => {
      const sendText = registerSlackTextPlugin();

      await expect(
        runMessageAction({
          cfg: slackConfig,
          action: "send",
          params: {
            channel: "slack",
            message: "do not deliver to a session key",
          },
          toolContext: {
            currentChannelProvider: "slack",
            currentChannelId,
          },
          sessionKey: "agent:main:subagent:worker",
          dryRun: false,
        }),
      ).rejects.toThrow(/requires a target/i);

      expect(sendText).not.toHaveBeenCalled();
    },
  );

  it("delivers to a real current conversation instead of an internal session channel", async () => {
    const sendText = registerSlackTextPlugin();

    const result = await runMessageAction({
      cfg: slackConfig,
      action: "send",
      params: {
        channel: "slack",
        message: "deliver to the actual conversation",
      },
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "agent:main:subagent:worker",
        currentMessagingTarget: "channel:C123",
      },
      sessionKey: "agent:main:subagent:worker",
      dryRun: false,
    });

    expect(result).toMatchObject({
      kind: "send",
      channel: "slack",
      to: "channel:C123",
    });
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      to: "channel:C123",
      text: "deliver to the actual conversation",
    });
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("preserves required delivery when message-tool-only sends target another conversation", async () => {
    const sendText = registerSlackTextPlugin();

    await expect(
      runMessageAction({
        cfg: slackConfig,
        action: "send",
        params: {
          target: "channel:C999",
          message: "explicit durable send",
          bestEffort: false,
        },
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "channel:C123",
        },
        sessionKey: "agent:main:slack:channel:C123",
        sourceReplyDeliveryMode: "message_tool_only",
        dryRun: false,
      }),
    ).rejects.toThrow("missing reconcileUnknownSend");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("preserves required delivery when message-tool-only sends to another explicit channel", async () => {
    const sendText = vi.fn().mockResolvedValue({
      channel: "telegram",
      messageId: "m1",
      chatId: "C999",
    });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            outbound: {
              deliveryMode: "direct",
              sendText,
            },
          }),
        },
      ]),
    );

    await expect(
      runMessageAction({
        cfg: {
          channels: {
            telegram: {
              enabled: true,
            },
          },
          tools: {
            message: {
              crossContext: {
                allowAcrossProviders: true,
              },
            },
          },
        } as OpenClawConfig,
        action: "send",
        params: {
          channel: "telegram",
          message: "explicit channel-only durable send",
          bestEffort: false,
        },
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "channel:C123",
        },
        sessionKey: "agent:main:slack:channel:C123",
        sourceReplyDeliveryMode: "message_tool_only",
        dryRun: false,
      }),
    ).rejects.toThrow("missing reconcileUnknownSend");
    expect(sendText).not.toHaveBeenCalled();
  });
});
