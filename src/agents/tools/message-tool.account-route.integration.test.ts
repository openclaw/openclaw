import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  mintMessageActionTurnCapability,
  revokeMessageActionTurnCapability,
} from "../../gateway/message-action-turn-capability.js";
import { resolveMessageOperationAccountRoute } from "../../gateway/server-methods/send-account-route.js";
import type { GatewayRequestHandler } from "../../gateway/server-methods/types.js";
import * as runs from "../../infra/agent-run-registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createOperationalRunInstanceRef } from "../admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createMessageTool } from "./message-tool-execution.js";
import { messageGatewayContext } from "./message-tool-execution.test-support.js";

vi.mock("../../infra/outbound/channel-resolution.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../infra/outbound/channel-resolution.js")>();
  return {
    ...actual,
    resolveOutboundChannelPlugin: (
      params: Parameters<typeof actual.resolveOutboundChannelPlugin>[0],
    ) =>
      params.channel === "slack" && !params.cfg?.plugins?.allow?.includes("slack")
        ? undefined
        : actual.resolveOutboundChannelPlugin(params),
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
  vi.stubEnv("ACCOUNT_ROUTE_OPS_TOKEN", "synthetic-ops-token");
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
    name: "matching enabled destination",
    source: "telegram",
    sourceAccount: "ops",
    requested: "signal",
    channel: "signal",
    expected: "ops",
    bound: false,
  },
  {
    name: "disabled matching destination",
    source: "telegram",
    sourceAccount: "ops",
    requested: "signal",
    channel: "signal",
    expected: "default",
    bound: false,
    disabledMatchingAccount: true,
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
    name: "Slack root sender",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "slack",
    channel: "slack",
    expected: "dnd",
    bound: false,
  },
  {
    name: "source-less Slack binding",
    source: undefined,
    sourceAccount: undefined,
    requested: "slack",
    channel: "slack",
    expected: "ops",
    bound: true,
  },
  {
    name: "destination binding with an unresolved sibling",
    source: "telegram",
    sourceAccount: "dnd",
    requested: "discord",
    channel: "discord",
    expected: "ops",
    bound: true,
  },
  {
    name: "destination default with an unresolved sibling",
    source: "telegram",
    sourceAccount: "dnd",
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
    disabledMatchingAccount = false,
  }) => {
    const sent: Array<string | undefined> = [];
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: channel,
        config: {
          listAccountIds: () =>
            channel === "signal"
              ? ["default", "office", "ops"]
              : channel === "slack"
                ? ["default", "ops", "alerts"]
                : ["ops", "broken"],
          defaultAccountId: () =>
            channel === "slack" ? "alerts" : channel === "signal" || bound ? "default" : "ops",
          resolveAccount: (_cfg, accountId) => ({ accountId, enabled: true, configured: true }),
          isConfigured: () => true,
        },
      }),
      outbound: {
        deliveryMode: "direct",
        sendText: async ({ accountId, cfg }) => {
          if (
            channel === "slack" &&
            typeof (
              cfg.channels?.slack?.accounts?.[accountId ?? "default"]?.botToken ??
              cfg.channels?.slack?.botToken
            ) !== "string"
          ) {
            throw new Error("Selected Slack account token is unresolved");
          }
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
        ? [
            {
              agentId: "main",
              match: { channel: channel === "slack" ? "slack" : "discord", accountId: "ops" },
            },
          ]
        : [],
      channels: {
        slack: {
          enabled: true,
          botToken: "synthetic-root-token",
          defaultAccount: "alerts",
          accounts: {
            ops: {
              botToken: { source: "env", provider: "default", id: "ACCOUNT_ROUTE_OPS_TOKEN" },
            },
            alerts: { botToken: "synthetic-alerts-token" },
          },
        },
        signal: {
          account: "+15555550101",
          accounts: {
            office: { account: "+15555550102" },
            ops: { account: "+15555550103", enabled: !disabledMatchingAccount },
          },
        },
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

it.each([
  { name: "omitted Gateway account", sourceAccount: "source", defaultAccount: "ops" },
  { name: "matching Gateway sender", sourceAccount: "ops", defaultAccount: "alerts" },
])("gateway credential scope preserves $name", async ({ sourceAccount, defaultAccount }) => {
  const state = await createOpenClawTestState({
    env: {
      OPENCLAW_GATEWAY_URL: undefined,
      OPENCLAW_GATEWAY_PORT: undefined,
      OPENCLAW_GATEWAY_TOKEN: undefined,
    },
  });
  const operationalRunInstance = createOperationalRunInstanceRef("gateway-account-route");
  const authority = runs.claimAgentRunDelegatedAuthority(operationalRunInstance);
  const sessionKey = `agent:main:signal:${sourceAccount}:direct:+15555550199`;
  const delivered: string[] = [];
  const capability = mintMessageActionTurnCapability({
    agentId: "main",
    runId: operationalRunInstance.runId,
    sessionKey,
    requesterAccountId: sourceAccount,
    toolContext: { currentChannelProvider: "signal", currentChannelId: "+15555550199" },
  });
  try {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} }, defaults: { workspace: state.workspaceDir } },
      plugins: { allow: ["telegram"] },
      channels: {
        telegram: {
          enabled: true,
          defaultAccount,
          accounts: {
            ops: { botToken: "123456:synthetic-ops-token" },
            alerts: { botToken: "654321:synthetic-alerts-token" },
            broken: {
              botToken: { source: "env", provider: "default", id: "ACCOUNT_ROUTE_MISSING_TOKEN" },
            },
          },
        },
      },
    };
    const plugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: "telegram",
        config: {
          listAccountIds: () => ["ops", "alerts", "broken"],
          defaultAccountId: () => defaultAccount,
          resolveAccount: (_cfg, accountId) => ({ accountId, enabled: true, configured: true }),
          isConfigured: () => true,
        },
      }),
      actions: {
        describeMessageTool: () => ({ actions: ["send"] }),
        resolveExecutionMode: () => "gateway",
      },
      outbound: {
        deliveryMode: "direct",
        sendText: async () => {
          throw new Error("The Gateway owns this send");
        },
      },
      messaging: {
        normalizeTarget: (target) => target,
        targetResolver: { looksLikeId: () => true, hint: "target" },
      },
    };
    setRuntimeConfigSnapshot(config, config);
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin }], { config }),
    );
    const handler: GatewayRequestHandler = async ({ params, respond }) => {
      const args = asOptionalRecord(params.params) ?? {};
      if (sourceAccount === "source") {
        expect(params.accountId).toBeUndefined();
        expect(args.accountId).toBeUndefined();
      }
      const route = await resolveMessageOperationAccountRoute({
        cfg: config,
        channel: "telegram",
        plugin,
        accountIds: [params.accountId, args.accountId],
        conflictMessage: "conflicting test accounts",
      });
      delivered.push(route.effectiveAccountId);
      respond(true, {
        ok: true,
        channel: "telegram",
        accountId: route.effectiveAccountId,
        messageId: "gateway-sent",
      });
    };
    const context = messageGatewayContext(() => config, handler);
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey,
        operationalRunInstance,
        gatewayContextResolver: () => context,
        receiptAuthority: () => {
          if (runs.getActiveAgentRunDelegatedAuthority(operationalRunInstance) !== authority) {
            throw new Error("test run is no longer active");
          }
        },
      },
      () =>
        createMessageTool({
          config,
          agentId: "main",
          runId: operationalRunInstance.runId,
          agentSessionKey: sessionKey,
          messageActionTurnCapability: capability,
          currentChannelProvider: "signal",
          currentChannelId: "+15555550199",
          agentAccountId: sourceAccount,
        }).execute("gateway-send", {
          action: "send",
          channel: "telegram",
          target: "123456789",
          message: "gateway account proof",
        }),
    );
    expect(delivered).toEqual(["ops"]);
  } finally {
    revokeMessageActionTurnCapability(capability);
    runs.releaseAgentRunDelegatedAuthority(authority);
    clearRuntimeConfigSnapshot();
    await state.cleanup();
  }
});
