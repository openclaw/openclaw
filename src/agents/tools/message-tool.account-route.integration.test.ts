import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createMessageTool } from "./message-tool-execution.js";

vi.mock("../../infra/outbound/channel-resolution.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/channel-resolution.js")>();
  return {
    ...actual,
    resolveOutboundChannelPlugin: (
      params: Parameters<typeof actual.resolveOutboundChannelPlugin>[0],
    ) => (params.channel === "slack" ? undefined : actual.resolveOutboundChannelPlugin(params)),
  };
});

vi.mock("../../cli/command-secret-gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cli/command-secret-gateway.js")>();
  return {
    ...actual,
    resolveCommandSecretRefsViaGateway: (
      params: Parameters<typeof actual.resolveCommandSecretRefsViaGateway>[0],
    ) => actual.resolveCommandSecretRefsViaGateway({ ...params, localGatewayAbsent: true }),
  };
});

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
  vi.stubEnv("ACCOUNT_ROUTE_MISSING_TOKEN", undefined);
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it.each([
  {
    name: "destination default",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "signal",
    expected: "default",
    bound: true,
  },
  {
    name: "source-provider fallback",
    source: "signal",
    sourceAccount: "office",
    requested: "slack",
    channel: "signal",
    expected: "office",
    bound: true,
  },
  {
    name: "required fallback explicit",
    source: "signal",
    sourceAccount: "office",
    requested: "slack",
    channel: "signal",
    expected: "office",
    bound: true,
    required: true,
    omitTarget: false,
  },
  {
    name: "required fallback implicit",
    source: "signal",
    sourceAccount: "office",
    requested: "slack",
    channel: "signal",
    expected: "office",
    bound: true,
    required: true,
    omitTarget: true,
  },
  {
    name: "destination binding with an unresolved sibling",
    source: "telegram",
    sourceAccount: "ops",
    requested: "discord",
    channel: "discord",
    expected: "ops",
    bound: true,
  },
  {
    name: "destination default with an unresolved sibling",
    source: "telegram",
    sourceAccount: "ops",
    requested: "discord",
    channel: "discord",
    expected: "ops",
    bound: false,
  },
])(
  "sends through the selected account for $name",
  async ({
    source,
    sourceAccount,
    requested,
    channel,
    expected,
    bound,
    required = false,
    omitTarget = false,
  }) => {
    const sent: Array<string | undefined> = [];
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: channel,
        config: {
          listAccountIds: () => (channel === "signal" ? ["default", "office"] : ["ops", "broken"]),
          defaultAccountId: () => (channel === "signal" || bound ? "default" : "ops"),
          resolveAccount: (_cfg, accountId) => ({ accountId, enabled: true, configured: true }),
          isConfigured: () => true,
        },
      }),
      outbound: {
        deliveryMode: "direct",
        sendText: async ({ accountId }) => {
          sent.push(accountId ?? undefined);
          return { channel, messageId: "sent" };
        },
      },
      messaging: {
        normalizeTarget: (target) => target,
        targetResolver: { looksLikeId: () => true, hint: "target" },
      },
    };
    const config: OpenClawConfig = {
      plugins: { allow: [channel] },
      bindings: bound ? [{ agentId: "main", match: { channel: "discord", accountId: "ops" } }] : [],
      channels: {
        slack: { enabled: true },
        signal: { account: "+15555550101", accounts: { office: { account: "+15555550102" } } },
        discord: {
          defaultAccount: "ops",
          accounts: {
            ops: { token: "synthetic-ops-token" },
            broken: {
              token: { source: "env", provider: "default", id: "ACCOUNT_ROUTE_MISSING_TOKEN" },
            },
          },
        },
      },
    };
    setRuntimeConfigSnapshot(config);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: channel, source: "test", plugin }], { config }),
    );
    const tool = createMessageTool({
      config,
      agentId: "main",
      currentChannelProvider: source,
      currentChannelId: required ? "123456789012345678" : "source",
      sourceReplyDeliveryMode: required ? "message_tool_only" : undefined,
      agentAccountId: sourceAccount,
    });
    const sending = tool.execute("send", {
      action: "send",
      channel: requested,
      ...(!omitTarget ? { target: "123456789012345678" } : {}),
      bestEffort: required ? false : undefined,
      message: "account routing proof",
    });
    if (required) {
      await expect(sending).rejects.toThrow("missing reconcileUnknownSend");
      expect(sent).toEqual([]);
    } else {
      await sending;
      expect(sent).toEqual([expected]);
    }
  },
);
