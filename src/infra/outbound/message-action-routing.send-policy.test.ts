import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { mockFirstRecordArg } from "../../test-utils/mock-call-assertions.js";
import { runMessageAction } from "./message-action-runner.js";
import { registerSlackTextPlugin } from "./message-action-runner.test-support.js";

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: unknown }) => params.payload),
}));

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: ttsMocks.maybeApplyTtsToPayload,
}));

const slackConfig = {
  channels: {
    slack: {
      enabled: true,
    },
  },
} as OpenClawConfig;

describe("runMessageAction core send routing", () => {
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    ttsMocks.maybeApplyTtsToPayload
      .mockReset()
      .mockImplementation(async (params: { payload: unknown }) => params.payload);
  });

  it("tells a routeless caller how to recover from a targetless send", async () => {
    const sendText = registerSlackTextPlugin();
    await expect(
      runMessageAction({
        cfg: slackConfig,
        action: "send",
        params: { message: "progress" },
      }),
    ).rejects.toThrow(
      "This turn has no current conversation; pass an explicit target, or reply in normal text.",
    );
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each([
    { name: "agent opt-in", global: false, agent: true, allowed: true },
    { name: "agent restriction", global: true, agent: false, allowed: false },
  ])("preserves $name when WebChat sends to a channel", async (policy) => {
    const sendText = registerSlackTextPlugin();
    const cfg: OpenClawConfig = {
      ...slackConfig,
      tools: {
        message: { crossContext: { allowAcrossProviders: policy.global } },
      },
      agents: {
        entries: {
          main:
            policy.agent === undefined
              ? {}
              : {
                  tools: { message: { crossContext: { allowAcrossProviders: policy.agent } } },
                },
        },
      },
    };
    const send = runMessageAction({
      cfg,
      agentId: "main",
      action: "send",
      params: {
        channel: "slack",
        target: "channel:C123",
        message: "synthetic channel policy probe",
        bestEffort: true,
      },
      toolContext: { currentChannelProvider: "webchat" },
      dryRun: false,
    });
    if (!policy.allowed) {
      await expect(send).rejects.toMatchObject({
        reasonCode: "message_cross_context_denied",
        policyRef: "message-cross-context:provider",
      });
      expect(sendText).not.toHaveBeenCalled();
      return;
    }
    await expect(send).resolves.toMatchObject({
      kind: "send",
      channel: "slack",
      to: "channel:C123",
    });
    expect(sendText).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      to: "channel:C123",
      text: "synthetic channel policy probe",
    });
  });

  it.each([
    { action: "send", args: { threadId: 88 } },
    { action: "send", args: { threadId: "88" } },
    { action: "poll", args: { threadId: 77, messageThreadId: "88" } },
    { action: "poll", args: { threadId: "77", message_thread_id: 88 } },
    { action: "sticker", args: { messageThreadId: 88, fileId: "fixture-sticker" } },
  ] as const)(
    "checks the effective native Telegram $action topic before dispatch for $args",
    async ({ action, args }) => {
      const { telegramPlugin } = await loadBundledPluginFacade<{ telegramPlugin: ChannelPlugin }>({
        pluginId: "telegram",
        artifactBasename: "api.ts",
      });
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
      );
      const target = "-1001:topic:77";
      const invoke = (currentThread: string) =>
        runMessageAction({
          cfg: {
            channels: { telegram: { botToken: "123:test" } },
            tools: { message: { crossContext: { allowWithinProvider: false } } },
          },
          action,
          params: {
            channel: "telegram",
            target,
            ...args,
            ...(action === "poll"
              ? { pollQuestion: "Ready?", pollOption: ["Yes", "No"] }
              : { message: "threaded" }),
          },
          toolContext: {
            currentChannelProvider: "telegram",
            currentChannelId: "-1001:topic:" + currentThread,
            currentThreadTs: currentThread,
          },
          dryRun: true,
        });
      await expect(invoke("77")).rejects.toMatchObject({
        reasonCode: "message_cross_context_denied",
        policyRef: "message-cross-context:target",
      });
      if (action === "poll") {
        await expect(invoke("88")).resolves.toMatchObject({ kind: "poll", dryRun: true });
      }
    },
  );

  it("checks Discord stickers against the destination channel even with a thread ID", async () => {
    const { discordPlugin } = await loadBundledPluginFacade<{ discordPlugin: ChannelPlugin }>({
      pluginId: "discord",
      artifactBasename: "api.ts",
    });
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "discord", source: "test", plugin: discordPlugin }]),
    );
    const invoke = (target: string, threadId: string) =>
      runMessageAction({
        cfg: {
          channels: { discord: { token: "test", actions: { stickers: true } } },
          tools: { message: { crossContext: { allowWithinProvider: false } } },
        },
        action: "sticker",
        params: { channel: "discord", target, threadId, stickerId: ["123456789012345678"] },
        toolContext: {
          currentChannelProvider: "discord",
          currentChannelId: "channel:100000000000000001",
        },
        dryRun: true,
      });
    await expect(invoke("channel:100000000000000001", "100000000000000002")).resolves.toMatchObject(
      {
        action: "sticker",
        dryRun: true,
        to: "channel:100000000000000001",
      },
    );
    await expect(invoke("channel:100000000000000002", "100000000000000001")).rejects.toMatchObject({
      reasonCode: "message_cross_context_denied",
      policyRef: "message-cross-context:target",
    });
  });

  it("accepts Telegram numeric forum topic targets through plugin-owned grammar", async () => {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            outbound: {
              deliveryMode: "direct",
              sendText: vi.fn(),
            },
            messaging: {
              normalizeTarget: (raw) =>
                raw === "-1001234567890:topic:42" ? "telegram:-1001234567890:topic:42" : undefined,
              targetResolver: {
                looksLikeId: (raw) => raw === "-1001234567890:topic:42",
              },
            },
          }),
        },
      ]),
    );

    const result = await runMessageAction({
      cfg: {
        channels: {
          telegram: {
            botToken: "123:test",
          },
        },
      } as OpenClawConfig,
      action: "send",
      params: {
        channel: "telegram",
        target: "-1001234567890:topic:42",
        message: "topic hello",
      },
      dryRun: true,
    });

    if (result.kind !== "send") {
      throw new Error(`Expected send result, got ${result.kind}`);
    }
    const payload = result.payload as { dryRun?: boolean; to?: string };
    expect(result.to).toBe("telegram:-1001234567890:topic:42");
    expect(payload.to).toBe("telegram:-1001234567890:topic:42");
    expect(payload.dryRun).toBe(true);
  });

  it("uses best-effort delivery for implicit message-tool-only source replies", async () => {
    const sendText = registerSlackTextPlugin();

    const result = await runMessageAction({
      cfg: slackConfig,
      action: "send",
      params: {
        message: "visible source reply",
        bestEffort: false,
      },
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "channel:C123",
      },
      sessionKey: "agent:main:slack:channel:C123",
      sourceReplyDeliveryMode: "message_tool_only",
      dryRun: false,
    });

    expect(result.kind).toBe("send");
    expect(sendText).toHaveBeenCalledOnce();
  });

  it.each(["channel:agent:main:main"])(
    "rejects implicit delivery to internal session %s before sending",
    async (currentChannelId) => {
      const sendText = registerSlackTextPlugin();

      await expect(
        runMessageAction({
          cfg: slackConfig,
          action: "send",
          params: {
            channel: "slack",
            message: "do not deliver to a session key",
          },
          toolContext: {
            currentChannelProvider: "slack",
            currentChannelId,
          },
          sessionKey: "agent:main:subagent:worker",
          dryRun: false,
        }),
      ).rejects.toThrow(/requires a target/i);

      expect(sendText).not.toHaveBeenCalled();
    },
  );

  it("delivers to a real current conversation instead of an internal session channel", async () => {
    const sendText = registerSlackTextPlugin();

    const result = await runMessageAction({
      cfg: slackConfig,
      action: "send",
      params: {
        channel: "slack",
        message: "deliver to the actual conversation",
      },
      toolContext: {
        currentChannelProvider: "slack",
        currentChannelId: "agent:main:subagent:worker",
        currentMessagingTarget: "channel:C123",
      },
      sessionKey: "agent:main:subagent:worker",
      dryRun: false,
    });

    expect(result).toMatchObject({
      kind: "send",
      channel: "slack",
      to: "channel:C123",
    });
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      to: "channel:C123",
      text: "deliver to the actual conversation",
    });
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("preserves required delivery when message-tool-only sends target another conversation", async () => {
    const sendText = registerSlackTextPlugin();

    await expect(
      runMessageAction({
        cfg: slackConfig,
        action: "send",
        params: {
          target: "channel:C999",
          message: "explicit durable send",
          bestEffort: false,
        },
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "channel:C123",
        },
        sessionKey: "agent:main:slack:channel:C123",
        sourceReplyDeliveryMode: "message_tool_only",
        dryRun: false,
      }),
    ).rejects.toThrow("missing reconcileUnknownSend");
    expect(sendText).not.toHaveBeenCalled();
  });

  it("preserves required delivery when message-tool-only sends to another explicit channel", async () => {
    const sendText = vi.fn().mockResolvedValue({
      channel: "telegram",
      messageId: "m1",
      chatId: "C999",
    });
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "telegram",
          source: "test",
          plugin: createOutboundTestPlugin({
            id: "telegram",
            outbound: {
              deliveryMode: "direct",
              sendText,
            },
          }),
        },
      ]),
    );

    await expect(
      runMessageAction({
        cfg: {
          channels: {
            telegram: {
              enabled: true,
            },
          },
          tools: {
            message: {
              crossContext: {
                allowAcrossProviders: true,
              },
            },
          },
        } as OpenClawConfig,
        action: "send",
        params: {
          channel: "telegram",
          message: "explicit channel-only durable send",
          bestEffort: false,
        },
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "channel:C123",
        },
        sessionKey: "agent:main:slack:channel:C123",
        sourceReplyDeliveryMode: "message_tool_only",
        dryRun: false,
      }),
    ).rejects.toThrow("missing reconcileUnknownSend");
    expect(sendText).not.toHaveBeenCalled();
  });
});
