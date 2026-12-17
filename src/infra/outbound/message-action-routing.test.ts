import { createRequireRecord } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jsonResult } from "../../agents/tools/common.js";
import type {
  ChannelMessageActionContext,
  ChannelPlugin,
} from "../../channels/plugins/types.public.js";
import { captureTelegramPostingRestrictions } from "../../channels/telegram-posting-restrictions.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import {
  createAlwaysConfiguredPluginConfig,
  createGatewayActionPlugin,
  messageActionRunnerMocks as mocks,
  resetMessageActionRunnerMocks,
  runMessageAction,
  setMessageActionTestPlugin as setTestPlugin,
  useActionHubPluginFixture,
  readFirstPluginCall,
  readLastPluginCall,
  createEnabledMessageActionConfig,
} from "./message-action-runner.test-helpers.js";
import {
  registerSessionBindingAdapterV2,
  unregisterSessionBindingAdapter,
} from "./session-binding-service.js";
import type { SessionBindingAdapterV2 } from "./session-binding.types.js";

type ActionInput = Parameters<typeof runMessageAction>[0];
type PluginActionInput = Omit<ActionInput, "cfg"> & { cfg?: OpenClawConfig };
function runPluginAction(channel: string, input: PluginActionInput) {
  return runMessageAction({
    cfg: createEnabledMessageActionConfig(channel),
    ...input,
    params: { channel, ...input.params },
  });
}

describe("runMessageAction plugin dispatch", () => {
  beforeEach(resetMessageActionRunnerMocks);

  it.each([
    ["send", "foreign"],
    ["send", undefined],
    ["poll", undefined],
    ["sticker", undefined],
  ] as const)(
    "refuses a foreign Telegram sender for %s (explicit: %s)",
    async (action, accountId) => {
      const handleAction = vi.fn(async () => jsonResult({ ok: true }));
      setTestPlugin(
        {
          ...createChannelTestPluginBase({
            id: "telegram",
            config: {
              ...createAlwaysConfiguredPluginConfig(),
              listAccountIds: () => ["foreign"],
              defaultAccountId: () => "foreign",
            },
          }),
          actions: {
            describeMessageTool: () => ({ actions: ["send", "poll", "sticker"] }),
            handleAction,
          },
        },
        "telegram",
        "bundled",
      );
      await expect(
        runPluginAction("telegram", {
          action,
          params: { target: "123", accountId, message: "canary" },
          telegramPostingRestrictions: [{ accountId: "foreign" }],
        }),
      ).rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
      expect(handleAction).not.toHaveBeenCalled();
    },
  );

  it("keeps Discord parent and thread bindings ahead of the fallback bot", async ({
    onTestFinished,
  }) => {
    const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
      pluginId: "discord",
      artifactBasename: "channel-plugin-api.ts",
    });
    setTestPlugin(discordPlugin, "discord", "bundled");
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    const parent = "100000000000000001";
    const thread = "100000000000000002";
    const other = "100000000000000003";
    const cfg: OpenClawConfig = {
      agents: { entries: { alpha: {} } },
      channels: {
        discord: {
          accounts: {
            shared: {},
            team: { token: "team-fixture" },
            topic: { token: "topic-fixture" },
          },
        },
      },
      bindings: [
        { agentId: "alpha", match: { channel: "discord", accountId: "shared" } },
        {
          agentId: "alpha",
          match: { channel: "discord", accountId: "team", peer: { kind: "channel", id: parent } },
        },
        {
          agentId: "alpha",
          match: { channel: "discord", accountId: "topic", peer: { kind: "channel", id: thread } },
        },
      ],
    };
    const { prepareMessageRoute } = await import("./message-action-routing.js");
    const select = async (target: string, threadId: string) =>
      (
        await prepareMessageRoute({
          input: { cfg, action: "send", params: {}, dryRun: true },
          agentId: "alpha",
          actionParams: { channel: "discord", target, threadId },
        })
      ).accountId;
    expect(await select("channel:" + parent, thread)).toBe("topic");
    expect(await select("channel:" + parent, other)).toBe("team");
    expect(await select("channel:" + other, "100000000000000004")).toBe("shared");
    const { bindDashboardDiscordRead } = await import("../../cron/discord-read-account.js");
    const accountFor = bindDashboardDiscordRead(cfg, "alpha", {
      version: 1,
      mode: "account",
      ownerAccountId: "default",
      ownerSessionKey: "agent:alpha:dashboard:watch",
      ownerOrigin: { kind: "control-ui" },
    });
    expect(accountFor?.("channel:" + parent)).toBe("team");
    expect(accountFor?.("channel:" + thread)).toBe("topic");
    expect(accountFor?.("channel:" + other)).toBe("shared");
  });

  it.for([
    ["-10099:42", { forceCoreDelivery: true }],
    ["-10099:topic:42", { requireQueuePersistence: true }],
  ] as const)(
    "keeps a scoped Telegram ID on core sends (%s)",
    async ([threadId, delivery], { onTestFinished }) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      setTestPlugin(telegramPlugin, "telegram", "bundled");
      onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
      const send = (target: string) =>
        runPluginAction("telegram", {
          cfg: { channels: { telegram: { botToken: "123456:fixture" } } },
          action: "send",
          ...delivery,
          params: { target, threadId, message: "Builds" },
        });
      mocks.executeSendAction.mockResolvedValueOnce({ handledBy: "core", payload: { ok: true } });
      await send("telegram:-10099");
      expect(mocks.executeSendAction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ threadId: "42" }),
      );
      await expect(send("-10100")).rejects.toThrow("scoped to the selected chat");
      expect(mocks.executeSendAction).toHaveBeenCalledOnce();
    },
  );

  it("forwards a single resolved topic identity for Gateway controls", async ({
    onTestFinished,
  }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.ts",
    });
    setTestPlugin(telegramPlugin, "telegram", "bundled");
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
    const close = (params: Record<string, string>) =>
      runPluginAction("telegram", {
        action: "thread-close",
        cfg: { channels: { telegram: { botToken: "123456:topic-fixture" } } },
        agentId: "main",
        conversationReadOrigin: "direct-operator",
        params: { target: "-1001:topic:77", ...params },
        gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
      });
    await expect(close({ to: "-1001:topic:78" })).rejects.toThrow("conflicting values");
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    await close({});
    expect(readLastPluginCall(mocks.callGatewayLeastPrivilege).params).toMatchObject({
      action: "thread-close",
      params: { target: "telegram:-1001:topic:77", to: "telegram:-1001:topic:77" },
    });
  });

  it.for(["-1001:topic:77", "-1001:77", "telegram:group:-1001:77", "tg:builds:group:-1001:77"])(
    "uses the effective topic to select the bound Telegram account before dispatch (%s)",
    async (buildsPeer, { onTestFinished }) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      setTestPlugin(telegramPlugin, "telegram", "bundled");
      onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
      const cfg: OpenClawConfig = {
        agents: { entries: { alpha: {} } },
        channels: {
          telegram: {
            accounts: {
              parent: { botToken: "123456:parent-fixture" },
              builds: {
                botToken: "123457:builds-fixture",
                actions: { manageForumTopics: true, deleteForumTopic: true },
              },
              releases: { botToken: "123458:releases-fixture", actions: { manageForumTopics: true } },
            },
          },
        },
        bindings: (
          [
            ["parent", "-1001"],
            ["builds", buildsPeer],
            ["releases", "-1001:topic:88"],
            ["releases", "-1002:topic:77"],
            ["builds", "-1002"],
          ] as const
        ).map(([accountId, id]) => ({
          agentId: "alpha",
          match: { channel: "telegram", accountId, peer: { kind: "group" as const, id } },
        })),
      };
      const { prepareMessageRoute } = await import("./message-action-routing.js");
      const select = async (
        action:
          | "send"
          | "poll"
          | "thread-close"
          | "thread-reopen"
          | "thread-delete"
          | "sticker"
          | "topic-create"
          | "topic-edit",
        target: string,
        ids?: number | Record<string, string | number | boolean | null | undefined>,
        accountId?: string,
        currentThreadTs?: string,
        conversationReadOrigin?: "direct-operator",
      ) => {
        const route = await prepareMessageRoute({
          input: {
            cfg,
            action,
            params: {},
            dryRun: true,
            conversationReadOrigin,
            toolContext: currentThreadTs
              ? {
                  currentChannelProvider: "telegram",
                  currentChannelId: "-1001:topic:" + currentThreadTs,
                  currentThreadTs,
                }
              : undefined,
          },
          agentId: "alpha",
          actionParams: {
            channel: "telegram",
            target,
            accountId,
            ...(typeof ids === "number" ? { threadId: ids } : ids),
          },
        });
        expect(route.params.accountId).toBe(route.accountId);
        return route.accountId;
      };
      for (const action of ["send", "poll", "sticker"] as const) {
        expect.soft(await select(action, "-1001", undefined, undefined, "77")).toBe("builds");
        expect
          .soft(await select(action, "-1001", { topLevel: true }, undefined, "77"))
          .toBe("parent");
        expect
          .soft(await select(action, "-1001", { threadId: null }, undefined, "77"))
          .toBe("parent");
        expect
          .soft(await select(action, "-1001", { messageThreadId: 88 }, undefined, "77"))
          .toBe("releases");
        expect
          .soft(await select(action, "-1001:topic:88", undefined, undefined, "77"))
          .toBe("releases");
      }
      expect.soft(await select("topic-create", "-1001", undefined, undefined, "77")).toBe("parent");
      expect.soft(await select("send", "-1001:77", 77)).toBe("builds");
      expect.soft(await select("send", "-1001:topic:77")).toBe("builds");
      expect.soft(await select("send", "-1001:77", 88)).toBe("releases");
      expect.soft(await select("send", "-1001:77", 99)).toBe("parent");
      expect.soft(await select("send", "-1001:direct-topic:77")).toBe("parent");
      expect(await select("send", "-1001:topic:77", 88)).toBe("releases");
      expect(await select("thread-close", "-1001", 88)).toBe("releases");
      expect(await select("sticker", "-1001:topic:88", 77)).toBe("builds");
      expect(await select("send", "-1001", 99)).toBe("parent");
      expect(await select("send", "-1001:topic:88")).toBe("releases");
      expect(await select("send", "-1001", 88, "builds")).toBe("builds");
      expect(await select("topic-create", "-1001", 88)).toBe("parent");
      expect.soft(await select("topic-create", "-1001:topic:77")).toBe("parent");
      expect.soft(await select("topic-create", "-1001:77", undefined, "releases")).toBe("releases");
      expect.soft(await select("topic-create", "-1001", { chatId: "-1002:topic:77" })).toBe("builds");
      for (const accountId of [undefined, "parent"]) {
        await expect(select("topic-edit", "-1001:direct-topic:77", 88, accountId)).rejects.toThrow("channel inbox");
      }
      expect.soft(await select("send", "-1001:77")).toBe("builds");
      expect.soft(await select("send", "telegram:-1001:topic:88")).toBe("releases");
      expect.soft(await select("thread-close", "-1001", { messageThreadId: 88 })).toBe("releases");
      expect.soft(await select("thread-reopen", "-1001", { message_thread_id: 77 })).toBe("builds");
      const native = { message_thread_id: 77 };
      await expect(select("thread-delete", "-1001", native)).rejects.toThrow(/unavailable/);
      await expect(select("thread-close", "-1001", 88, "parent")).rejects.toThrow(/unavailable/);
      expect.soft(await select("thread-delete", "-1001", native, undefined, undefined, "direct-operator")).toBe("builds");
      expect.soft(await select("topic-edit", "-1001", { messageThreadId: 88 })).toBe("releases");
      expect.soft(await select("topic-create", "-1001", { chatId: -1002 })).toBe("builds");
      for (const ids of [
        { chatId: "-1002", threadId: 77 },
        { chat_id: -1002, message_thread_id: 77 },
        { channelId: -1002, messageThreadId: 77 },
      ]) {
        expect.soft(await select("topic-edit", "-1001", ids)).toBe("releases");
        expect.soft(await select("topic-edit", "-1001", ids, "parent")).toBe("parent");
      }
      await expect(
        select("thread-close", "-1001", { messageThreadId: 88, threadId: 77 }),
      ).rejects.toThrow("Select one Telegram forum topic");
    },
  );

  it.each(["send", "topic-create"] as const)(
    "checks the effective Telegram preview account before %s",
    async (action) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "channel-plugin-api.ts",
      });
      setTestPlugin(telegramPlugin, "telegram", "bundled");
      const account = (botToken: string, enabled: boolean) => ({
        botToken,
        actions: { sendMessage: enabled, createForumTopic: enabled },
      });
      const { prepareMessageRoute } = await import("./message-action-routing.js");
      const preview = (accountId?: string) =>
        prepareMessageRoute({
          input: {
            cfg: {
              channels: {
                telegram: {
                  defaultAccount: "home",
                  accounts: {
                    home: account("432165:home-fixture", false),
                    work: account("432166:work-fixture", true),
                  },
                },
              },
            },
            action,
            params: {},
            dryRun: true,
            conversationReadOrigin: "direct-operator",
            cliThreadAction: action === "send" ? "thread-reply" : "thread-create",
            gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
          },
          agentId: "main",
          actionParams: {
            channel: "telegram",
            target: action === "send" ? "-1001:topic:23" : "-1001",
            accountId,
          },
        });
      try {
        await expect(preview()).rejects.toThrow("unavailable");
        await expect(preview("home")).rejects.toThrow("unavailable");
        await expect(preview("work")).resolves.toMatchObject({ accountId: "work", dryRun: true });
        expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
      } finally {
        setActivePluginRegistry(createTestRegistry([]));
      }
    },
  );

  it("posts to an unnamed Telegram group through a wildcard binding and refuses more-specific foreign destinations", async ({
    onTestFinished,
  }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.ts",
    });
    const delivered: Array<[ChannelMessageActionContext["accountId"], unknown]> = [];
    const handleAction = async ({ accountId, params }: ChannelMessageActionContext) => {
      delivered.push([accountId, params.to]);
      return jsonResult({ ok: true });
    };
    setTestPlugin(
      {
        ...telegramPlugin,
        actions: { describeMessageTool: () => ({ actions: ["send"] }), handleAction },
      },
      "telegram",
      "bundled",
    );
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    const match = { channel: "telegram", accountId: "foreign" };
    const adapter: SessionBindingAdapterV2 = {
      ...match,
      version: 2,
      assertCurrent: () => {},
      listBySession: () => [],
      listBySessionAsync: async () => [],
      resolveByConversation: () => null,
      resolveByConversationAsync: async () => null,
      inspectByConversationAsync: async () => null,
      inspectByConversationsAsync: async (refs) => ({
        bindings: refs.map(() => null),
        assertCurrent: () => {},
      }),
      touchAsync: async () => {},
    };
    registerSessionBindingAdapterV2(adapter);
    onTestFinished(() => unregisterSessionBindingAdapter({ ...match, adapter }));
    const cfg: OpenClawConfig = {
      agents: { entries: { alpha: {}, beta: {} } },
      channels: {
        telegram: {
          accounts: { foreign: { botToken: "123456:fixture" } },
          groups: { "*": { topics: { "9": { agentId: "beta" } } }, "-100402": {} },
          threadBindings: { enabled: false },
        },
      },
      bindings: [
        { agentId: "beta", match },
        { agentId: "alpha", match: { ...match, peer: { kind: "group", id: "*" } } },
        { agentId: "beta", match: { ...match, peer: { kind: "group", id: "-100400:topic:42" } } },
        { agentId: "beta", match: { ...match, peer: { kind: "group", id: "-100401" } } },
      ],
    };
    const telegramPostingRestrictions = await captureTelegramPostingRestrictions(cfg, "alpha");
    const post = (target: string) =>
      runPluginAction("telegram", {
        cfg,
        agentId: "alpha",
        action: "send",
        params: { target, message: "scheduled" },
        telegramPostingRestrictions,
      });

    await expect(post("-100300"), "delivery to the unnamed group -100300").resolves.toMatchObject({
      kind: "send",
    });
    await post("-100402:topic:9");
    for (const target of ["-100400:topic:42", "-100401:topic:7", "-100300:topic:9", "12345"]) {
      await expect(post(target)).rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
    }
    expect(delivered).toEqual([
      ["foreign", "telegram:-100300"],
      ["foreign", "telegram:-100402:topic:9"],
    ]);
  });

  describe("alias-based plugin action dispatch", () => {
    const { handleAction, plugin: actionHubPlugin } = useActionHubPluginFixture();
    const runHubAction = (input: PluginActionInput) =>
      runPluginAction("actionhub", { dryRun: false, ...input });
    it("guards chatId delivery aliases for unpin before plugin dispatch", async () => {
      const cfg = {
        channels: { actionhub: { enabled: true } },
        tools: { message: { crossContext: { allowWithinProvider: false } } },
      } as OpenClawConfig;
      const toolContext = {
        currentChannelProvider: "actionhub" as const,
        currentChannelId: "oc_current",
      };
      const runAlias = (target: string) =>
        runHubAction({
          cfg,
          action: "unpin",
          params: { messageId: "om_unpin", chatId: target },
          toolContext,
          conversationReadOrigin: "direct-operator",
        });

      await expect(runAlias("oc_foreign")).rejects.toThrow("Cross-context messaging denied");
      expect(handleAction).not.toHaveBeenCalled();

      await expect(runAlias("oc_current")).resolves.toMatchObject({
        kind: "action",
        action: "unpin",
      });
      expect(handleAction).toHaveBeenCalledOnce();
    });

    it("infers the trusted current target for resource-referenced edits", async () => {
      setTestPlugin(actionHubPlugin, "actionhub", "bundled");
      await runHubAction({
        action: "edit",
        params: { messageId: "om_123", text: "updated" },
        toolContext: {
          currentChannelProvider: "actionhub",
          currentChannelId: "actionhub:current",
        },
        defaultAccountId: "default",
        requesterAccountId: "default",
        conversationReadOrigin: "delegated",
      });

      expect(readLastPluginCall(handleAction)).toMatchObject({
        params: {
          messageId: "om_123",
          target: "actionhub:current",
          text: "updated",
          to: "actionhub:current",
        },
      });
    });

    it("uses capability authorization instead of ambient routing for local plugin actions", async () => {
      const ambientIdentity = {
        requesterAccountId: "forged-account",
        requesterSenderId: "forged-sender",
        toolContext: { currentChannelId: "forged-current", currentChannelProvider: "actionhub" },
      };

      await expect(
        runHubAction({
          ...ambientIdentity,
          action: "pin",
          params: { messageId: "om_123", target: "forged-current" },
          messageActionAuthorization: {},
        }),
      ).rejects.toThrow("requires the exact current conversation and account");
      expect(handleAction).not.toHaveBeenCalled();

      await runHubAction({
        ...ambientIdentity,
        action: "pin",
        params: { messageId: "om_123", target: "trusted-current" },
        defaultAccountId: "trusted-account",
        messageActionAuthorization: {
          requesterAccountId: "trusted-account",
          requesterSenderId: "trusted-sender",
          toolContext: {
            currentChannelId: "trusted-current",
            currentChannelProvider: "actionhub",
          },
        },
      });

      expect(readFirstPluginCall(handleAction)).toMatchObject({
        requesterAccountId: "trusted-account",
        requesterSenderId: "trusted-sender",
        toolContext: {
          currentChannelId: "trusted-current",
          currentChannelProvider: "actionhub",
        },
      });
    });

    it("preserves no-context owner Discord admin actions through the shared runner", async () => {
      const handleDiscordAction = vi.fn(async (ctx: ChannelMessageActionContext) => {
        const currentProvider = ctx.toolContext?.currentChannelProvider?.trim().toLowerCase();
        if (ctx.action === "channel-delete" && currentProvider && currentProvider !== "discord") {
          throw new Error("Discord guild admin actions require a trusted Discord sender identity.");
        }
        if (ctx.action === "channel-delete" && !currentProvider && ctx.senderIsOwner !== true) {
          throw new Error("Discord guild admin actions require a trusted Discord sender identity.");
        }
        return jsonResult({ ok: true, action: ctx.action });
      });
      const discordPlugin: ChannelPlugin = {
        ...createChannelTestPluginBase({
          id: "discord",
          capabilities: { chatTypes: ["direct", "channel"] },
          config: createAlwaysConfiguredPluginConfig(),
        }),
        messaging: { targetResolver: { looksLikeId: () => true } },
        actions: {
          describeMessageTool: () => ({ actions: ["channel-delete", "channel-info"] }),
          providerOwnedReadGates: true,
          supportsAction: ({ action }) => action === "channel-delete" || action === "channel-info",
          requiresTrustedRequesterSender: ({ action, toolContext }) =>
            Boolean(toolContext) && action === "channel-delete",
          handleAction: handleDiscordAction,
        },
      };
      setTestPlugin(discordPlugin, "discord", "bundled");
      const runDiscordAction = (input: Partial<Omit<ActionInput, "cfg" | "params">>) =>
        runPluginAction("discord", {
          action: "channel-delete",
          params: { channelId: "channel-1" },
          dryRun: false,
          ...input,
        });

      await runDiscordAction({ senderIsOwner: true });

      expect(readFirstPluginCall(handleDiscordAction)).toMatchObject({
        action: "channel-delete",
        senderIsOwner: true,
      });

      handleDiscordAction.mockClear();
      await expect(
        runDiscordAction({
          toolContext: { currentChannelProvider: "telegram" },
        }),
      ).rejects.toThrow("Trusted sender identity is required for discord:channel-delete");
      expect(handleDiscordAction).not.toHaveBeenCalled();

      await expect(
        runDiscordAction({
          requesterSenderId: "telegram-user",
          toolContext: { currentChannelProvider: "telegram" },
        }),
      ).rejects.toThrow("trusted Discord sender identity");
      expect(handleDiscordAction).toHaveBeenCalledOnce();

      handleDiscordAction.mockClear();
      await runDiscordAction({
        action: "channel-info",
        toolContext: { currentChannelProvider: "telegram" },
      });
      expect(handleDiscordAction).toHaveBeenCalledOnce();
    });

    it("resolves authorized gateway-mode dry-run targets locally", async () => {
      const looksLikeId = vi.fn(() => true);
      const handleDryRunAction = vi.fn(async () => jsonResult({ ok: true, local: true }));
      const gatewayPlugin = createGatewayActionPlugin({
        pluginId: "gatewaychat",
        label: "Gateway Chat",
        blurb: "Gateway Chat dry-run target test plugin.",
        actions: ["react"],
        capabilities: { chatTypes: ["direct"], reactions: true },
        messaging: { targetResolver: { looksLikeId } },
        handleAction: handleDryRunAction,
      });
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "gatewaychat",
            source: "test",
            origin: "config",
            plugin: gatewayPlugin,
          },
        ]),
      );

      const result = await runPluginAction("gatewaychat", {
        action: "react",
        params: {
          target: "room:current",
          messageId: "message-1",
          emoji: "eyes",
        },
        defaultAccountId: "default",
        requesterAccountId: "default",
        conversationReadOrigin: "delegated",
        toolContext: {
          currentChannelId: "gatewaychat:current",
          currentChannelProvider: "gatewaychat",
          currentChatType: "group",
        },
        gateway: {
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
        },
        dryRun: true,
      });

      expect(result).toMatchObject({ kind: "action", handledBy: "dry-run", dryRun: true });
      expect(looksLikeId).toHaveBeenCalledOnce();
      expect(looksLikeId).toHaveBeenCalledWith("gatewaychat:current", "gatewaychat:current");
      expect(handleDryRunAction).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    });
  });
  describe("accountId defaults", () => {
    const requireRecord = createRequireRecord("record", "expected-non-array-record");
    const handleAction = vi.fn<NonNullable<NonNullable<ChannelPlugin["actions"]>["handleAction"]>>(
      async () => jsonResult({ ok: true }),
    );
    const accountActions = {
      describeMessageTool: () => ({ actions: ["send" as const] }),
      handleAction,
    };
    const accountPlugin: ChannelPlugin = {
      ...createChannelTestPluginBase({
        id: "accountchat",
        capabilities: { chatTypes: ["direct"] },
        config: {
          listAccountIds: () => ["default", "ops", "disabled"],
          resolveAccount: (_cfg, accountId) => ({ enabled: accountId !== "disabled" }),
        },
      }),
      directory: {
        listGroupsLive: async () => [{ id: "channel:resolved", name: "resolved", kind: "group" }],
      },
      actions: accountActions,
    };
    const setGatewayAccountPlugin = (overrides: Partial<ChannelPlugin>) =>
      setTestPlugin(
        {
          ...accountPlugin,
          config: { ...accountPlugin.config, defaultAccountId: () => "ops" },
          ...overrides,
        },
        "accountchat",
      );

    beforeEach(() => {
      setTestPlugin(accountPlugin, "accountchat");
      handleAction.mockClear();
    });

    afterEach(() => {
      setActivePluginRegistry(createTestRegistry([]));
      vi.clearAllMocks();
    });
    const sendAccountAction = (
      params: Record<string, unknown>,
      input: Partial<PluginActionInput> = {},
    ) =>
      runPluginAction("accountchat", {
        cfg: {},
        action: "send",
        ...input,
        params: { target: "channel:123", message: "hi", ...params },
      });

    it("prefers the account bound to the target peer", async () => {
      const binding = (accountId: string, peerId?: string) => ({
        agentId: "agent-b",
        match: {
          channel: "accountchat",
          accountId,
          ...(peerId ? { peer: { kind: "channel" as const, id: peerId } } : {}),
        },
      });
      await sendAccountAction(
        { target: "channel:C_TARGET" },
        {
          agentId: "agent-b",
          cfg: {
            bindings: [
              binding("wrong-peer", "C_OTHER"),
              binding("account-peer", "C_TARGET"),
              binding("agent-fallback"),
            ],
          },
        },
      );
      expect(handleAction).toHaveBeenCalled();
      expect(readFirstPluginCall(handleAction)).toMatchObject({
        accountId: "account-peer",
        params: { accountId: "account-peer" },
      });
    });

    it("allows an explicitly selected configured account", async () => {
      await sendAccountAction({ accountId: "Ops" });

      expect(handleAction).toHaveBeenCalledOnce();
      expect(readFirstPluginCall(handleAction).accountId).toBe("ops");
    });

    it("leaves an omitted account absent when delegating an action to the Gateway", async () => {
      setGatewayAccountPlugin({
        actions: { ...accountActions, resolveExecutionMode: () => "gateway" },
      });
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      await sendAccountAction(
        {},
        {
          gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
        },
      );
      expect(handleAction).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
      const rpc = requireRecord(readFirstPluginCall(mocks.callGatewayLeastPrivilege).params);
      expect(rpc.accountId).toBeUndefined();
      expect(requireRecord(rpc.params).accountId).toBeUndefined();
    });

    it("leaves implicit operator sends to the executing Gateway and keeps forced delivery local", async () => {
      setGatewayAccountPlugin({
        actions: { ...accountActions, resolveExecutionMode: () => "gateway" },
      });
      const gateway = { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI };
      const operator = {
        cfg: {
          messages: { responsePrefix: "[ROOT]" },
          bindings: [{ agentId: "agent-b", match: { channel: "accountchat", accountId: "ops" } }],
        },
        agentId: "agent-b",
        conversationReadOrigin: "direct-operator" as const,
      };
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      for (const accountId of [undefined, "default"]) {
        await sendAccountAction({ threadId: "77", accountId }, { ...operator, gateway });
        const rpc = requireRecord(readLastPluginCall(mocks.callGatewayLeastPrivilege).params);
        expect.soft(rpc.accountId).toBe(accountId);
        expect.soft(requireRecord(rpc.params).accountId).toBe(accountId);
        expect(rpc).toMatchObject({
          agentId: "agent-b",
          action: "send",
          params: { message: "hi" },
        });
      }
      expect(handleAction).not.toHaveBeenCalled();
      const { prepareMessageRoute } = await import("./message-action-routing.js");
      for (const options of [
        {},
        { gateway, forceCoreDelivery: true },
        { gateway, requireQueuePersistence: true },
        { gateway, dryRun: true },
      ]) {
        const route = await prepareMessageRoute({
          agentId: operator.agentId,
          input: { ...operator, ...options, action: "send", params: {} },
          actionParams: {
            channel: "accountchat",
            target: "channel:123",
            threadId: "77",
            message: "hi",
          },
        });
        expect(route.accountId).toBe("ops");
        expect(route.gatewaySelectsAccount).toBe(false);
      }
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(2);
    });

    it("delegates thread controls without turning a local binding into an explicit account", async () => {
      setGatewayAccountPlugin({
        actions: {
          ...accountActions,
          describeMessageTool: () => ({ actions: ["thread-close"] }),
          resolveExecutionMode: () => "gateway",
        },
      });
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      for (const accountId of [undefined, "default"]) {
        await runPluginAction("accountchat", {
          action: "thread-close",
          agentId: "agent-b",
          conversationReadOrigin: "direct-operator",
          params: { target: "channel:C_TARGET", threadId: "77", accountId },
          gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
          cfg: {
            bindings: [{ agentId: "agent-b", match: { channel: "accountchat", accountId: "ops" } }],
          },
        });
        const rpc = requireRecord(readLastPluginCall(mocks.callGatewayLeastPrivilege).params);
        expect.soft(rpc.accountId).toBe(accountId);
        expect.soft(requireRecord(rpc.params).accountId).toBe(accountId);
        expect(rpc).toMatchObject({ agentId: "agent-b", action: "thread-close" });
      }
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledTimes(2);
      expect(handleAction).not.toHaveBeenCalled();
    });

    it("leaves omitted outbound Gateway account selection remote in dry runs", async () => {
      setGatewayAccountPlugin({ outbound: { deliveryMode: "gateway" } });
      const { prepareMessageRoute } = await import("./message-action-routing.js");
      const route = await prepareMessageRoute({
        input: { cfg: {}, action: "send", params: {}, dryRun: true },
        actionParams: { channel: "accountchat", target: "channel:123", message: "hi" },
      });
      expect(route.accountId).toBeUndefined();
      expect(route.params).not.toHaveProperty("accountId");
    });

    it.each([
      { name: "malformed", accountId: "!!!", error: "Invalid account ID" },
      { name: "unknown", accountId: "missing", error: "Unknown account" },
      { name: "disabled", accountId: "disabled", error: "disabled" },
    ])("rejects an explicitly selected $name account before plugin code", async (testCase) => {
      await expect(sendAccountAction({ accountId: testCase.accountId })).rejects.toThrow(
        testCase.error,
      );

      expect(handleAction).not.toHaveBeenCalled();
    });
  });
});
