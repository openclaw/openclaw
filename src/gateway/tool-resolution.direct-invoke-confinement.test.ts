import { afterEach, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const cfg: OpenClawConfig = {
  plugins: { enabled: false },
  channels: { telegram: { botToken: "123:test" } },
  tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
};
const chat = "telegram:-1001234567890";
const topicHints = {
  messageProvider: "telegram",
  agentTo: `${chat}:topic:42`,
  agentThreadId: "42",
};
// The headers can also name the chat and its topic separately; that binds the same topic.
const splitHints = { messageProvider: "telegram", agentTo: chat, agentThreadId: "42" };

afterEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
  clearRuntimeConfigSnapshot();
});

// `/tools/invoke` binds a call to a conversation through its headers; the bound
// topic's kind must reach the message tool so confinement applies as in a turn.
it.each([
  { name: "a sibling topic from a header-bound group call", hints: topicHints, topic: 99 },
  { name: "the bound topic itself", hints: topicHints, topic: 42, allowed: true },
  { name: "a topic from a call bound to no conversation", hints: {}, topic: 99, allowed: true },
  { name: "the parent chat from a call bound by chat and thread", hints: splitHints },
  {
    name: "the topic a call is bound to by chat and thread",
    hints: splitHints,
    topic: 42,
    allowed: true,
  },
])("judges a direct send to $name", async ({ hints, topic, allowed }) => {
  const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
    pluginId: "telegram",
    artifactBasename: "api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
  );
  setRuntimeConfigSnapshot(cfg);
  const { tools } = await resolveGatewayScopedTools({
    cfg,
    sessionKey: "agent:main:main",
    surface: "http",
    senderIsOwner: true,
    ...hints,
  });
  const message = tools.find((tool) => tool.name === "message");
  const send = message?.execute("direct-1", {
    action: "send",
    channel: "telegram",
    // A parent-chat send opts out of the inherited topic, as a top-level post would.
    ...(topic === undefined
      ? { target: chat, topLevel: true }
      : { target: `${chat}:topic:${topic}` }),
    message: "probe",
    dryRun: true,
  });
  if (allowed) {
    expect(JSON.stringify(await send)).toContain('"dryRun":true');
  } else {
    await expect(send).rejects.toThrow("confineChatTypes keeps group turns");
  }
});

// A header-bound call's kind is read from its target. Only a user target confirms it: a Slack
// `D...` id is a DM that reads as a channel, and a Matrix DM room reads as a room. An unconfirmed
// call is confined under any listed kind, and its refusal says why.
it.each([
  {
    name: "a Slack DM bound by its conversation id",
    channel: "slack",
    agentTo: "D0123456789",
    target: "channel:C0999999999",
    confine: ["direct" as const],
    reason: "could not be confirmed (its target reads as channel)",
  },
  {
    name: "a Slack channel bound by its id",
    channel: "slack",
    agentTo: "channel:C0123456789",
    target: "channel:C0999999999",
    confine: ["direct" as const],
    reason: "could not be confirmed (its target reads as channel)",
  },
  {
    name: "a Slack DM bound by its user",
    channel: "slack",
    agentTo: "user:U0123456789",
    target: "channel:C0999999999",
    confine: ["channel" as const],
  },
  {
    name: "a Matrix room bound by its room id",
    channel: "matrix",
    agentTo: "room:!dm:example.org",
    target: "room:!other:example.org",
    confine: ["direct" as const],
    reason: "could not be confirmed (its target reads as channel)",
  },
])("judges a send from $name", async ({ channel, agentTo, target, confine, reason }) => {
  const [{ slackPlugin }, { matrixPlugin }] = await Promise.all([
    loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
      pluginId: "slack",
      artifactBasename: "channel-plugin-api.ts",
    }),
    loadBundledPluginFacade<{ matrixPlugin: ChannelPlugin }>({
      pluginId: "matrix",
      artifactBasename: "channel-plugin-api.ts",
    }),
  ]);
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "slack", plugin: slackPlugin, source: "test" },
      { pluginId: "matrix", plugin: matrixPlugin, source: "test" },
    ]),
  );
  const boundCfg: OpenClawConfig = {
    plugins: { enabled: false },
    channels: {
      slack: { botToken: "xoxb-test", appToken: "xapp-test" },
      matrix: {
        homeserver: "https://matrix.example.org",
        accessToken: "test",
        userId: "@bot:example.org",
      },
    },
    tools: { message: { crossContext: { confineChatTypes: confine } } },
  };
  setRuntimeConfigSnapshot(boundCfg);
  const { tools } = await resolveGatewayScopedTools({
    cfg: boundCfg,
    sessionKey: "agent:main:main",
    surface: "http",
    senderIsOwner: true,
    messageProvider: channel,
    agentTo,
  });
  const send = tools
    .find((tool) => tool.name === "message")
    ?.execute("direct-1", { action: "send", channel, target, message: "probe", dryRun: true });
  if (reason) {
    await expect(send).rejects.toThrow(reason);
  } else {
    expect(JSON.stringify(await send)).toContain('"dryRun":true');
  }
});
