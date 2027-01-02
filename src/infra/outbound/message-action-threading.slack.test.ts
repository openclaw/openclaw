import { afterEach, describe, expect, it, vi } from "vitest";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import {
  captureDeliveryPlacementEvidence,
  resolveDeliveryPlacementEvidence,
  resolveTranscriptThreadId,
} from "./delivery-placement-evidence.js";
import {
  resolveAndApplyOutboundReplyToId,
  resolveAndApplyOutboundThreadId,
} from "./message-action-threading.js";

const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
  pluginId: "slack",
  artifactBasename: "channel-plugin-api.ts",
});

it("keeps an ordinary message-tool update in the incoming Slack thread", async () => {
  const sendText = slackPlugin.outbound?.sendText;
  if (!sendText) {
    throw new Error("slack outbound.sendText unavailable");
  }
  const cfg = {
    channels: { slack: { botToken: "xoxb-test", appToken: "xapp-test" } },
  };
  const sendSlack = vi.fn().mockResolvedValue({ messageId: "msg-1", channelId: "C123" });
  const toolContext = {
    currentChannelProvider: "slack",
    currentChannelId: "C123",
    currentThreadTs: "1712345678.123456",
    currentMessageId: "1712345688.654321",
    replyToMode: "all" as const,
  };
  const params: Record<string, unknown> = { message: "Still checking." };
  const reply = resolveAndApplyOutboundReplyToId(params, {
    channel: "slack",
    toolContext,
    matchesToolContextTarget: slackPlugin.threading?.matchesToolContextTarget,
  });
  const threadId = resolveAndApplyOutboundThreadId(params, {
    cfg,
    to: "channel:C123",
    toolContext,
    resolveAutoThreadId: slackPlugin.threading?.resolveAutoThreadId,
    resolveReplyTransport: slackPlugin.threading?.resolveReplyTransport,
    replyToIsExplicit: reply?.source === "explicit",
  });

  await sendText({
    cfg,
    to: "channel:C123",
    text: "Still checking.",
    replyToId: String(params.replyTo),
    threadId,
    deps: { sendSlack },
  });

  expect(params.replyTo).toBe("1712345678.123456");
  expect(threadId).toBe("1712345678.123456");
  expect(sendSlack).toHaveBeenCalledExactlyOnceWith(
    "channel:C123",
    "Still checking.",
    expect.objectContaining({ threadTs: "1712345678.123456" }),
  );
});

describe("Slack transcript placement", () => {
  afterEach(() => setActivePluginRegistry(createTestRegistry([])));

  const threadId = "1712345678.123456";
  it.each([
    ["user:U12345678", "D12345678", "D12345678", undefined, undefined],
    ["team:T12345678:channel:C12345678", "C12345678", undefined, threadId, threadId],
    ["team:T12345678:user:U12345678", "U12345678", undefined, undefined, undefined],
    ["team:T12345678:user:U12345678", "U87654321", undefined, undefined, null],
    ["team:T12345678:channel:C12345678", "C87654321", undefined, threadId, null],
    [
      "team:T12345678:channel:C12345678",
      "team:T87654321:channel:C12345678",
      undefined,
      threadId,
      null,
    ],
    ["user:U12345678", "C12345678", undefined, threadId, null],
    ["user:U12345678", "D12345678", "D87654321", threadId, null],
  ] as const)(
    "resolves %s from receipt %s with outer target %s",
    (to, channelId, outer, thread, expected) => {
      setActivePluginRegistry(
        createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]),
      );
      const messageId = "1712345688.654321";
      const receipt = createMessageReceiptFromOutboundResults({
        results: [{ channel: "slack", messageId, channelId }],
        threadId: thread,
      });
      const placement = captureDeliveryPlacementEvidence(
        {
          channel: "slack",
          messageId,
          ...(outer ? { target: { kind: "channel" as const, id: outer } } : {}),
          receipt,
        },
        "slack",
      );
      const target = { channel: "slack", to, cfg: {} };
      expect(resolveTranscriptThreadId(target, undefined, placement)).toBe(expected);
      expect(
        resolveDeliveryPlacementEvidence(placement, { ...target, threadId: thread }),
      ).toBeUndefined();
    },
  );
});
