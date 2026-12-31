import { afterEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setActivePluginRegistry } from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../test-utils/channel-plugins.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";
import { handleToolsInvokeHttpRequest } from "./tools-invoke-http.js";
import { createToolsInvokeHttpTestServer } from "./tools-invoke-http.test-support.js";

// mock-isolation: The delegated setup turn runs past the source check observed here.
vi.mock("../agents/tools/in-process-gateway.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/in-process-gateway.js")>()),
  callInProcessGatewayTool: vi.fn(async () => ({ reply: "Configuration checked." })),
}));

const cfg: OpenClawConfig = {
  plugins: { enabled: false },
  channels: { telegram: { botToken: "123:test" } },
  tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
};
const chat = "telegram:-1001234567890";
const chatHints = { messageProvider: "telegram", agentTo: chat, agentThreadId: "42" };

afterEach(() => {
  setActivePluginRegistry(createTestRegistry([]));
  clearRuntimeConfigSnapshot();
});

it.each([
  {
    name: "another chat from a header-bound group call",
    hints: chatHints,
    target: "telegram:1001",
  },
  { name: "the bound chat", hints: chatHints, target: chat, allowed: true },
  {
    name: "another chat from a call bound to no conversation",
    hints: {},
    target: "telegram:1001",
    allowed: true,
  },
])("judges a direct send to $name", async ({ hints, target, allowed }) => {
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
    target,
    message: "probe",
    dryRun: true,
  });
  if (allowed) {
    expect(JSON.stringify(await send)).toContain('"dryRun":true');
  } else {
    await expect(send).rejects.toThrow("confineChatTypes keeps group turns");
  }
});

it.each([{ confined: false }, { confined: true }])(
  "resolves tools for a header its channel cannot parse (confined: $confined)",
  async ({ confined }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    const unreadable = "unreadable:header";
    const inferTargetChatType = vi.fn(({ to }: { to: string }) => {
      if (to === unreadable) {
        throw new Error("Unsupported target");
      }
      return telegramPlugin.messaging?.inferTargetChatType?.({ to });
    });
    const plugin: ChannelPlugin = {
      ...telegramPlugin,
      messaging: { ...telegramPlugin.messaging, inferTargetChatType },
    };
    setActivePluginRegistry(createTestRegistry([{ pluginId: "telegram", plugin, source: "test" }]));
    const headerCfg: OpenClawConfig = confined ? cfg : { ...cfg, tools: {} };
    setRuntimeConfigSnapshot(headerCfg);
    const resolving = resolveGatewayScopedTools({
      cfg: headerCfg,
      sessionKey: "agent:main:main",
      surface: "http",
      senderIsOwner: true,
      messageProvider: "telegram",
      agentTo: unreadable,
    });
    await expect(resolving).resolves.toHaveProperty("tools");
    expect(inferTargetChatType.mock.calls.some(([{ to }]) => to === unreadable)).toBe(confined);
    const message = (await resolving).tools.find((tool) => tool.name === "message");
    expect(message).toBeDefined();
    if (confined) {
      await expect(
        message?.execute("direct-1", {
          action: "send",
          channel: "telegram",
          target: chat,
          message: "probe",
          dryRun: true,
        }),
      ).rejects.toThrow("could not be confirmed (its target reads as unknown)");
    }
  },
);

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
    name: "a Slack DM bound by its user",
    channel: "slack",
    agentTo: "user:U0123456789",
    target: "channel:C0999999999",
    confine: ["channel" as const],
  },
])("judges a send from $name", async ({ channel, agentTo, target, confine, reason }) => {
  const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
    pluginId: "slack",
    artifactBasename: "channel-plugin-api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
  );
  const boundCfg: OpenClawConfig = {
    plugins: { enabled: false },
    channels: {
      slack: { botToken: "xoxb-test", appToken: "xapp-test" },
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

it("confines a group bound over HTTP under every address Feishu accepts for it", async () => {
  const { feishuPlugin } = await loadBundledPluginFacade<{ feishuPlugin: ChannelPlugin }>({
    pluginId: "feishu",
    artifactBasename: "channel-plugin-api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "feishu", plugin: feishuPlugin, source: "test" }]),
  );
  setRuntimeConfigSnapshot({
    plugins: { enabled: false },
    channels: { feishu: { appId: "cli_test", appSecret: "test" } },
    tools: { message: { crossContext: { confineChatTypes: ["group"] } } },
  });
  const server = createToolsInvokeHttpTestServer({
    handleToolsInvoke: handleToolsInvokeHttpRequest,
  });
  server.resetContext();
  const port = await server.listen();
  const sendToAnotherChat = async (boundTo: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/tools/invoke`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openclaw-message-channel": "feishu",
        "x-openclaw-message-to": boundTo,
      },
      body: JSON.stringify({
        tool: "message",
        args: {
          action: "broadcast",
          channel: "feishu",
          targets: ["chat:oc_other"],
          message: "probe",
          dryRun: true,
        },
      }),
    });
    const body = await response.text();
    return body.includes("confineChatTypes") ? "refused" : body.includes('"ok":true') || body;
  };
  try {
    const forms = ["", "feishu:", "lark:"].flatMap((provider) =>
      ["chat:oc_group", "group:oc_group", "oc_group"].map((id) => `${provider}${id}`),
    );
    const outcomes = [];
    for (const form of forms) {
      outcomes.push([form, await sendToAnotherChat(form)]);
    }
    expect(outcomes).toEqual(forms.map((form) => [form, "refused"]));
    expect(await sendToAnotherChat("feishu:user:ou_owner")).toBe(true);
  } finally {
    await server.close();
  }
});

it("confines a header-bound call by its target's kind without giving other tools that kind", async () => {
  const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
    pluginId: "slack",
    artifactBasename: "channel-plugin-api.ts",
  });
  setActivePluginRegistry(
    createTestRegistry([{ pluginId: "slack", plugin: slackPlugin, source: "test" }]),
  );
  const boundCfg: OpenClawConfig = {
    plugins: { enabled: false },
    channels: { slack: { botToken: "xoxb-test", appToken: "xapp-test" } },
    gateway: { tools: { allow: ["openclaw"] } },
    tools: { message: { crossContext: { confineChatTypes: ["direct"] } } },
  };
  setRuntimeConfigSnapshot(boundCfg);
  const { tools } = await resolveGatewayScopedTools({
    cfg: boundCfg,
    sessionKey: "agent:main:main",
    surface: "http",
    senderIsOwner: true,
    messageProvider: "slack",
    agentTo: "user:U0123456789",
  });
  const tool = (name: string) =>
    tools.find((candidate) => candidate.name === name) ?? expect.fail(`expected ${name}`);
  await expect(
    tool("message").execute("direct-1", {
      action: "send",
      channel: "slack",
      target: "channel:C0999999999",
      message: "probe",
      dryRun: true,
    }),
  ).rejects.toThrow("confineChatTypes keeps direct turns");
  const delegated = await tool("openclaw").execute("direct-2", {
    message: "Connect Linear.",
    connectMcpServer: "linear",
  });
  expect(delegated.details).toMatchObject({
    reply: expect.stringContaining("MCP sign-in was not started. Only the owner can connect"),
  });
});
