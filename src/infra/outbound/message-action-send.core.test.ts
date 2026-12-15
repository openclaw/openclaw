import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../packages/gateway-protocol/src/client-info.js";
import {
  extractMessagingToolSend,
  extractMessagingToolSendResult,
} from "../../agents/embedded-agent-messaging-extraction.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { OpenClawConfig } from "../../config/config.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { mockFirstRecordArg } from "../../test-utils/mock-call-assertions.js";
import { createTempHomeEnv } from "../../test-utils/temp-home.js";
import { OutboundDeliveryError } from "./deliver-types.js";
import { getToolResult, runMessageAction as runAction } from "./message-action-runner.js";
import { registerSlackTextPlugin } from "./message-action-runner.test-support.js";

type SendInput = Omit<Parameters<typeof runAction>[0], "action" | "cfg"> & { cfg?: OpenClawConfig };
function runMessageAction({ params, ...input }: SendInput) {
  return runAction({
    action: "send",
    cfg: { channels: { testchat: { enabled: true } } } as OpenClawConfig,
    dryRun: false,
    ...input,
    params: { channel: "testchat", target: "channel:abc", ...params },
  });
}

const ttsMocks = vi.hoisted(() => ({
  maybeApplyTtsToPayload: vi.fn(async (params: { payload: unknown }) => params.payload),
}));

vi.mock("../../tts/tts.runtime.js", () => ({
  maybeApplyTtsToPayload: ttsMocks.maybeApplyTtsToPayload,
}));

function registerPlugin(
  id: string,
  outbound: NonNullable<ChannelPlugin["outbound"]>,
  overrides: Partial<ChannelPlugin> = {},
) {
  const plugin = { ...createOutboundTestPlugin({ id, outbound }), ...overrides };
  setActivePluginRegistry(createTestRegistry([{ pluginId: id, source: "test", plugin }]));
}
function registerTestChatPlugin(
  outbound: NonNullable<ChannelPlugin["outbound"]>,
  overrides: Partial<ChannelPlugin> = {},
) {
  registerPlugin("testchat", outbound, overrides);
}
const receipt = (channel: string, messageId: string, chatId: string) => ({
  channel,
  messageId,
  chatId,
});

describe("runMessageAction core send routing", () => {
  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    ttsMocks.maybeApplyTtsToPayload
      .mockReset()
      .mockImplementation(async (params: { payload: unknown }) => params.payload);
  });

  it.each([
    ["failed", new Error("provider rejected the message"), undefined],
    [
      "partial_failed",
      new OutboundDeliveryError("second send failed", {
        cause: new Error("provider rejected the attachment"),
        results: [{ channel: "testchat", messageId: "first-send-1" }],
        stage: "platform_send",
      }),
      "first-send-1",
    ],
  ] as const)(
    "returns structured %s core delivery outcomes to CLI callers",
    async (expectedStatus, error, expectedMessageId) => {
      const sendText = vi.fn().mockRejectedValue(error);
      registerTestChatPlugin({ deliveryMode: "direct", sendText });

      const result = await runMessageAction({
        params: { message: "hello" },
        gateway: {
          clientName: GATEWAY_CLIENT_NAMES.CLI,
          mode: GATEWAY_CLIENT_MODES.CLI,
        },
        conversationReadOrigin: "direct-operator",
      });

      expect(result).toMatchObject({
        kind: "send",
        handledBy: "core",
        sendResult: {
          deliveryStatus: expectedStatus,
          error: expect.any(String),
          ...(expectedMessageId ? { result: { messageId: expectedMessageId } } : {}),
        },
      });
      expect(sendText).toHaveBeenCalledOnce();
    },
  );

  it.each(["local", "gateway"] as const)(
    "refuses an unplannable run before invoking a %s custom send",
    async (mode) => {
      const handleAction = vi.fn();
      const sendText = vi.fn();
      const request = vi.fn();
      registerTestChatPlugin(
        { deliveryMode: "direct", sendText },
        {
          actions: {
            describeMessageTool: () => ({
              actions: ["send"],
              singleLiteralText: true,
            }),
            handleAction,
            resolveExecutionMode: () => mode,
          },
        },
      );
      await expect(
        runMessageAction({
          params: { message: "hello", accountId: "default" },
          gateway: {
            request,
            clientName: GATEWAY_CLIENT_NAMES.CLI,
            mode: GATEWAY_CLIENT_MODES.CLI,
          },
          beforeTextSend: { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() },
        }),
      ).rejects.toThrow(
        "This adapter cannot verify single-post delivery. Nothing was posted; omit run for a plain send.",
      );
      expect(handleAction).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      expect(sendText).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "routes opted-in posts through core text, not a custom send (dispatch callback: %s)",
    async (dispatch) => {
      const sendText = vi.fn().mockResolvedValue(receipt("testchat", "text-1", "channel:abc"));
      const handleAction = vi.fn(async (ctx: { onPlatformSendDispatch?: () => Promise<void> }) => {
        if (dispatch) {
          await ctx.onPlatformSendDispatch?.();
        }
        return {
          content: [{ type: "text" as const, text: "sent" }],
          details: { ok: true, messageId: "custom" },
        };
      });
      registerTestChatPlugin(
        { deliveryMode: "direct", chunker: (text) => [text], sendText },
        {
          actions: {
            describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }),
            supportsAction: ({ action }) => action === "send",
            handleAction,
          },
        },
      );
      const params = { message: "agenda", accountId: "default" };
      await expect(runMessageAction({ params: { ...params } })).resolves.toMatchObject({
        handledBy: "plugin",
      });
      expect(handleAction).toHaveBeenCalledOnce();
      expect(sendText).not.toHaveBeenCalled();
      const beforeTextSend = { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() };
      await expect(runMessageAction({ params, beforeTextSend })).resolves.toMatchObject({
        handledBy: "core",
        deliveredText: "agenda",
      });
      expect(handleAction).toHaveBeenCalledOnce();
      expect(sendText).toHaveBeenCalledOnce();
      expect(sendText.mock.calls[0]?.[0]).toMatchObject({
        text: "agenda",
        requireExactTarget: true,
      });
    },
  );

  it("uses the direct adapter rather than forwarding a run to a custom Gateway action", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "text-1", "channel:abc"));
    const handleAction = vi.fn();
    const request = vi.fn();
    const prepareSendPayload = vi.fn();
    registerTestChatPlugin(
      { deliveryMode: "direct", chunker: (text) => [text], sendText },
      {
        actions: {
          describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }),
          resolveExecutionMode: () => "gateway",
          prepareSendPayload,
          handleAction,
        },
      },
    );
    await expect(
      runMessageAction({
        params: { message: "agenda", accountId: "default" },
        gateway: { request, clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI },
        beforeTextSend: { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() },
      }),
    ).resolves.toMatchObject({ handledBy: "core", deliveredText: "agenda" });
    expect(sendText).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
    expect(prepareSendPayload).not.toHaveBeenCalled();
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("lets the send owner prepare direct text but rejects a split run before posting", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "text-1", "channel:abc"));
    const handleAction = vi.fn();
    registerTestChatPlugin(
      {
        deliveryMode: "direct",
        textChunkLimit: 4,
        chunker: (text, limit) => [text.slice(0, limit), text.slice(limit)].filter(Boolean),
        sendText,
      },
      {
        actions: {
          describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }),
          prepareSendPayload: async ({ payload }) => payload,
          handleAction,
        },
      },
    );
    const beforeTextSend = { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() };
    const params = { message: "abcdef", accountId: "default" };
    const onDeliveryIntent = vi.fn();
    await expect(
      runMessageAction({ params, beforeTextSend, onDeliveryIntent, requireQueuePersistence: true }),
    ).rejects.toThrow("required durable delivery");
    await expect(runMessageAction({ params, beforeTextSend, onDeliveryIntent })).rejects.toThrow(
      "in one post",
    );
    expect(onDeliveryIntent).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    await expect(
      runMessageAction({ params: { ...params, message: "abc" }, beforeTextSend, onDeliveryIntent }),
    ).resolves.toMatchObject({ deliveredText: "abc" });
    expect(sendText).toHaveBeenCalledOnce();
    expect(onDeliveryIntent).not.toHaveBeenCalled();
    await runMessageAction({ params, onDeliveryIntent });
    expect(onDeliveryIntent).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(sendText.mock.calls.map(([ctx]) => ctx.requireExactTarget)).toEqual([
      true,
      undefined,
      undefined,
    ]);
    expect(handleAction).not.toHaveBeenCalled();
  });

  it("requires literal text support on the selected account even for one unchanged chunk", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "plain-1", "channel:abc"));
    registerTestChatPlugin(
      { deliveryMode: "direct", chunker: (text) => [text], sendText },
      {
        config: {
          listAccountIds: () => ["work", "other"],
          resolveAccount: () => ({ enabled: true }),
          isConfigured: () => true,
        },
        actions: {
          describeMessageTool: ({ accountId }) => ({
            actions: ["send"],
            singleLiteralText: accountId === "work",
          }),
        },
      },
    );
    const params = { message: "user[Thu 2026-07-02] review the agenda", accountId: "other" };
    const beforeTextSend = { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() };
    await expect(runMessageAction({ params, beforeTextSend })).rejects.toThrow("omit run");
    expect(sendText).not.toHaveBeenCalled();
    await runMessageAction({ params });
    expect(sendText).toHaveBeenCalledOnce();
    await runMessageAction({ params: { ...params, accountId: "work" }, beforeTextSend });
    expect(sendText).toHaveBeenCalledTimes(2);
  });

  it("rejects adapter-owned splitting before run but still sends ordinary Slack text", async () => {
    const sendText = registerSlackTextPlugin();
    const input = {
      cfg: { channels: { slack: { enabled: true, textChunkLimit: 8 } } },
      params: {
        channel: "slack",
        target: "channel:C123",
        accountId: "default",
        message: "alpha <<",
      },
    };
    await expect(
      runMessageAction({
        ...input,
        beforeTextSend: { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() },
      }),
    ).rejects.toThrow("omit run");
    expect(sendText).not.toHaveBeenCalled();
    await runMessageAction(input);
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("keeps the run post text-only when automatic speech is enabled", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "text-1", "channel:abc"));
    const sendMedia = vi.fn();
    registerTestChatPlugin(
      {
        deliveryMode: "direct",
        chunker: (text) => [text],
        sendText,
        sendMedia,
      },
      {
        actions: {
          describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }),
        },
      },
    );
    ttsMocks.maybeApplyTtsToPayload.mockResolvedValueOnce({
      mediaUrl: "file:///tmp/voice.ogg",
      audioAsVoice: true,
    });
    const result = await runMessageAction({
      cfg: { channels: { testchat: { enabled: true } }, tts: { auto: "always" } } as OpenClawConfig,
      params: { message: "Please review the prepared agenda.", accountId: "default" },
      beforeTextSend: { bind: vi.fn().mockResolvedValue(undefined), validate: vi.fn() },
    });
    expect(ttsMocks.maybeApplyTtsToPayload).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ deliveredText: "Please review the prepared agenda." });
  });

  it("keeps throwing core delivery failures for non-CLI callers", async () => {
    const sendText = vi.fn().mockRejectedValue(new Error("provider rejected the message"));
    registerTestChatPlugin({ deliveryMode: "direct", sendText });

    await expect(runMessageAction({ params: { message: "hello" } })).rejects.toThrow(
      "provider rejected the message",
    );
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("checks relative attachments against the DM sender's read policy before Gateway delivery", async ({
    onTestFinished,
  }) => {
    const { home, restore } = await createTempHomeEnv("gateway-media-");
    onTestFinished(restore);
    const workspace = path.join(home, "workspace");
    await fs.mkdir(workspace);
    await fs.writeFile(path.join(workspace, "report.txt"), "report");
    registerTestChatPlugin({ deliveryMode: "gateway", sendText: vi.fn() });
    const request = vi.fn().mockResolvedValue({ messageId: "sent" });
    const sessionKey = "agent:main:main";
    const send = (senderId: string) =>
      runMessageAction({
        cfg: {
          agents: { entries: { main: { workspace } } },
          tools: { toolsBySender: { "channel:testchat:limited": { deny: ["read"] } } },
        },
        sessionKey,
        agentId: "main",
        requesterOrigin: { sessionKey, messageProvider: "testchat", chatType: "direct", senderId },
        params: { media: "report.txt" },
        gateway: {
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          request,
        },
      });

    await expect(send("limited")).rejects.toMatchObject({ code: "path-not-allowed" });
    expect(request).not.toHaveBeenCalled();

    const result = await send("allowed");
    const staged = result.kind === "send" && result.sendResult?.mediaUrl;
    assert(staged);
    expect(path.isAbsolute(staged)).toBe(true);
    expect(staged).not.toBe(path.join(workspace, "report.txt"));
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "send",
        params: expect.objectContaining({ mediaUrl: staged, mediaUrls: [staged] }),
      }),
    );
    await expect(fs.readFile(staged, "utf8")).resolves.toBe("report");
  });

  it("does not misclassify send as poll when zero-valued poll params are present", async () => {
    const sendMedia = vi.fn().mockResolvedValue(receipt("testchat", "m2", "c1"));
    registerTestChatPlugin({
      deliveryMode: "direct",
      sendText: vi.fn().mockResolvedValue(receipt("testchat", "t2", "c1")),
      sendMedia,
    });
    const result = await runMessageAction({
      params: {
        media: "https://example.com/file.txt",
        message: "hello",
        pollDurationHours: 0,
        pollDurationSeconds: 60,
        pollMulti: false,
        pollPublic: true,
        pollAnonymous: false,
        pollOptionIndex: 0,
        pollQuestion: "",
        pollOption: [],
      },
    });

    expect(result.kind).toBe("send");
    expect(sendMedia).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendMedia, "send media")).toMatchObject({
      text: "hello",
      mediaUrl: "https://example.com/file.txt",
    });
  });

  it.each([
    { source: "inline", message: "[[reply_to:42]] agenda" },
    { source: "explicit", message: "agenda", replyTo: "42" },
    { source: "implicit", message: "agenda" },
    { source: "adapter", message: "agenda" },
  ])("rejects the $source reply parent only for run", async ({ source, ...params }) => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "m1", "channel:abc"));
    const bind = vi.fn();
    registerTestChatPlugin(
      {
        deliveryMode: "direct",
        chunker: (text) => [text],
        sendText,
        normalizePayload:
          source === "adapter" ? ({ payload }) => ({ ...payload, replyToId: "42" }) : undefined,
      },
      { actions: { describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }) } },
    );
    const input = {
      params: { ...params, accountId: "default" },
      toolContext:
        source === "implicit"
          ? {
              currentChannelProvider: "testchat",
              currentChannelId: "channel:abc",
              currentMessageId: "42",
              replyToMode: "all" as const,
            }
          : undefined,
    };
    await expect(
      runMessageAction({ ...input, beforeTextSend: { bind, validate: vi.fn() } }),
    ).rejects.toThrow("Nothing was posted");
    expect(bind).toHaveBeenCalledTimes(source === "adapter" ? 1 : 0);
    expect(sendText).not.toHaveBeenCalled();

    await runMessageAction(input);
    expect(sendText).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendText, "ordinary reply")).toMatchObject({
      text: "agenda",
      replyToId: "42",
    });
  });

  it("explains how to recover from a resolved thread before posting", async () => {
    const sendText = vi.fn();
    const bind = vi.fn();
    registerTestChatPlugin(
      { deliveryMode: "direct", chunker: (text) => [text], sendText },
      {
        actions: { describeMessageTool: () => ({ actions: ["send"], singleLiteralText: true }) },
        threading: { resolveAutoThreadId: () => "topic-1" },
      },
    );
    await expect(
      runMessageAction({
        params: { message: "agenda", accountId: "default" },
        toolContext: {
          currentChannelProvider: "testchat",
          currentChannelId: "channel:abc",
          currentThreadTs: "topic-1",
        },
        beforeTextSend: { bind, validate: vi.fn() },
      }),
    ).rejects.toThrow(
      "Nothing was posted; post to a bound group without a reply target or thread, or omit run for a plain send.",
    );
    expect(bind).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("preserves an explicit provider reply target with its canonical thread root", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "m1", "C1"));
    registerTestChatPlugin(
      { deliveryMode: "direct", sendText },
      {
        threading: {
          resolveAutoThreadId: ({ toolContext, replyToId }) =>
            replyToId === toolContext?.currentMessageId ? toolContext?.currentThreadTs : undefined,
          resolveReplyTransport: ({ threadId }) => {
            const root = threadId == null ? undefined : String(threadId);
            return { replyToId: root, threadId: root };
          },
        },
      },
    );

    await runMessageAction({
      params: {
        channel: "testchat",
        target: "channel:C1",
        message: "threaded",
        replyTo: "child-1",
      },
      preparedMessageId: "platform-message-1",
      toolContext: {
        currentChannelProvider: "testchat",
        currentChannelId: "channel:C1",
        currentThreadTs: "root-1",
        currentMessageId: "child-1",
        replyToMode: "all",
      },
    });

    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      replyToId: "root-1",
      replyToIdSource: "explicit",
      threadId: "root-1",
      preparedMessageId: "platform-message-1",
    });
  });

  it.each([
    ["first", {}, ["source-1", undefined], "implicit", "first"],
    ["all", {}, ["source-1", "source-1"], "implicit", "all"],
    ["off", { replyTo: "explicit-1" }, ["explicit-1", "explicit-1"], "explicit", undefined],
  ] as const)(
    "carries resolved reply facts through durable chunk fanout in %s mode",
    async (replyToMode, params, expectedReplyIds, expectedSource, expectedMode) => {
      const sendText = vi.fn().mockImplementation(async ({ text }: { text: string }) => ({
        channel: "testchat",
        messageId: text,
      }));
      registerTestChatPlugin({
        deliveryMode: "gateway",
        textChunkLimit: 2,
        chunker: (text, limit) => [text.slice(0, limit), text.slice(limit)],
        sendText,
      });

      await runMessageAction({
        params: {
          channel: "testchat",
          target: "channel:C1",
          message: "abcd",
          ...params,
        },
        gatewayOwnedDelivery: true,
        toolContext: {
          currentChannelProvider: "testchat",
          currentChannelId: "channel:C1",
          currentMessagingTarget: "channel:C1",
          currentMessageId: "source-1",
          replyToMode,
          hasRepliedRef: { value: false },
        },
      });

      expect(sendText.mock.calls.map(([call]) => call.replyToId)).toEqual(expectedReplyIds);
      expect(sendText.mock.calls[0]?.[0]).toMatchObject({
        replyToIdSource: expectedSource,
        replyToMode: expectedMode,
      });
    },
  );

  it.each([
    { name: "plugin default", expected: "ada" },
    { name: "sole named account", accountIds: ["ada"], expected: "ada" },
    { name: "agent binding", boundAccountId: "default", expected: "default" },
    {
      name: "host before binding",
      defaultAccountId: "ada",
      boundAccountId: "default",
      expected: "ada",
    },
    {
      name: "explicit before host",
      accountId: "default",
      defaultAccountId: "ada",
      expected: "default",
    },
    { name: "empty account prefix", prefix: "", expected: "ada" },
    { name: "gateway-owned adapter", gatewayOwnedDelivery: true, expected: "ada" },
  ])("uses one account for delivery and prefix: $name", async (testCase) => {
    const sendText = registerSlackTextPlugin(
      testCase.accountIds ?? ["default", "ada"],
      testCase.accountIds ? undefined : "ada",
      testCase.gatewayOwnedDelivery ? "gateway" : "direct",
    );
    const messageArgs = {
      action: "send",
      channel: "slack",
      target: "channel:OTHER",
      message: "hello world",
      ...(testCase.accountId ? { accountId: testCase.accountId } : {}),
    };
    const pending = extractMessagingToolSend("message", messageArgs);
    expect(pending).toBeDefined();
    const result = await runMessageAction({
      cfg: {
        channels: {
          slack: {
            enabled: true,
            responsePrefix: "[ROOT]",
            accounts: { ada: { responsePrefix: testCase.prefix ?? "[ADA]" } },
          },
        },
        ...(testCase.boundAccountId
          ? {
              bindings: [
                {
                  agentId: "main",
                  match: { channel: "slack", accountId: testCase.boundAccountId },
                },
              ],
            }
          : {}),
      } as OpenClawConfig,
      agentId: "main",
      defaultAccountId: testCase.defaultAccountId,
      gatewayOwnedDelivery: testCase.gatewayOwnedDelivery,
      params: { ...messageArgs },
    });
    const confirmed = extractMessagingToolSendResult(pending!, getToolResult(result));
    expect(confirmed.accountId).toBe(testCase.expected);
    const prefix = testCase.expected === "default" ? "[ROOT]" : (testCase.prefix ?? "[ADA]");
    expect(sendText).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({
      accountId: testCase.expected,
      text: prefix ? `${prefix} hello world` : "hello world",
    });
  });

  it.each([
    ["one\\ntwo", "one\ntwo"],
    ["one\ntwo\\nthree", "one\ntwo\nthree"],
    ['Before\\n`printf("%d\\n", x);`\\nafter', 'Before\n`printf("%d\\n", x);`\nafter'],
    ["Use ``a`b\\nc``\\nnext", "Use ``a`b\\nc``\nnext"],
    [
      'Fix:\n```c\nprintf("%d\\n", x);\n```\nEnd\\nnext',
      'Fix:\n```c\nprintf("%d\\n", x);\n```\nEnd\nnext',
    ],
    ["~~~\na\\nb\n~~~\nEnd\\nnext", "~~~\na\\nb\n~~~\nEnd\nnext"],
    ["Code:\n\n    a\\nb\n\nEnd\\nnext", "Code:\n\n    a\\nb\n\nEnd\nnext"],
  ])("unescapes newlines only outside code in %j", async (message, expected) => {
    const sendText = registerSlackTextPlugin();
    await runMessageAction({
      cfg: { channels: { slack: { enabled: true } } },
      params: { channel: "slack", target: "channel:OTHER", message },
    });
    expect(mockFirstRecordArg(sendText, "send text").text).toBe(expected);
  });

  it("leaves media-only sends without a responsePrefix", async () => {
    const sendMedia = vi.fn().mockResolvedValue(receipt("slack", "m1", "C123"));
    registerPlugin(
      "slack",
      {
        deliveryMode: "direct",
        sendText: vi.fn().mockResolvedValue(receipt("slack", "t1", "C123")),
        sendMedia,
      },
      {
        config: {
          listAccountIds: () => ["default"],
          resolveAccount: () => ({ enabled: true }),
          isConfigured: () => true,
        },
      },
    );

    await runMessageAction({
      cfg: {
        channels: { slack: { enabled: true, responsePrefix: "[Nexus]" } },
      } as OpenClawConfig,
      params: {
        channel: "slack",
        target: "channel:OTHER",
        media: "https://example.com/cat.png",
      },
    });

    expect(sendMedia).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendMedia, "send media").text ?? "").toBe("");
  });

  it("preserves structured speech through response prefixes when automatic TTS is off", async () => {
    const sendMedia = vi.fn().mockResolvedValue(receipt("testchat", "voice-1", "c1"));
    ttsMocks.maybeApplyTtsToPayload.mockResolvedValueOnce({
      mediaUrl: "file:///tmp/openclaw-voice.ogg",
      audioAsVoice: true,
      spokenText: "hello there",
    });
    registerTestChatPlugin({
      deliveryMode: "direct",
      sendText: vi.fn(),
      sendMedia,
    });

    await runMessageAction({
      cfg: {
        channels: { testchat: { enabled: true, responsePrefix: "[Nexus]" } },
        tts: { auto: "off" },
      } as OpenClawConfig,
      params: {
        message: "Visible greeting",
        voiceText: "hello there",
        voiceProvider: "mock",
        voiceId: "voice-7",
        asVoice: true,
      },
      sessionKey: "agent:main:testchat:channel:abc",
    });

    expect(ttsMocks.maybeApplyTtsToPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "final",
        channel: "testchat",
        payload: expect.objectContaining({
          text: "[Nexus] Visible greeting",
          audioAsVoice: true,
        }),
      }),
    );
    const ttsPayload = mockFirstRecordArg(ttsMocks.maybeApplyTtsToPayload, "TTS payload").payload;
    expect(typeof ttsPayload === "object" && ttsPayload !== null).toBe(true);
    expect(getReplyPayloadMetadata(ttsPayload as object)?.tts).toEqual({
      tagged: true,
      text: "hello there",
      directives: [{ provider: "mock", values: { voiceid: "voice-7" } }],
    });
    expect(sendMedia).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendMedia, "send media")).toMatchObject({
      text: "",
      mediaUrl: "file:///tmp/openclaw-voice.ogg",
      audioAsVoice: true,
    });
  });
});
