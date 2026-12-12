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
