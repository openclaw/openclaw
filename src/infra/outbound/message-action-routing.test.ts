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
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    const parent = "100000000000000001";
    const listGroups = vi.fn(async () => [
      { id: "channel:" + parent, name: "Builds", kind: "group" as const },
    ]);
    setTestPlugin({ ...discordPlugin, directory: { listGroups } }, "discord", "bundled");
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
    const named = await prepareMessageRoute({
      input: { cfg, action: "send", params: {}, dryRun: true },
      agentId: "alpha",
      actionParams: { channel: "discord", target: "channel:Builds", threadId: thread },
    });
    expect(listGroups).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ accountId: "shared", query: "Builds" }),
    );
    expect(named).toMatchObject({
      accountId: "topic",
      params: {
        to: "channel:" + parent,
        target: "channel:" + parent,
        threadId: thread,
        accountId: "topic",
      },
    });
    expect(await select("channel:" + parent, thread)).toBe("topic");
    expect(await select("channel:" + parent, other)).toBe("team");
    expect(await select("channel:" + other, "100000000000000004")).toBe("shared");
    for (const extra of [{}, { verbose: true }]) {
      for (const [threadId, accountId] of [
        [thread, "topic"],
        [other, "team"],
      ] as const) {
        const reply = await prepareMessageRoute({
          input: { cfg, action: "thread-reply", params: {}, dryRun: true },
          agentId: "alpha",
          actionParams: {
            channel: "discord",
            target: "channel:" + parent,
            threadId,
            message: "Ready",
            ...extra,
          },
        });
        expect.soft(reply.accountId).toBe(accountId);
      }
    }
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

  it("forwards a Gateway-only account solely for live operator deletion", async ({
    onTestFinished,
  }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.ts",
    });
    setTestPlugin(telegramPlugin, "telegram", "bundled");
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
    const params = { target: "-1001:topic:77", accountId: "remote-only" };
    const invoke = (overrides: Partial<PluginActionInput>) =>
      runPluginAction("telegram", {
        action: "thread-delete",
        cfg: { channels: { telegram: { botToken: "123456:topic-fixture" } } },
        agentId: "main",
        conversationReadOrigin: "direct-operator",
        params,
        gateway: {
          clientName: GATEWAY_CLIENT_NAMES.CLI,
          mode: GATEWAY_CLIENT_MODES.CLI,
          localPortOverride: 23456,
        },
        ...overrides,
      });
    await expect(invoke({ gateway: undefined })).rejects.toThrow("Unknown account");
    await expect(invoke({ dryRun: true })).rejects.toThrow("Unknown account");
    await expect(invoke({ action: "thread-close" })).rejects.toThrow("Unknown account");
    await expect(invoke({ conversationReadOrigin: undefined })).rejects.toThrow("Unknown account");
    await expect(
      invoke({
        cfg: { channels: { telegram: { accounts: { "remote-only": { enabled: false } } } } },
      }),
    ).rejects.toThrow("disabled");
    expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
    await invoke({});
    expect(readLastPluginCall(mocks.callGatewayLeastPrivilege).params).toMatchObject({
      action: "thread-delete",
      params: { accountId: "remote-only" },
    });
  });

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
      params: { target: "-1001:topic:77", to: "-1001:topic:77" },
    });
    await close({ accountId: "default" });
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
            groups: { "-1001": {}, "-1002": {} },
            accounts: {
              parent: { botToken: "123456:parent-fixture" },
              builds: {
                botToken: "123457:builds-fixture",
                actions: { manageForumTopics: true, deleteForumTopic: true },
              },
              releases: {
                botToken: "123458:releases-fixture",
                actions: { manageForumTopics: true },
              },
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
        target: string | undefined,
        ids?: number | Record<string, string | number | boolean | null | undefined>,
        accountId?: string,
        currentThreadTs?: string,
        source?: "direct-operator" | "scheduled",
      ) => {
        const route = await prepareMessageRoute({
          input: {
            cfg,
            action,
            params: {},
            dryRun: true,
            conversationReadOrigin: source === "direct-operator" ? source : undefined,
            messageActionAuthorization:
              source === "scheduled"
                ? {
                    scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
                  }
                : undefined,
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
        for (const target of ["-1001", "channel:-1001"]) {
          expect
            .soft(await select(action, target, undefined, undefined, "77", "scheduled"))
            .toBe("builds");
          expect
            .soft(await select(action, target, { topLevel: true }, undefined, "77", "scheduled"))
            .toBe("parent");
          expect
            .soft(await select(action, target, undefined, "releases", "77", "scheduled"))
            .toBe("releases");
        }
        expect.soft(await select(action, "-1001", undefined, undefined, "77")).toBe("builds");
        expect
          .soft(await select(action, "-1001", { threadId: "  " }, undefined, "77"))
          .toBe("builds");
        expect
          .soft(await select(action, "channel:-1001", undefined, undefined, "77"))
          .toBe("builds");
        expect
          .soft(await select(action, "channel:-1001", { threadId: null }, undefined, "77"))
          .toBe("parent");
        expect
          .soft(await select(action, "channel:-1001", { topLevel: true }, undefined, "77"))
          .toBe("parent");
        expect
          .soft(await select(action, "channel:-1002", undefined, undefined, "77"))
          .toBe("builds");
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
      for (const action of ["poll", "send"] as const) {
        await expect
          .soft(select(action, "-1001", { messageThreadId: 88, threadId: 0 }))
          .resolves.toBe("releases");
        await expect
          .soft(
            select(
              action,
              "-1001",
              { messageThreadId: 88, threadId: 77 },
              undefined,
              undefined,
              "scheduled",
            ),
          )
          .resolves.toBe("releases");
        await expect
          .soft(select(action, "channel:-1001", { thread_id: "-1001:topic:77" }))
          .resolves.toBe("builds");
        for (const threadId of ["-1001:topic:77", "-1001:77"]) {
          await expect(select(action, "channel:-1001", { threadId })).resolves.toBe("builds");
          await expect(select(action, "channel:-1002", { threadId })).rejects.toThrow(
            "scoped to the selected chat",
          );
        }
        for (const ids of [
          { messageThreadId: 88, threadId: "-1002:topic:77" },
          { message_thread_id: 88, thread_id: "-1002:77" },
        ]) {
          await expect.soft(select(action, "-1001", ids)).resolves.toBe("releases");
        }
        await expect(select(action, "-1001", { threadId: "-1002:topic:77" })).rejects.toThrow(
          "scoped to the selected chat",
        );
        await expect(
          select(action, "-1001", { messageThreadId: 0, threadId: "-1001:topic:77" }),
        ).rejects.toThrow("messageThreadId must be a positive integer");
      }
      const scheduled = (
        telegramPostingRestrictions: ActionInput["telegramPostingRestrictions"],
        action: "send" | "poll" | "sticker" = "send",
        target = "-1001",
        params: { topLevel?: true; threadId?: null } = {},
      ) =>
        prepareMessageRoute({
          input: {
            cfg,
            action,
            params: {},
            telegramPostingRestrictions,
            messageActionAuthorization: {
              scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent: () => {} },
            },
            toolContext: {
              currentChannelId: "-1001:topic:77",
              currentChannelProvider: "telegram",
              currentThreadTs: "77",
            },
          },
          actionParams: { channel: "telegram", target, ...params },
          agentId: "alpha",
        });
      await expect
        .soft(scheduled([{ accountId: "builds" }]))
        .rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
      await expect
        .soft(scheduled([{ accountId: "builds", conversations: { "-1001:topic:77": false } }]))
        .rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
      await expect
        .soft(scheduled([{ accountId: "builds", conversations: { "-1001:topic:77": true } }]))
        .resolves.toMatchObject({
          accountId: "builds",
          params: { accountId: "builds", threadId: "77" },
        });
      const restrictedParent = [{ accountId: "parent" }];
      for (const action of ["send", "poll", "sticker"] as const) {
        for (const target of ["-1001", "channel:-1001", "-1001:topic:77"]) {
          await expect.soft(scheduled(restrictedParent, action, target)).resolves.toMatchObject({
            accountId: "builds",
          });
        }
        for (const parent of [{ topLevel: true }, { threadId: null }] as const) {
          await expect
            .soft(scheduled(restrictedParent, action, "-1001", parent))
            .rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
        }
      }
      expect.soft(await select("topic-create", "-1001", undefined, undefined, "77")).toBe("parent");
      expect.soft(await select("send", "-1001:77", 77)).toBe("builds");
      expect.soft(await select("send", "-1001:topic:77")).toBe("builds");
      expect.soft(await select("send", "-1001:77", 88)).toBe("releases");
      expect.soft(await select("send", "-1001:77", 99)).toBe("parent");
      expect.soft(await select("send", "-1001:direct-topic:77")).toBe("parent");
      expect(await select("send", "-1001:topic:77", 88)).toBe("releases");
      expect(await select("thread-close", "-1001", 88)).toBe("releases");
      expect(await select("thread-close", "-1001", { threadId: "7.7e1" })).toBe("builds");
      expect(await select("thread-reopen", "-1001:topic:88", { message_thread_id: "88.0" })).toBe(
        "releases",
      );
      await expect(select("thread-close", "-1001:topic:88", { threadId: "7.7e1" })).rejects.toThrow(
        "Select one Telegram forum topic",
      );
      // An absent canonical target lets the native field supply the destination.
      // A second, explicitly blank target is an inconsistent control request.
      await expect(select("thread-close", "", { to: -1001, threadId: 88 })).rejects.toThrow(
        /conflicting values for target, to/,
      );
      expect
        .soft(await select("thread-close", undefined, { to: -1001, threadId: 88 }))
        .toBe("releases");
      expect
        .soft(await select("thread-reopen", undefined, { chat_id: -1001, threadId: 77 }))
        .toBe("builds");
      expect(await select("sticker", "-1001:topic:88", 77)).toBe("builds");
      expect(await select("send", "-1001", 99)).toBe("parent");
      expect(await select("send", "-1001:topic:88")).toBe("releases");
      expect(await select("send", "-1001", 88, "builds")).toBe("builds");
      expect(await select("topic-create", "-1001", 88)).toBe("parent");
      expect.soft(await select("topic-create", "-1001:topic:77")).toBe("parent");
      expect.soft(await select("topic-create", "-1001:77", undefined, "releases")).toBe("releases");
      expect
        .soft(await select("topic-create", "-1001", { chatId: "-1002:topic:77" }))
        .toBe("builds");
      for (const accountId of [undefined, "parent"]) {
        await expect(select("topic-edit", "-1001:direct-topic:77", 88, accountId)).rejects.toThrow(
          "channel inbox",
        );
      }
      expect.soft(await select("send", "-1001:77")).toBe("builds");
      expect.soft(await select("send", "telegram:-1001:topic:88")).toBe("releases");
      expect.soft(await select("thread-close", "-1001", { messageThreadId: 88 })).toBe("releases");
      expect.soft(await select("thread-reopen", "-1001", { message_thread_id: 77 })).toBe("builds");
      const native = { message_thread_id: 77 };
      await expect(select("thread-delete", "-1001", native)).rejects.toThrow(/unavailable/);
      await expect(select("thread-close", "-1001", 88, "parent")).rejects.toThrow(/unavailable/);
      expect
        .soft(
          await select("thread-delete", "-1001", native, undefined, undefined, "direct-operator"),
        )
        .toBe("builds");
      expect.soft(await select("topic-edit", "-1001", { messageThreadId: 88 })).toBe("releases");
      expect.soft(await select("topic-create", "-1001", { chatId: -1002 })).toBe("builds");
      for (const nativeChat of [{ chatId: "-1002" }, { chat_id: -1002 }]) {
        expect
          .soft(await select("topic-edit", "-1001", nativeChat, undefined, "77"))
          .toBe("builds");
      }
      expect
        .soft(await select("topic-edit", "-1002", { chatId: -1001 }, undefined, "77"))
        .toBe("builds");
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

  it("rejects a restricted scheduled directory account before lookup", async ({
    onTestFinished,
  }) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "channel-plugin-api.ts",
    });
    const listGroups = vi.fn(async () => [{ id: "-1001", name: "Builds", kind: "group" as const }]);
    const handleAction = vi.fn(async () => jsonResult({ ok: true }));
    setTestPlugin(
      {
        ...telegramPlugin,
        directory: { listGroups },
        actions: { describeMessageTool: () => ({ actions: ["send"] }), handleAction },
      },
      "telegram",
      "bundled",
    );
    onTestFinished(() => setActivePluginRegistry(createTestRegistry([])));
    const cfg: OpenClawConfig = {
      channels: { telegram: { accounts: { foreign: { botToken: "123456:fixture" } } } },
      bindings: [{ agentId: "alpha", match: { channel: "telegram", accountId: "foreign" } }],
    };
    const input = {
      agentId: "alpha",
      cfg,
      telegramPostingRestrictions: [{ accountId: "foreign" }],
    };
    await expect(
      runPluginAction("telegram", {
        ...input,
        action: "send",
        params: { target: "channel:Builds", message: "scheduled" },
      }),
    ).rejects.toMatchObject({ reasonCode: "message_account_mismatch" });
    await expect(
      runPluginAction("telegram", {
        ...input,
        action: "broadcast",
        params: { accountId: "foreign", targets: ["channel:Builds"], message: "scheduled" },
      }),
    ).resolves.toMatchObject({
      kind: "broadcast",
      payload: {
        results: [
          { ok: false, error: expect.stringContaining('through Telegram account "foreign"') },
        ],
      },
    });
    expect(listGroups).not.toHaveBeenCalled();
    expect(handleAction).not.toHaveBeenCalled();
  });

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

    it.each(["send", "thread-create", "thread-close"] as const)(
      "keeps the directory scope with the executing Gateway for %s",
      async (action) => {
        const listGroups = vi.fn(async () => [
          { id: "other", name: "Work", kind: "group" as const },
        ]);
        setGatewayAccountPlugin({
          actions: { ...accountActions, resolveExecutionMode: () => "gateway" },
          directory: { listGroups },
          messaging: {
            targetResolver: { looksLikeId: (raw) => raw === "other" },
            inferTargetChatType: () => "group",
          },
          threading: { resolveCurrentChannelId: ({ to }) => to },
        });
        mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
        const invoke = (accountId?: string) =>
          sendAccountAction(
            { target: "channel:Work", threadId: "77", name: "Builds", accountId },
            {
              action,
              agentId: "agent-b",
              conversationReadOrigin: "direct-operator",
              gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
            },
          );
        await invoke();
        expect(listGroups).not.toHaveBeenCalled();
        const rpc = requireRecord(readLastPluginCall(mocks.callGatewayLeastPrivilege).params);
        expect(rpc.accountId).toBeUndefined();
        expect(rpc).toMatchObject({
          action,
          agentId: "agent-b",
          params: { target: "channel:Work", to: "channel:Work", threadId: "77" },
        });
        await invoke("default");
        expect(listGroups).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ accountId: "default", query: "Work" }),
        );
        expect(readLastPluginCall(mocks.callGatewayLeastPrivilege).params).toMatchObject({
          accountId: "default",
          params: { target: "other", to: "other", threadId: "77" },
        });
        expect(handleAction).not.toHaveBeenCalled();
      },
    );

    it("admits a scheduled directory read before dispatching with the inherited topic account", async () => {
      const listGroups = vi.fn(async () => [
        { id: "parent", name: "Builds", kind: "group" as const },
      ]);
      const resolveAutoThreadId = vi.fn(({ to }: { to: string }) =>
        to === "parent" ? "77" : undefined,
      );
      setTestPlugin(
        {
          ...accountPlugin,
          directory: { listGroups },
          messaging: {
            targetResolver: { looksLikeId: (raw) => raw === "parent" },
            inferTargetChatType: () => "group",
          },
          threading: {
            resolveAutoThreadId,
            resolveCurrentChannelId: ({ to, threadId }) => `${to}:topic:${threadId}`,
          },
        } satisfies ChannelPlugin,
        "accountchat",
      );
      const send = (assertCurrent: () => void) =>
        sendAccountAction(
          { target: "channel:Builds" },
          {
            agentId: "agent-b",
            messageActionAuthorization: {
              scheduled: { policy: { version: 1, mode: "trusted" }, assertCurrent },
            },
            cfg: {
              bindings: [
                { agentId: "agent-b", match: { channel: "accountchat", accountId: "default" } },
                {
                  agentId: "agent-b",
                  match: {
                    channel: "accountchat",
                    accountId: "ops",
                    peer: { kind: "group", id: "parent:topic:77" },
                  },
                },
              ],
            },
          },
        );
      await expect
        .soft(
          send(() => {
            throw new Error("Scheduled turn ended");
          }),
        )
        .rejects.toThrow("Scheduled turn ended");
      expect.soft(listGroups).not.toHaveBeenCalled();
      expect.soft(handleAction).not.toHaveBeenCalled();
      await send(() => {});
      expect(listGroups).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accountId: "default", query: "Builds" }),
      );
      expect(resolveAutoThreadId).toHaveBeenCalledOnce();
      expect(handleAction).toHaveBeenCalledOnce();
      expect(readFirstPluginCall(handleAction)).toMatchObject({
        accountId: "ops",
        params: { accountId: "ops", target: "parent", to: "parent", threadId: "77" },
      });
    });

    it.each([
      { threads: false, id: "77", issue: "does not support thread delivery" },
      { threads: true, id: "  ", issue: "nonempty string" },
    ])(
      "rejects an invalid scoped thread before binding (threads=$threads)",
      async ({ threads, id, issue }) => {
        const select = vi.fn((_to: string) => id);
        const inherit = vi.fn(() => "88");
        const project = vi.fn(() => "parent:topic:77");
        setTestPlugin(
          {
            ...accountPlugin,
            capabilities: { chatTypes: ["group"], threads },
            directory: { listGroups: async () => [{ id: "parent", name: "Work", kind: "group" }] },
            messaging: {
              targetResolver: { looksLikeId: (raw) => raw === "parent" },
              inferTargetChatType: () => "group",
            },
            threading: {
              deliveryThreadIds: { send: () => select },
              resolveCurrentChannelId: project,
              resolveAutoThreadId: inherit,
            },
          } satisfies ChannelPlugin,
          "accountchat",
        );
        for (const dryRun of [true, false]) {
          await expect(
            sendAccountAction(
              { target: "channel:Work" },
              { agentId: "agent-b", conversationReadOrigin: "direct-operator", dryRun },
            ),
          ).rejects.toThrow(issue);
        }
        expect(select.mock.calls).toEqual([["parent"], ["parent"]]);
        for (const effect of [
          project,
          inherit,
          handleAction,
          mocks.executeSendAction,
          mocks.callGatewayLeastPrivilege,
        ]) {
          expect(effect).not.toHaveBeenCalled();
        }
      },
    );

    it.each(["input", "callback"] as const)(
      "resolves a direct directory recipient before selecting a local thread account (%s)",
      async (source) => {
        const listGroups = vi.fn(async () => [
          { id: "parent", name: "Work", kind: "group" as const },
        ]);
        setTestPlugin(
          {
            ...accountPlugin,
            directory: { listGroups },
            messaging: {
              targetResolver: { looksLikeId: (raw) => raw === "parent" },
              inferTargetChatType: () => "group",
            },
            threading: {
              deliveryThreadIds:
                source === "callback"
                  ? { send: () => (to) => (to === "parent" ? 77 : 88) }
                  : undefined,
              resolveCurrentChannelId: ({ to, threadId }) => `${to}:topic:${threadId}`,
            },
          } satisfies ChannelPlugin,
          "accountchat",
        );
        await sendAccountAction(
          { target: "channel:Work", ...(source === "input" ? { threadId: "77" } : {}) },
          {
            agentId: "agent-b",
            conversationReadOrigin: "direct-operator",
            cfg: {
              bindings: [
                { agentId: "agent-b", match: { channel: "accountchat", accountId: "default" } },
                {
                  agentId: "agent-b",
                  match: {
                    channel: "accountchat",
                    accountId: "ops",
                    peer: { kind: "group", id: "parent:topic:77" },
                  },
                },
              ],
            },
          },
        );
        expect(listGroups).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ accountId: "default", query: "Work" }),
        );
        expect(handleAction).toHaveBeenCalledOnce();
        expect(readFirstPluginCall(handleAction)).toMatchObject({
          accountId: "ops",
          params: { accountId: "ops", target: "parent", to: "parent", threadId: "77" },
        });
      },
    );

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

    it("lets the bound Gateway resolve a LINE group for a buffered send", async () => {
      const { linePlugin } = await loadBundledPluginFacade<{ linePlugin: ChannelPlugin }>({
        pluginId: "line",
        artifactBasename: "channel-plugin-api.ts",
      });
      const listGroups = vi.fn(linePlugin.directory?.listGroups);
      setTestPlugin(
        {
          ...linePlugin,
          config: {
            ...createAlwaysConfiguredPluginConfig(),
            listAccountIds: () => ["default", "ops"],
          },
          directory: { listGroups },
        },
        "line",
        "bundled",
      );
      const target = "Cabc123";
      const group = target + "0".repeat(26);
      const buffer = "YWJj";
      const cfg: OpenClawConfig = {
        channels: {
          line: { enabled: true, accounts: { default: {}, ops: { groups: { [group]: {} } } } },
        },
        bindings: [{ agentId: "agent-b", match: { channel: "line", accountId: "ops" } }],
      };
      const operator = {
        cfg,
        action: "send" as const,
        agentId: "agent-b",
        conversationReadOrigin: "direct-operator" as const,
      };
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      await runPluginAction("line", {
        ...operator,
        gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
        params: { target, message: "Photo", buffer },
      });
      expect(listGroups).not.toHaveBeenCalled();
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
      const rpc = requireRecord(readFirstPluginCall(mocks.callGatewayLeastPrivilege).params);
      expect(rpc.accountId).toBeUndefined();
      const params = requireRecord(rpc.params);
      expect(params.accountId).toBeUndefined();
      expect(params).toMatchObject({ target, to: target, buffer });

      // LINE prepares the payload for core. The default test dispatcher only
      // accepts sends handled by the plugin itself.
      const service = await vi.importActual<typeof import("./outbound-send-service.js")>(
        "./outbound-send-service.js",
      );
      mocks.executeSendAction.mockImplementationOnce(service.executeSendAction);
      const result = await runPluginAction("line", {
        ...operator,
        params,
        gatewayOwnedDelivery: true,
        dryRun: true,
      });
      expect(result).toMatchObject({
        handledBy: "core",
        accountId: "ops",
        sendResult: { to: group, dryRun: true },
      });
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
      expect(listGroups).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ accountId: "ops", query: target }),
      );
      expect(mocks.executeSendAction).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          to: group,
          ctx: expect.objectContaining({ accountId: "ops", dryRun: true }),
        }),
      );
    });

    it("forwards an unbound operator buffer for the Gateway to check against its selected bot", async () => {
      setGatewayAccountPlugin({
        actions: { ...accountActions, resolveExecutionMode: () => "gateway" },
      });
      mocks.callGatewayLeastPrivilege.mockResolvedValue({ ok: true });
      const buffer = Buffer.from("abcdef").toString("base64");
      const mb = 1024 * 1024;
      const cfg: OpenClawConfig = {
        channels: {
          accountchat: {
            mediaMaxMb: 5 / mb,
            accounts: { ops: { mediaMaxMb: 7 / mb } },
          },
        },
        bindings: [{ agentId: "agent-b", match: { channel: "accountchat", accountId: "ops" } }],
      };
      const operator = {
        cfg,
        agentId: "agent-b",
        conversationReadOrigin: "direct-operator" as const,
        gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
      };
      await sendAccountAction({ buffer, threadId: "77" }, operator);
      const rpc = requireRecord(readLastPluginCall(mocks.callGatewayLeastPrivilege).params);
      expect(rpc.accountId).toBeUndefined();
      expect(requireRecord(rpc.params)).toMatchObject({ buffer, threadId: "77" });
      await expect(sendAccountAction({ buffer, accountId: "default" }, operator)).rejects.toThrow(
        "Media too large: 6 bytes (limit: 5 bytes)",
      );
      await expect(sendAccountAction({ buffer: "not-base64!" }, operator)).rejects.toThrow(
        "invalid base64",
      );
      expect(mocks.callGatewayLeastPrivilege).toHaveBeenCalledOnce();
      expect(handleAction).not.toHaveBeenCalled();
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

    it("checks the selected outbound-only account before a thread reply preview", async () => {
      setGatewayAccountPlugin({
        actions: undefined,
        config: {
          ...accountPlugin.config,
          resolveAccount: (_cfg, id) => ({
            configured: id !== "default",
            enabled: id !== "disabled",
          }),
          isConfigured: async (account) => requireRecord(account).configured === true,
        },
        outbound: { deliveryMode: "gateway" },
        threading: {
          operations: {
            reply: {
              action: "send",
              resolveTarget: ({ target, threadId }) => ({ target, threadId }),
            },
          },
        },
      });
      const { prepareMessageRoute } = await import("./message-action-routing.js");
      const preview = (accountId: string) =>
        prepareMessageRoute({
          input: {
            cfg: {},
            action: "send",
            params: {},
            dryRun: true,
            cliThreadAction: "thread-reply",
          },
          actionParams: {
            channel: "accountchat",
            target: "channel:123",
            threadId: "42",
            accountId,
          },
        });
      await expect(preview("default")).rejects.toThrow(/unavailable/);
      await expect(preview("disabled")).rejects.toThrow(/disabled|unavailable/);
      await expect(preview("ops")).resolves.toMatchObject({ accountId: "ops", dryRun: true });
      expect(mocks.callGatewayLeastPrivilege).not.toHaveBeenCalled();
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
