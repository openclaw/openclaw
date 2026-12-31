import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ChannelMessageActionName,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { runMessageAction } from "./message-action-runner.js";

function registerPlugin(plugin: ChannelPlugin) {
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: plugin.id, plugin, source: "test", origin: "bundled" }]),
  );
}

const outcomeOf = (run: Promise<unknown>) =>
  run.then(
    () => "allowed",
    (error: unknown) =>
      error instanceof MessageActionDeniedError &&
      error.reasonCode === "message_cross_context_denied"
        ? "denied"
        : String(error),
  );

const teams = "conversation:19:abc@thread.tacv2";
const sources = {
  telegram: {
    artifact: "api.ts",
    config: { botToken: "123:test" },
    context: {
      currentChannelId: "telegram:-1001:topic:42",
      currentThreadTs: "42",
      currentMessageId: "77",
    },
  },
  slack: {
    artifact: "channel-plugin-api.ts",
    config: { botToken: "xoxb-test", appToken: "xapp-test" },
    context: { currentChannelId: "channel:C123", currentThreadTs: "1712345678.123456" },
  },
  matrix: {
    artifact: "channel-plugin-api.ts",
    config: {
      homeserver: "https://matrix.example.org",
      accessToken: "test",
      userId: "@bot:example.org",
    },
    context: { currentChannelId: "room:!abc:example.org", currentThreadTs: "$root" },
  },
  msteams: {
    artifact: "channel-plugin-api.ts",
    config: { enabled: true },
    context: { currentChannelId: teams, currentThreadTs: "1700000000001" },
  },
  discord: {
    artifact: "channel-plugin-api.ts",
    config: { token: "test" },
    context: { currentChannelId: "channel:111" },
  },
  feishu: {
    artifact: "channel-plugin-api.ts",
    config: { appId: "cli_test", appSecret: "test" },
    context: { currentChannelId: "chat:oc_group", currentThreadTs: "om_root" },
  },
};

type Row = {
  channel: keyof typeof sources;
  name: string;
  action?: ChannelMessageActionName;
  params: Record<string, unknown>;
  confined: "allowed" | "denied";
};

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
    registerPlugin(
      createOutboundTestPlugin({
        id: "testchat",
        outbound: { deliveryMode: "direct", sendText: vi.fn(), sendMedia },
      }),
    );
    const outcome = await outcomeOf(
      runMessageAction({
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
      }),
    );
    const refused = confine && target === "channel:C2";
    expect(outcome).toBe(refused ? "denied" : "allowed");
    expect(sendMedia).toHaveBeenCalledTimes(refused ? 0 : 1);
  });

  it.each<Row>([
    {
      channel: "telegram",
      name: "a send to another topic of the group",
      params: { target: "-1001:topic:99" },
      confined: "allowed",
    },
    {
      channel: "telegram",
      name: "a send to the parent group",
      params: { target: "-1001", topLevel: true },
      confined: "allowed",
    },
    {
      channel: "telegram",
      name: "a send to an encoded direct topic beside another thread id",
      params: { target: "-1001:direct-topic:42", threadId: "99" },
      confined: "allowed",
    },
    {
      channel: "telegram",
      name: "a send to another group",
      params: { target: "-1002:topic:42" },
      confined: "denied",
    },
    {
      channel: "telegram",
      name: "a send to a DM",
      params: { target: "1001" },
      confined: "denied",
    },
    {
      channel: "telegram",
      name: "a topic rename beside another group's chatId",
      action: "topic-edit",
      params: { target: "-1001", threadId: "42", chatId: "-1002", name: "Renamed" },
      confined: "denied",
    },
    {
      channel: "telegram",
      name: "a reaction beside another group's chatId",
      action: "react",
      params: { target: "-1001", chatId: -1002, messageId: 77, emoji: "eyes" },
      confined: "denied",
    },
    {
      channel: "telegram",
      name: "a reaction whose numeric channelId names another group",
      action: "react",
      params: { channelId: -1002, messageId: 77, emoji: "eyes" },
      confined: "denied",
    },
    {
      channel: "slack",
      name: "a send to another thread",
      params: { target: "channel:C123", threadId: "1712349999.000100" },
      confined: "allowed",
    },
    {
      channel: "slack",
      name: "a send to a DM",
      params: { target: "user:U123" },
      confined: "denied",
    },
    {
      channel: "matrix",
      name: "a send to another thread",
      params: { target: "room:!abc:example.org", threadId: "$other" },
      confined: "allowed",
    },
    {
      channel: "matrix",
      name: "a vote beside another room's roomId",
      action: "poll-vote",
      params: {
        target: "room:!abc:example.org",
        roomId: "!other:example.org",
        pollId: "$poll",
        pollOptionId: "a1",
      },
      confined: "denied",
    },
    {
      channel: "msteams",
      name: "an upload to another thread",
      action: "upload-file",
      params: { target: `${teams};messageid=1700000000009`, filePath: "report.txt" },
      confined: "allowed",
    },
    {
      channel: "msteams",
      name: "an upload to another channel",
      action: "upload-file",
      params: { target: "conversation:19:other@thread.tacv2", filePath: "report.txt" },
      confined: "denied",
    },
    {
      channel: "msteams",
      name: "a send to a DM",
      params: { target: "user:00000000-0000-4000-8000-000000000001" },
      confined: "denied",
    },
    {
      channel: "discord",
      name: "a sticker to its own channel",
      action: "sticker",
      params: { target: "channel:111", stickerId: ["123"] },
      confined: "allowed",
    },
    {
      channel: "discord",
      name: "a send whose threadId names another channel",
      params: { target: "channel:111", threadId: "222" },
      confined: "denied",
    },
    {
      channel: "feishu",
      name: "a send outside its topic",
      params: { target: "chat:oc_group" },
      confined: "allowed",
    },
    {
      channel: "feishu",
      name: "a send to another chat",
      params: { target: "chat:oc_other" },
      confined: "denied",
    },
  ])("judges a $channel turn: $name", async ({ channel, action = "send", params, confined }) => {
    const { artifact, config, context } = sources[channel];
    const module = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
      pluginId: channel,
      artifactBasename: artifact,
    });
    registerPlugin(module[`${channel}Plugin`] ?? expect.fail(`missing ${channel} plugin`));
    const plan = (confineChatTypes: "group"[]) =>
      outcomeOf(
        runMessageAction({
          cfg: {
            channels: { [channel]: config },
            tools: { message: { crossContext: { confineChatTypes } } },
          },
          action,
          params: { channel, message: "probe", ...params },
          toolContext: {
            currentChannelProvider: channel,
            currentChatType: "group",
            skipCrossContextDecoration: true,
            ...context,
          },
          requesterAccountId: "default",
          dryRun: true,
        }),
      );
    expect(await plan([])).toBe("allowed");
    expect(await plan(["group"])).toBe(confined);
  });

  it.each(
    [undefined, false].flatMap((allowWithinProvider) =>
      [undefined, false].map((allowAcrossProviders) => ({
        allowWithinProvider,
        allowAcrossProviders,
      })),
    ),
  )("never permits more than %j does without it", async (switches) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    const testchat = createOutboundTestPlugin({
      id: "testchat",
      outbound: { deliveryMode: "direct", sendText: vi.fn() },
    });
    setActivePluginRegistry(
      createTestRegistry(
        [telegramPlugin, testchat].map((plugin) => ({
          pluginId: plugin.id,
          plugin,
          source: "test",
          origin: "bundled",
        })),
      ),
    );
    const within = switches.allowWithinProvider === false ? "denied" : "allowed";
    const across = switches.allowAcrossProviders === false ? "denied" : "allowed";
    const react = { action: "react" as const, messageId: 77, emoji: "eyes" };
    for (const { action = "send" as const, without, confined, ...params } of [
      { target: "-1001:topic:42", without: "allowed", confined: "allowed" },
      { target: "-1001:topic:99", without: within, confined: within },
      { target: "-1001", without: within, confined: within },
      { target: "-1002", without: within, confined: "denied" },
      {
        action: "edit" as const,
        messageId: 77,
        target: "-1001",
        chatId: "telegram:-1001",
        without: within,
        confined: within,
      },
      { ...react, target: "-1001:topic:99", without: "allowed", confined: "allowed" },
      { ...react, target: "-1002", without: "allowed", confined: "denied" },
      { channel: "testchat", target: "channel:C1", without: across, confined: "denied" },
    ]) {
      const plan = (confineChatTypes: "group"[]) =>
        outcomeOf(
          runMessageAction({
            cfg: {
              channels: { telegram: sources.telegram.config, testchat: { enabled: true } },
              tools: { message: { crossContext: { ...switches, confineChatTypes } } },
            } as OpenClawConfig,
            action,
            params: { channel: "telegram", message: "probe", ...params },
            toolContext: {
              currentChannelProvider: "telegram",
              currentChatType: "group",
              skipCrossContextDecoration: true,
              ...sources.telegram.context,
            },
            requesterAccountId: "default",
            dryRun: true,
          }),
        );
      expect([params.target, action, await plan([]), await plan(["group"])]).toEqual([
        params.target,
        action,
        without,
        confined,
      ]);
    }
  });
});
