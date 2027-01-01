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
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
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

  it.each([{ topLevel: true }, { threadId: null }])(
    "does not recover a suppressed thread from the source session for %j",
    async (selection) => {
      const route = vi.fn(() => null);
      const sendText = vi.fn().mockResolvedValue(receipt("testchat", "m1", "C1"));
      registerTestChatPlugin(
        { deliveryMode: "direct", sendText },
        {
          messaging: { resolveOutboundSessionRoute: route },
          threading: { resolveAutoThreadId: () => "current" },
        },
      );
      const base = "agent:main:testchat:channel:c1";
      await runMessageAction({
        agentId: "main",
        sourceReplySessionKey: `${base}:thread:current`,
        params: { target: "channel:C1", message: "at the root", ...selection },
      });
      expect(route).toHaveBeenCalledWith(
        expect.objectContaining({ currentSessionKey: base, threadId: undefined }),
      );
      expect(mockFirstRecordArg(sendText, "send text").threadId).toBeUndefined();
    },
  );

  it.each([
    { field: "mediaUrl", source: { mediaUrl: "https://example.com/photo.png" } },
    { field: "mediaUrls", source: { mediaUrls: ["https://example.com/photo.png"] } },
    { field: "attachments", source: { attachments: [{ url: "https://example.com/photo.png" }] } },
  ])("keeps the bound LINE sender and prefix when $field replaces a buffer", async ({ source }) => {
    const { linePlugin } = await loadBundledPluginFacade<{ linePlugin: ChannelPlugin }>({
      pluginId: "line",
      artifactBasename: "channel-plugin-api.ts",
    });
    const to = "C1234567890abcdef1234567890abcdef";
    const sendMedia = vi.fn().mockResolvedValue(receipt("line", "m1", to));
    const request = vi.fn();
    const buffer = "YWJj";
    expect(linePlugin.actions?.resolveExecutionMode?.({ action: "send", args: { buffer } })).toBe(
      "gateway",
    );
    registerPlugin(
      "line",
      { deliveryMode: "direct", sendText: vi.fn(), sendMedia },
      {
        config: {
          listAccountIds: () => ["default", "work"],
          resolveAccount: () => ({ enabled: true }),
          isConfigured: () => true,
        },
        actions: linePlugin.actions,
        messaging: linePlugin.messaging,
        threading: linePlugin.threading,
      },
    );
    await runMessageAction({
      agentId: "main",
      cfg: {
        channels: {
          line: {
            enabled: true,
            responsePrefix: "[Default]",
            accounts: { default: {}, work: { responsePrefix: "[Work]" } },
          },
        },
        bindings: [{ agentId: "main", match: { channel: "line", accountId: "work" } }],
      },
      gateway: { clientName: GATEWAY_CLIENT_NAMES.CLI, mode: GATEWAY_CLIENT_MODES.CLI, request },
      conversationReadOrigin: "direct-operator",
      params: { channel: "line", target: `line:group:${to}`, message: "Photo", buffer, ...source },
    });
    expect(request).not.toHaveBeenCalled();
    expect(sendMedia).toHaveBeenCalledOnce();
    expect(mockFirstRecordArg(sendMedia, "LINE media")).toMatchObject({
      accountId: "work",
      mediaUrl: "https://example.com/photo.png",
      text: "[Work] Photo",
      to,
    });
  });

  async function slackFirstReply() {
    const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
      pluginId: "slack",
      artifactBasename: "channel-plugin-api.ts",
    });
    const sendText = slackPlugin.outbound?.sendText;
    assert(sendText);
    const sendSlack = vi.fn().mockResolvedValue({ messageId: "message", channelId: "C123" });
    registerPlugin(
      "slack",
      {
        deliveryMode: "direct",
        sendText: (ctx) => sendText({ ...ctx, deps: { sendSlack } }),
      },
      { threading: slackPlugin.threading, messaging: slackPlugin.messaging },
    );
    const thread = "1712345678.000100";
    const hasRepliedRef = { value: false };
    const send = (fields: Record<string, unknown>) =>
      runMessageAction({
        cfg: { channels: { slack: { enabled: true } } },
        params: { channel: "slack", target: "channel:C123", message: "Update", ...fields },
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "C123",
          currentMessageId: thread,
          currentThreadTs: thread,
          hasRepliedRef,
          replyToMode: "first",
        },
      });
    return { thread, hasRepliedRef, send, sendSlack };
  }

  it.each([
    ["message", { message: "[[reply_to:1712345678.000200]] Build passed" }],
    ["alias", { message: "", text: "[[reply_to:1712345678.000200]] Build passed" }],
    [
      "explicit field",
      { message: "[[reply_to:1712345678.000300]] Build passed", replyTo: "1712345678.000200" },
    ],
  ] as const)(
    "selects a Slack parent before consuming the first reply for %s",
    async (_, fields) => {
      const { send, sendSlack, hasRepliedRef } = await slackFirstReply();
      await send({ threadId: "stale", ...fields });
      expect(hasRepliedRef.value).toBe(true);
      await send({});
      expect(sendSlack.mock.calls.map(([, text, options]) => [text, options.threadTs])).toEqual([
        ["Build passed", "1712345678.000200"],
        ["Update", undefined],
      ]);
    },
  );

  it("keeps Slack first reply available after rejecting an invalid parent", async () => {
    const { thread, send, sendSlack, hasRepliedRef } = await slackFirstReply();
    for (const fields of [
      { replyTo: "msg-internal-1" },
      { reply_to: "msg-internal-1" },
      { replyTo: "msg-internal-1", topLevel: true },
      { reply_to: "msg-internal-1", thread_id: null },
      { replyTo: "msg-internal-1", threadId: null },
      { message: "[[reply_to:msg-internal-1]] Build passed", topLevel: true },
      { message: "`[[reply_to:1712345678.000200]]` Build passed", threadId: "stale" },
      { replyTo: "msg-internal-1", threadId: "invalid" },
      { thread_id: " " },
    ]) {
      await expect(send(fields)).rejects.toThrow(/timestamp/);
      expect(hasRepliedRef.value).toBe(false);
      expect(sendSlack).not.toHaveBeenCalled();
    }
    await send({});
    expect(hasRepliedRef.value).toBe(true);
    await send({});
    await send({ threadId: "stale", topLevel: true });
    expect(sendSlack.mock.calls.map((call) => call[2].threadTs)).toEqual([
      thread,
      undefined,
      undefined,
    ]);
  });

  it.each(["first", "all"] as const)(
    "keeps the original reply target when only the LINE delivery address is normalized (%s)",
    async (replyToMode) => {
      const { linePlugin } = await loadBundledPluginFacade<{ linePlugin: ChannelPlugin }>({
        pluginId: "line",
        artifactBasename: "channel-plugin-api.ts",
      });
      const to = "C1234567890abcdef1234567890abcdef";
      const sendText = vi.fn().mockResolvedValue(receipt("line", "m1", to));
      registerPlugin(
        "line",
        { deliveryMode: "direct", sendText },
        {
          messaging: linePlugin.messaging,
          threading: linePlugin.threading,
        },
      );
      const target = `line:group:${to}`;
      const hasRepliedRef = { value: false };
      await runMessageAction({
        cfg: { channels: { line: { enabled: true } } },
        params: { channel: "line", target, message: "Update" },
        toolContext: {
          currentChannelProvider: "line",
          currentChannelId: target,
          currentMessageId: "123",
          replyToMode,
          hasRepliedRef,
        },
      });
      expect(mockFirstRecordArg(sendText, "send text")).toMatchObject({ to, replyToId: "123" });
      expect(hasRepliedRef.value).toBe(replyToMode === "first");
    },
  );

  it.each([
    ["room:topic:77", 88, true],
    ["room:topic:88", 77, false],
  ] as const)(
    "uses the effective topic for replies and origin markers on %s with threadId %s",
    async (target, selectedId, local) => {
      const sendText = vi.fn().mockResolvedValue(receipt("testchat", "m1", "room"));
      registerTestChatPlugin(
        { deliveryMode: "direct", sendText },
        {
          messaging: { targetResolver: { looksLikeId: (value) => /^room:topic:\d+$/.test(value) } },
          threading: {
            resolveCurrentChannelId: ({ to, threadId }) => `${to.split(":")[0]}:topic:${threadId}`,
          },
        },
      );
      const hasRepliedRef = { value: false };
      await runMessageAction({
        cfg: {
          channels: { testchat: { enabled: true } },
          tools: { message: { crossContext: { marker: { prefix: "Outside " } } } },
        } as OpenClawConfig,
        params: { target, message: "Update", threadId: selectedId },
        toolContext: {
          currentChannelProvider: "testchat",
          currentChannelId: "room:topic:88",
          currentThreadTs: "88",
          currentMessageId: "123",
          replyToMode: "first",
          hasRepliedRef,
        },
      });
      const sent = mockFirstRecordArg(sendText, "send text");
      expect(sent.threadId).toBe(String(selectedId));
      expect(sent.text).toBe(local ? "Update" : "Outside Update");
      expect(sent.replyToId).toBe(local ? "123" : undefined);
      expect(hasRepliedRef.value).toBe(local);
    },
  );

  it("delivers the numeric thread selected by policy instead of inheriting the current thread", async () => {
    const sendText = vi.fn().mockResolvedValue(receipt("testchat", "m1", "C1"));
    registerTestChatPlugin(
      { deliveryMode: "direct", sendText },
      {
        threading: {
          resolveAutoThreadId: () => "99",
          resolveCurrentChannelId: ({ threadId }) => String(threadId),
        },
      },
    );
    await runMessageAction({
      cfg: {
        channels: { testchat: { enabled: true } },
        tools: { message: { crossContext: { allowWithinProvider: false } } },
      } as OpenClawConfig,
      params: { target: "channel:C1", message: "threaded", threadId: 77 },
      toolContext: {
        currentChannelProvider: "testchat",
        currentChannelId: "77",
        currentThreadTs: "99",
      },
    });
    expect(mockFirstRecordArg(sendText, "send text").threadId).toBe("77");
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
