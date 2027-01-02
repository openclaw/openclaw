import { afterEach, expect, it } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDefaultProactiveJob } from "../../cron/default-proactive-job.js";
import { saveProactiveJobsForTest } from "../../cron/proactive-job.test-support.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { getStatusSummary } from "../../status/summary.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  hasResolvableProactiveOwnerRoute,
  resolveProactiveDeliveryTargetWithSessionRoute,
} from "./targets.js";

const registrySnapshot = captureActivePluginRegistrySnapshot();
const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
  pluginId: "telegram",
  artifactBasename: "api.ts",
});
const { twitchPlugin } = await loadBundledPluginFacade<{ twitchPlugin: ChannelPlugin }>({
  pluginId: "twitch",
  artifactBasename: "api.ts",
});
const telegramRegistry = createTestRegistry([
  { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
]);

it("preserves the remembered channel's priority for global-only owner lists", async () => {
  const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
    pluginId: "discord",
    artifactBasename: "api.ts",
  });
  const cfg: OpenClawConfig = {
    commands: { ownerAllowFrom: ["telegram:123456789", "discord:user:987654321098765432"] },
    channels: {
      telegram: { botToken: "telegram-token" },
      discord: { token: "discord-token" },
    },
  };
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
      { pluginId: "discord", plugin: discordPlugin, source: "test" },
    ]),
  );
  expect(
    await resolveProactiveDeliveryTargetWithSessionRoute({
      cfg,
      agentId: "main",
      entry: {
        sessionId: "remembered-discord-owner",
        updatedAt: 1,
        chatType: "direct",
        delivery: {
          kind: "external",
          route: {
            channel: "discord",
            accountId: "default",
            target: { to: "user:987654321098765432" },
          },
          context: { channel: "discord", accountId: "default", to: "user:987654321098765432" },
          origin: { provider: "discord", accountId: "default", to: "user:987654321098765432" },
        },
      },
    }),
  ).toMatchObject({ channel: "discord", to: "user:987654321098765432", chatType: "direct" });
});

afterEach(() => restoreActivePluginRegistrySnapshot(registrySnapshot));

it("routes a configured owner through the selected account without reusing another account's DM", async () => {
  const cfg: OpenClawConfig = {
    commands: { ownerAllowFrom: ["account:telegram:secondary:1234567890"] },
    channels: {
      telegram: {
        accounts: {
          primary: { botToken: "primary-token" },
          secondary: { botToken: "secondary-token" },
        },
      },
    },
  };
  setActivePluginRegistry(telegramRegistry);
  expect(
    await resolveProactiveDeliveryTargetWithSessionRoute({ cfg, agentId: "main" }),
  ).toMatchObject({
    channel: "telegram",
    accountId: "secondary",
    to: "telegram:1234567890",
    chatType: "direct",
  });
  expect(await hasResolvableProactiveOwnerRoute({ cfg, policy: { accountId: "primary" } })).toBe(
    false,
  );
});

it.each([
  {
    name: "earlier account owner",
    owners: ["account:telegram:secondary:222", "telegram:111"],
    accountId: "secondary",
    to: "telegram:222",
  },
  {
    name: "earlier global owner",
    owners: ["telegram:111", "account:telegram:secondary:222"],
    accountId: "primary",
    to: "telegram:111",
  },
  {
    name: "explicit account policy",
    owners: ["account:telegram:secondary:222", "telegram:111"],
    policy: { accountId: "primary" },
    accountId: "primary",
    to: "telegram:111",
  },
  {
    name: "global owner without a session",
    owners: ["telegram:111", "account:telegram:secondary:222"],
    session: false,
    accountId: "primary",
    to: "telegram:111",
  },
  {
    name: "account owner without a session",
    owners: ["account:telegram:secondary:222", "telegram:111"],
    session: false,
    accountId: "secondary",
    to: "telegram:222",
  },
])(
  "preserves configured owner order for $name",
  async ({ owners, policy, session, accountId, to }) => {
    const cfg: OpenClawConfig = {
      commands: { ownerAllowFrom: owners },
      channels: {
        telegram: {
          defaultAccount: "primary",
          accounts: {
            primary: { botToken: "primary-token" },
            secondary: { botToken: "secondary-token" },
          },
        },
      },
    };
    setActivePluginRegistry(telegramRegistry);
    expect(
      await resolveProactiveDeliveryTargetWithSessionRoute({
        cfg,
        agentId: "main",
        policy,
        entry:
          session === false
            ? undefined
            : {
                sessionId: "owner-route-primary",
                updatedAt: 1,
                chatType: "direct",
                delivery: {
                  kind: "external",
                  route: {
                    channel: "telegram",
                    accountId: "primary",
                    target: { to: "telegram:111" },
                  },
                  context: { channel: "telegram", accountId: "primary", to: "telegram:111" },
                  origin: { provider: "telegram", accountId: "primary", to: "telegram:111" },
                },
              },
      }),
    ).toMatchObject({ channel: "telegram", accountId, to, chatType: "direct" });
  },
);

it.each([
  { scope: "active", name: "prefixed owner", ownerAllowFrom: ["telegram:1234567890"] },
  { scope: "scoped", name: "numeric owner", ownerAllowFrom: [1234567890] },
  { scope: "scoped", name: "channel allowFrom", allowFrom: ["1234567890"] },
])(
  "resolves $name through the $scope Telegram registry without session history",
  async ({ scope, ...owner }) => {
    const cfg: OpenClawConfig = {
      commands: { ownerAllowFrom: owner.ownerAllowFrom },
      channels: { telegram: { botToken: "test-token", allowFrom: owner.allowFrom } },
    };
    setActivePluginRegistry(scope === "active" ? telegramRegistry : createTestRegistry());
    await withPluginRuntimeRegistryScope(
      scope === "scoped" ? telegramRegistry : undefined,
      async () => {
        expect(await hasResolvableProactiveOwnerRoute({ cfg })).toBe(true);
        expect(
          await resolveProactiveDeliveryTargetWithSessionRoute({ cfg, agentId: "main" }),
        ).toMatchObject({ channel: "telegram", to: "telegram:1234567890", chatType: "direct" });
      },
    );
  },
);

it("keeps a Telegram direct owner when the remembered Twitch allowFrom is only a user id", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      twitch: {
        username: "bot",
        accessToken: "oauth:test",
        clientId: "cid",
        channel: "home",
        allowFrom: ["123456789"],
      },
      telegram: { botToken: "telegram-token", allowFrom: ["987654321"] },
    },
  };
  setActivePluginRegistry(
    createTestRegistry([
      { pluginId: "twitch", plugin: twitchPlugin, source: "test" },
      { pluginId: "telegram", plugin: telegramPlugin, source: "test" },
    ]),
  );
  expect(
    await resolveProactiveDeliveryTargetWithSessionRoute({
      cfg,
      agentId: "main",
      entry: {
        sessionId: "remembered-twitch",
        updatedAt: 1,
        chatType: "group",
        delivery: {
          kind: "external",
          route: {
            channel: "twitch",
            accountId: "default",
            target: { to: "home" },
          },
          context: { channel: "twitch", accountId: "default", to: "home" },
          origin: { provider: "twitch", accountId: "default", to: "home" },
        },
      },
    }),
  ).toMatchObject({ channel: "telegram", to: "telegram:987654321", chatType: "direct" });
});

it("does not promote a later Telegram allowFrom entry when the first is not direct", async () => {
  const cfg: OpenClawConfig = {
    channels: {
      telegram: {
        botToken: "telegram-token",
        allowFrom: ["accessGroup:operators", "987654321"],
      },
    },
  };
  setActivePluginRegistry(telegramRegistry);
  expect(
    await resolveProactiveDeliveryTargetWithSessionRoute({ cfg, agentId: "main" }),
  ).toMatchObject({ channel: "none", reason: "no-route" });
});

it("reports a scoped Telegram owner's heartbeat ready in the Gateway status summary", async () => {
  await withOpenClawTestState({ prefix: "heartbeat-owner-status-" }, async (state) => {
    const cfg: OpenClawConfig = {
      commands: { ownerAllowFrom: ["telegram:1234567890"] },
      channels: { telegram: { botToken: "test-token" } },
    };
    await saveProactiveJobsForTest(state.statePath("cron", "jobs.json"), [
      createDefaultProactiveJob(cfg, "main", Date.now()),
    ]);
    setActivePluginRegistry(createTestRegistry());
    await withPluginRuntimeRegistryScope(telegramRegistry, async () => {
      const summary = await getStatusSummary({ config: cfg, includeChannelSummary: false });
      expect(summary.heartbeat.agents).toEqual([
        expect.objectContaining({ agentId: "main", enabled: true, waitingForRoute: false }),
      ]);
    });
  });
});
