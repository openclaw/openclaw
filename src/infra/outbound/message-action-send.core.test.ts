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
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { addTestHook } from "../../plugins/hooks.test-helpers.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createOutboundTestPlugin, createTestRegistry } from "../../test-utils/channel-plugins.js";
import { expectPartialCall } from "../../test-utils/expect-partial-call.js";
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
  overrides: Partial<ChannelPlugin>,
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
    resetGlobalHookRunner();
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

  it("keeps the cross-context origin when a message_sending hook replaces the card", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "sent-1", "abc"));
    const plugin = {
      ...createOutboundTestPlugin({
        id: "testchat",
        outbound: { deliveryMode: "direct", sendText },
      }),
      messaging: {
        buildCrossContextPresentation: ({
          originLabel,
          message,
        }: {
          originLabel: string;
          message: string;
        }) => ({
          blocks: [
            ...(message.trim() ? [{ type: "text" as const, text: message }] : []),
            { type: "context" as const, text: `From ${originLabel}` },
          ],
        }),
      },
    } satisfies ChannelPlugin;
    const registry = createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]);
    const seen: unknown[] = [];
    addTestHook({
      registry,
      pluginId: plugin.id,
      hookName: "message_sending",
      handler: ((event: { presentation?: unknown }) => {
        seen.push(event.presentation);
        return { content: "", presentation: { blocks: [{ type: "text", text: "rewritten" }] } };
      }) as never,
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);

    await runMessageAction({
      params: { message: "hello" },
      toolContext: { currentChannelId: "origin-room", currentChannelProvider: "testchat" },
    });

    expect(seen).toEqual([{ blocks: [{ type: "text", text: "hello" }] }]);
    const text = sendText.mock.calls[0]?.[0].text;
    expect(text).toContain("rewritten");
    expect(text).toContain("From ");
    expect(text).toContain("origin-room");
  });

  it("routes a callback from a hook's replacement card to the agent", async () => {
    const rendered: unknown[] = [];
    const plugin = createOutboundTestPlugin({
      id: "testchat",
      outbound: {
        deliveryMode: "direct",
        sendText: vi.fn().mockResolvedValue(receipt("testchat", "sent-1", "abc")),
        renderPresentation: ({ payload, presentation }) => {
          rendered.push(presentation);
          return payload;
        },
      },
    });
    const registry = createTestRegistry([{ pluginId: plugin.id, source: "test", plugin }]);
    const card = (value: string) => ({
      blocks: [
        { type: "buttons", buttons: [{ label: "Yes", action: { type: "callback", value } }] },
      ],
    });
    const seen: unknown[] = [];
    addTestHook({
      registry,
      pluginId: plugin.id,
      hookName: "message_sending",
      handler: ((event: { presentation?: unknown }) => {
        seen.push(event.presentation);
        return { presentation: card("approve-42") };
      }) as never,
    });
    setActivePluginRegistry(registry);
    initializeGlobalHookRunner(registry);

    await runMessageAction({
      params: { message: "Deploy?", presentation: card("approve-41") },
    });

    expect(seen).toEqual([card("approve-41")]);
    expect(rendered).toEqual([card("::approve-42")]);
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
    expectPartialCall(request, {
      method: "send",
      params: expect.objectContaining({ mediaUrl: staged, mediaUrls: [staged] }),
    });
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

  it.each([
    { from: "the Gateway hop", gatewayOwnedDelivery: true, spokenText: "" },
    { from: "the model", gatewayOwnedDelivery: false, spokenText: undefined },
  ])("marks speech only from $from", async ({ gatewayOwnedDelivery, spokenText }) => {
    const sendPayload = vi.fn().mockResolvedValue(receipt("testchat", "voice-1", "c1"));
    registerTestChatPlugin(
      { deliveryMode: "direct", sendText: vi.fn(), sendPayload },
      {
        actions: {
          describeMessageTool: () => ({ actions: ["send"] }),
          prepareSendPayload: async ({ payload }) => payload,
        },
      },
    );

    await runMessageAction({
      gatewayOwnedDelivery,
      params: {
        mediaUrl: "https://example.com/voice.ogg",
        asVoice: true,
        spokenText: "Only spoken",
        presentation: {
          blocks: [{ type: "buttons", buttons: [{ label: "Retry", value: "r" }] }],
        },
      },
    });

    expect(sendPayload).toHaveBeenCalledOnce();
    expect(sendPayload.mock.calls[0]![0].payload).toMatchObject({ audioAsVoice: true });
    expect(sendPayload.mock.calls[0]![0].payload.spokenText).toBe(spokenText);
  });

  it.each([
    { prefix: " [Nexus]", message: " [Nexus] Your parcel", text: "[Nexus] Your parcel" },
    { prefix: "  [Nexus]", message: "  [Nexus] Your parcel", text: "  [Nexus] Your parcel" },
    { prefix: "  Bot", message: "Bot status", text: "  Bot Bot status" },
    { prefix: "Bot ", message: "Botany update", text: "Bot  Botany update" },
    { prefix: " Bot", message: "Botany update", text: " Bot Botany update" },
  ])("adds prefix '$prefix' once at the Gateway hop: $message", async (testCase) => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "t1", "c1"));
    registerTestChatPlugin({ deliveryMode: "direct", sendText });

    await runMessageAction({
      cfg: { channels: { testchat: { enabled: true, responsePrefix: testCase.prefix } } },
      gatewayOwnedDelivery: true,
      params: { message: testCase.message },
    });

    expect(sendText).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendText, "send text").text).toBe(testCase.text);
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

    expectPartialCall(ttsMocks.maybeApplyTtsToPayload, {
      kind: "final",
      channel: "testchat",
      payload: expect.objectContaining({
        text: "[Nexus] Visible greeting",
        audioAsVoice: true,
      }),
    });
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
