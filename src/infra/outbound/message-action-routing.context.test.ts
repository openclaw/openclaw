import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelThreadingToolContext } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import { MessageActionDeniedError } from "./message-action-denial.js";
import { runMessageAction } from "./message-action-runner.js";
import {
  createMessageActionContextFixture,
  runDryAction,
  runDrySend,
  workspaceConfig,
} from "./message-action-runner.test-support.js";
import { resolveAndApplyOutboundThreadId } from "./message-action-threading.js";
import { enforceCrossContextPolicy } from "./outbound-policy.js";
import { isDeliveredCurrentSourceReply } from "./source-reply-mirror.js";

const contextFixture = createMessageActionContextFixture();
const { handleWorkspaceAction } = contextFixture;
const workspaceContext = {
  currentChannelId: "C12345678",
  currentChannelProvider: "workspace",
};
function runWorkspaceAction(
  input: Omit<Parameters<typeof runMessageAction>[0], "cfg"> & {
    cfg?: OpenClawConfig;
  },
) {
  return runMessageAction({ cfg: workspaceConfig, dryRun: false, ...input });
}
const crossProviderRestrictedConfig: OpenClawConfig = {
  ...workspaceConfig,
  tools: { message: { crossContext: { allowAcrossProviders: false } } },
};

describe("runMessageAction context isolation", () => {
  beforeEach(() => contextFixture.setup());
  afterEach(() => contextFixture.cleanup());
  it("allows the active DM after target resolution strips its user prefix", async () => {
    const result = await runDrySend({
      cfg: {
        channels: { slackdm: {} },
        tools: { message: { crossContext: { allowWithinProvider: false } } },
      } as OpenClawConfig,
      actionParams: { channel: "slackdm", target: "user:U123", message: "hi" },
      toolContext: {
        currentChannelId: "D123",
        currentMessagingTarget: "user:U123",
        currentChannelProvider: "slackdm",
      },
    });

    expect(result).toMatchObject({ kind: "send", to: "U123" });
  });

  it("blocks cross-context UI handoff for thread-reply to another workspace channel", async () => {
    const result = await runDryAction({
      cfg: workspaceConfig,
      action: "thread-reply",
      actionParams: { channel: "workspace", target: "C99999999", message: "hi" },
      toolContext: workspaceContext,
    });
    expect(result.kind).toBe("action");
  });

  it.each([
    {
      name: "blocks same-provider cross-context uploads when disabled",
      action: "upload-file" as const,
      cfg: {
        ...workspaceConfig,
        tools: { message: { crossContext: { allowWithinProvider: false } } },
      } as OpenClawConfig,
      actionParams: {
        channel: "workspace",
        target: "channel:C99999999",
        filePath: "/tmp/report.png",
      },
      toolContext: workspaceContext,
      message: /Cross-context messaging denied/,
    },
    {
      name: "blocks actions outside the per-agent allowlist",
      action: "channel-info" as const,
      cfg: {
        ...workspaceConfig,
        agents: {
          entries: {
            sandbox: {
              tools: { message: { actions: { allow: ["send"] } } },
            },
          },
        },
      } as OpenClawConfig,
      agentId: "sandbox",
      actionParams: { channel: "workspace", channelId: "C12345678" },
      message: 'Message action "channel-info" is disabled for this agent.',
    },
  ])("$name", async ({ action, cfg, actionParams, toolContext, message, agentId }) => {
    await expect(runDryAction({ cfg, action, actionParams, toolContext, agentId })).rejects.toThrow(
      message,
    );
  });

  it("retains direct-operator target-kind validation", async () => {
    const failure = runWorkspaceAction({
      action: "channel-info",
      params: { channel: "workspace", channelId: "U12345678" },
      conversationReadOrigin: "direct-operator",
      dryRun: true,
    });
    await expect(failure).rejects.toBeInstanceOf(MessageActionDeniedError);
    await expect(failure).rejects.toMatchObject({
      reasonCode: "message_target_invalid",
      policyRef: "message-target:valid",
    });
    await expect(failure).rejects.toThrow('Channel id "U12345678" resolved to a user target.');
  });

  it.each(["send", "upload-file", "poll", "sticker", "dice", "thread-reply"] as const)(
    "confines %s to the conversation selected by an attached thread",
    async (action) => {
      const run = (actionParams: Record<string, unknown>, allowWithinProvider = false) =>
        runDryAction({
          cfg: {
            channels: { threadchat: {} },
            tools: { message: { crossContext: { allowWithinProvider } } },
          } as OpenClawConfig,
          action,
          actionParams: {
            channel: "threadchat",
            message: "hello",
            ...(action === "poll" ? { pollQuestion: "Choose one", pollOption: ["yes", "no"] } : {}),
            ...(action === "upload-file" ? { filePath: "/tmp/report.png" } : {}),
            ...(action === "sticker" ? { stickerId: ["sticker-1"] } : {}),
            ...actionParams,
          },
          toolContext: { currentChannelId: "T1", currentChannelProvider: "threadchat" },
        });

      for (const args of [
        { threadId: "T2" },
        { target: "T1", threadId: "T2" },
        { thread_id: "T2" },
        { channelId: "", threadId: "T2" },
      ]) {
        await expect(run(args)).rejects.toThrow(/Cross-context messaging denied/);
      }
      await expect(run({ threadId: "T1" })).resolves.toMatchObject({ channel: "threadchat" });
      await expect(run({ target: "T1", threadId: "T2" }, true)).resolves.toMatchObject({
        channel: "threadchat",
      });
    },
  );

  it("normalizes a thread-create parent before applying cross-context policy", async () => {
    const run = (actionParams: Record<string, unknown>) =>
      runDryAction({
        cfg: {
          channels: { threadchat: {} },
          tools: { message: { crossContext: { allowWithinProvider: false } } },
        } as OpenClawConfig,
        action: "thread-create",
        actionParams: { channel: "threadchat", threadName: "topic", ...actionParams },
        toolContext: { currentChannelId: "T1", currentChannelProvider: "threadchat" },
      });
    await expect(run({ channel_id: "T2" })).rejects.toThrow(/Cross-context messaging denied/);
    await expect(run({ target: "T1", channel_id: "T2" })).resolves.toMatchObject({
      channel: "threadchat",
    });
  });

  it("checks the Telegram chat that topic actions change", async () => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    const handleAction = vi.fn(async () => ({ content: [], details: { ok: true } }));
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          plugin: { ...telegramPlugin, actions: { ...telegramPlugin.actions, handleAction } },
          source: "test",
        },
      ]),
    );
    const current = "-1001111111111";
    const other = "-1002222222222";
    const run = (
      action: "topic-create" | "topic-edit",
      actionParams: Record<string, unknown>,
      allowWithinProvider = false,
    ) =>
      runMessageAction({
        cfg: {
          channels: { telegram: { botToken: "123:abc" } },
          tools: { message: { crossContext: { allowWithinProvider } } },
        } as OpenClawConfig,
        action,
        params: { channel: "telegram", name: "Deploys", threadId: 5, ...actionParams },
        toolContext: {
          currentChannelId: `telegram:${current}`,
          currentChannelProvider: "telegram",
        },
        dryRun: false,
      });
    const sameChat = [
      {},
      { target: current },
      { chatId: current },
      { chatId: Number(current) },
      { target: `telegram:${current}`, chatId: current },
      { target: current, chat_id: `telegram:${current}` },
      { channelId: `telegram:${current}`, chatId: current },
      { target: `telegram:${current}`, channelId: current, chatId: current },
    ];

    for (const action of ["topic-create", "topic-edit"] as const) {
      for (const params of [
        { target: other },
        { chatId: other },
        { chat_id: other },
        { channelId: Number(other) },
        { target: current, chatId: other },
        { target: current, channelId: Number(other) },
      ]) {
        await expect(run(action, params)).rejects.toThrow(
          new RegExp(
            `Cross-context messaging denied: action=${action} target="(telegram:)?${other}"`,
          ),
        );
      }
      for (const allowWithinProvider of [false, true]) {
        for (const params of sameChat) {
          await expect(run(action, params, allowWithinProvider)).resolves.toMatchObject({
            kind: "action",
            action,
          });
        }
      }
      handleAction.mockClear();
      await expect(run(action, { target: current, chatId: other }, true)).resolves.toMatchObject({
        kind: "action",
        action,
      });
      expect(handleAction).toHaveBeenCalledWith(
        expect.objectContaining({ params: expect.objectContaining({ chatId: other }) }),
      );
    }
  });

  it.each(["send", "poll", "sticker", "dice"] as const)(
    "confines a Telegram %s to the topic it is delivered to",
    async (action) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
      );
      const chat = "-1001111111111";
      const content = {
        send: { message: "hello" },
        poll: { pollQuestion: "Choose one", pollOption: ["yes", "no"] },
        sticker: { stickerId: ["sticker-1"] },
        dice: { diceEmoji: "\u{1F3B2}" },
      }[action];
      const run = (
        actionParams: Record<string, unknown>,
        toolContext: Partial<ChannelThreadingToolContext> = {
          currentChannelId: `telegram:${chat}:topic:5`,
          currentThreadTs: "5",
        },
      ) =>
        runDryAction({
          cfg: {
            channels: { telegram: { botToken: "123:abc", actions: { sticker: true } } },
            tools: { message: { crossContext: { allowWithinProvider: false } } },
          } as OpenClawConfig,
          action,
          actionParams: { channel: "telegram", ...content, ...actionParams },
          toolContext: { ...toolContext, currentChannelProvider: "telegram" },
        });
      const bareSource = { currentChannelId: `telegram:${chat}`, currentThreadTs: "5" };
      const general = { currentChannelId: `telegram:${chat}`, currentThreadTs: "1" };

      for (const source of [undefined, bareSource]) {
        for (const params of [
          { target: `${chat}:topic:5`, threadId: "7" },
          { target: `${chat}:topic:5`, threadId: 7 },
          { target: `${chat}:topic:5`, messageThreadId: 7 },
          { target: `${chat}:topic:5`, threadId: "5", messageThreadId: 7 },
          { target: chat, threadId: "7" },
          { target: `${chat}:topic:5`, threadId: `${chat}:topic:7` },
          { target: `${chat}:topic:7` },
          { target: chat, topLevel: true },
          { target: chat, threadId: null },
          { target: "-1002222222222:topic:5" },
        ]) {
          await expect(run(params, source), JSON.stringify(params)).rejects.toThrow(
            /Cross-context messaging denied/,
          );
        }
        for (const params of [
          {},
          { target: chat },
          { target: `${chat}:topic:5` },
          { target: chat, threadId: "5" },
          { target: `${chat}:topic:7`, threadId: "5" },
          { target: `${chat}:topic:7`, threadId: 5 },
          { target: `${chat}:topic:7`, messageThreadId: 5 },
          { target: `${chat}:topic:7`, threadId: "7", messageThreadId: 5 },
          { target: chat, topLevel: true, messageThreadId: 5 },
          { target: `${chat}:topic:5`, threadId: `${chat}:topic:5` },
        ]) {
          await expect(run(params, source), JSON.stringify(params)).resolves.toMatchObject({
            channel: "telegram",
          });
        }
      }
      await expect(run({ target: chat, topLevel: true }, general)).resolves.toMatchObject({
        channel: "telegram",
      });
      await expect(run({ target: `${chat}:topic:5` }, general)).rejects.toThrow(
        /Cross-context messaging denied/,
      );
      for (const aliases of [
        { currentMessagingTarget: `telegram:${chat}:topic:5`, currentChannelId: chat },
        { currentMessagingTarget: chat, currentChannelId: `telegram:${chat}:topic:5` },
      ]) {
        for (const params of [
          { target: chat, topLevel: true },
          { target: chat, threadId: null },
        ]) {
          await expect(run(params, aliases), JSON.stringify(aliases)).rejects.toThrow(
            /Cross-context messaging denied/,
          );
        }
        await expect(run({ target: `${chat}:topic:5` }, aliases)).resolves.toMatchObject({
          channel: "telegram",
        });
      }
      const named = {
        currentChannelId: "telegram:@forumname:topic:5",
        currentThreadTs: "5",
      };
      for (const params of [
        { threadId: "7" },
        { target: "@forumname:topic:5", threadId: "7" },
        { target: "@forumname:topic:5", messageThreadId: 7 },
        { target: "@forumname", topLevel: true },
        { target: "@otherforum:topic:5" },
      ]) {
        await expect(run(params, named), JSON.stringify(params)).rejects.toThrow(
          /Cross-context messaging denied/,
        );
      }
      for (const params of [
        {},
        { target: "@ForumName" },
        { target: "@forumname", threadId: "5" },
      ]) {
        await expect(run(params, named), JSON.stringify(params)).resolves.toMatchObject({
          channel: "telegram",
        });
      }
    },
  );

  it.each([
    { to: "-1001111111111:topic:7", threadId: 5 },
    { to: "-1001111111111:topic:7", messageThreadId: 5 },
    { to: "-1001111111111:topic:7", threadId: "7", messageThreadId: 5 },
    { to: "-1001111111111:topic:7", threadId: null, messageThreadId: 5 },
    { to: "-1001111111111", threadId: "5.0" },
    { to: "-1001111111111", threadId: "-1001111111111:topic:5" },
    { to: "-1001111111111", topLevel: true, messageThreadId: 5 },
  ])("delivers an allowed Telegram send through core to the checked topic: %j", async (input) => {
    const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
      pluginId: "telegram",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
    );
    const cfg = {
      channels: { telegram: { botToken: "123:abc" } },
      tools: { message: { crossContext: { allowWithinProvider: false } } },
    } as OpenClawConfig;
    const toolContext = {
      currentChannelId: "telegram:-1001111111111:topic:5",
      currentChannelProvider: "telegram" as const,
      currentThreadTs: "5",
    };
    const args: Record<string, unknown> = { ...input };
    enforceCrossContextPolicy({ channel: "telegram", action: "send", args, toolContext, cfg });
    const threadId = resolveAndApplyOutboundThreadId(args, {
      cfg,
      to: input.to,
      toolContext,
      resolveAutoThreadId: telegramPlugin.threading?.resolveAutoThreadId,
    });
    const send = vi.fn().mockResolvedValue({ messageId: "1", chatId: "-1001111111111" });
    await telegramPlugin.outbound!.sendText!({
      cfg,
      to: input.to,
      text: "hello",
      threadId,
      deps: { telegram: send },
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      input.to,
      "hello",
      expect.objectContaining({ messageThreadId: 5 }),
    );
  });

  it.each(["send", "dice"] as const)(
    "counts a Telegram %s by the topic it was delivered to",
    async (action) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", plugin: telegramPlugin, source: "test" }]),
      );
      const chat = "-1001111111111";
      const answers = (actionParams: Record<string, unknown>, deliveredThreadId: string) =>
        isDeliveredCurrentSourceReply({
          action,
          channel: "telegram",
          cfg: {},
          actionParams,
          sessionKey: `agent:main:telegram:group:${chat}:topic:5`,
          toolContext: {
            currentChannelId: `telegram:${chat}:topic:5`,
            currentChannelProvider: "telegram",
            currentThreadTs: "5",
          },
          deliveredPayload: {
            ok: true,
            messageId: "1",
            chatId: chat,
            receipt: { parts: [], threadId: deliveredThreadId },
          },
        });
      expect(answers({ target: `${chat}:topic:5` }, "5")).toBe(true);
      expect(answers({ target: `${chat}:topic:7`, threadId: "5" }, "5")).toBe(true);
      expect(answers({ to: `${chat}:topic:7`, messageThreadId: 5 }, "5")).toBe(true);
      expect(answers({ target: chat, messageThreadId: 0 }, "5")).toBe(true);
      expect(answers({ target: `${chat}:topic:5`, threadId: "7" }, "7")).toBe(false);
      expect(answers({ target: `${chat}:topic:7` }, "7")).toBe(false);
      expect(answers({ target: "-1002222222222:topic:7", threadId: "5" }, "5")).toBe(false);
    },
  );

  it("retains direct-operator cross-provider reads", async () => {
    await expect(
      runWorkspaceAction({
        action: "read",
        params: { channel: "workspace", target: "C12345678" },
        defaultAccountId: "default",
        conversationReadOrigin: "direct-operator",
        toolContext: { currentChannelId: "forum-current", currentChannelProvider: "forum" },
      }),
    ).resolves.toMatchObject({ kind: "action", channel: "workspace", action: "read" });
    expect(handleWorkspaceAction).toHaveBeenCalledOnce();
  });

  it("retains explicit cross-provider restrictions for direct operators", async () => {
    await expect(
      runWorkspaceAction({
        cfg: crossProviderRestrictedConfig,
        action: "pin",
        params: {
          channel: "forum",
          target: "@opsbot",
          messageId: "forum-message-1",
        },
        conversationReadOrigin: "direct-operator",
        toolContext: workspaceContext,
        dryRun: true,
      }),
    ).rejects.toThrow(/Cross-context messaging denied/);
  });
});
