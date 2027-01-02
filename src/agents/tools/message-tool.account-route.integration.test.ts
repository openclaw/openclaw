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
    ) =>
      params.channel === "signal" && !params.cfg?.plugins?.allow?.includes("signal")
        ? undefined
        : actual.resolveOutboundChannelPlugin(params),
  };
});

beforeEach(() => {
  resetPluginRuntimeStateForTest();
  vi.stubEnv("OPENCLAW_GATEWAY_URL", undefined);
  vi.stubEnv("OPENCLAW_GATEWAY_PORT", undefined);
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetPluginRuntimeStateForTest();
  vi.unstubAllEnvs();
});

it.each([
  {
    name: "Signal default for an unmatched source",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "signal",
    expected: "default",
  },
  {
    name: "Signal binding for an unmatched source",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "signal",
    expected: "office",
    bound: true,
  },
  {
    name: "disabled Signal default fallback",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "signal",
    expected: "default",
    fallbackDisabled: true,
  },
  {
    name: "disabled Signal bound fallback",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "signal",
    expected: "office",
    bound: true,
    fallbackDisabled: true,
  },
  {
    name: "matching enabled Signal sender",
    source: "telegram",
    sourceAccount: "ops",
    requested: "signal",
    channel: "signal",
    expected: "ops",
  },
  {
    name: "disabled inherited Signal sender",
    source: "telegram",
    sourceAccount: "ops",
    requested: "signal",
    channel: "signal",
    expected: "default",
    disabled: true,
  },
  {
    name: "Slack root sender retains the unlisted ID",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "slack",
    channel: "slack",
    expected: "dnd",
  },
  {
    name: "unavailable Signal retains the source sender",
    source: "slack",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "slack",
    expected: "dnd",
  },
  {
    name: "unavailable Signal keeps required explicit delivery",
    source: "slack",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "slack",
    expected: "dnd",
    required: true,
  },
  {
    name: "unavailable Signal keeps required implicit delivery",
    source: "slack",
    sourceAccount: "dnd",
    requested: "signal",
    channel: "slack",
    expected: "dnd",
    required: true,
    omitTarget: true,
  },
])(
  "routes $name",
  async ({
    source,
    sourceAccount,
    requested,
    channel,
    expected,
    bound = false,
    disabled = false,
    fallbackDisabled = false,
    required = false,
    omitTarget = false,
  }) => {
    const sent: Array<string | undefined> = [];
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: channel,
        config: {
          listAccountIds: () =>
            channel === "signal" ? ["default", "office", "ops"] : ["default", "alerts"],
          defaultAccountId: () => (channel === "signal" ? "default" : "alerts"),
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
      bindings: bound
        ? [{ agentId: "main", match: { channel: "signal", accountId: "office" } }]
        : [],
      channels: {
        signal: {
          account: "+15555550101",
          accounts: {
            default: { enabled: !(fallbackDisabled && !bound) },
            office: { account: "+15555550102", enabled: !(fallbackDisabled && bound) },
            ops: { account: "+15555550103", enabled: !disabled },
          },
        },
        slack: {
          enabled: true,
          botToken: "synthetic-root-token",
          defaultAccount: "alerts",
          accounts: { alerts: { botToken: "synthetic-alerts-token" } },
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
      agentAccountId: sourceAccount,
      currentChannelId: "123456789012345678",
      sourceReplyDeliveryMode: required ? "message_tool_only" : undefined,
    });
    const sending = tool.execute("send", {
      action: "send",
      channel: requested,
      ...(!omitTarget ? { target: "123456789012345678" } : {}),
      bestEffort: required ? false : undefined,
      message: "account routing proof",
    });
    if (fallbackDisabled) {
      await expect(sending).rejects.toThrow(
        `Account "${expected}" for channel signal is disabled.`,
      );
      expect(sent).toEqual([]);
    } else if (required) {
      await expect(sending).rejects.toThrow("missing reconcileUnknownSend");
      expect(sent).toEqual([]);
    } else {
      await sending;
      expect(sent).toEqual([expected]);
    }
  },
);
