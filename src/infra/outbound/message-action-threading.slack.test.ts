import { expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { normalizeMessageActionInput } from "./message-action-normalization.js";
import {
  resolveAndApplyOutboundReplyToId,
  resolveAndApplyOutboundThreadId,
} from "./message-action-threading.js";

const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
  pluginId: "slack",
  artifactBasename: "channel-plugin-api.ts",
});

it("selects the inline Slack parent from a caption and keeps explicit aliases", () => {
  const select = (args: Record<string, unknown>) =>
    normalizeMessageActionInput({
      action: "send",
      args: {
        target: "channel:C123",
        thread_id: "stale",
        caption: "[[reply_to:1712345678.000200]] Build passed",
        ...args,
      },
      threading: slackPlugin.threading,
    });
  const result = select({});
  expect(result.args.threadId).toBe("1712345678.000200");
  expect(result.args.replyTo).toBe("1712345678.000200");
  expect(select({ reply_to: "1712345678.000300" }).args.threadId).toBe("1712345678.000300");
  expect(() => select({ message: "Prefer the message" })).toThrow(/timestamp/);
});

it.each(["send", "upload-file"] as const)(
  "selects the Slack parent before implicit threading for %s",
  (action) => {
    const thread = "1712345678.000100";
    const normalize = (args: Record<string, unknown>) =>
      normalizeMessageActionInput({
        action,
        args: { target: "channel:C123", ...args },
        threading: slackPlugin.threading,
        toolContext: {
          currentChannelProvider: "slack",
          currentChannelId: "C123",
          currentThreadTs: thread,
          replyToMode: "all",
        },
      }).args;
    expect(() => normalize({ threadId: " " })).toThrow(/timestamp/);
    expect(() => normalize({ thread_id: "" })).toThrow(/timestamp/);
    expect(normalize({ topLevel: true, threadId: "stale" }).threadId).toBeNull();
    expect(normalize({ topLevel: true, threadId: thread }).threadId).toBe(thread);
    expect(normalize({ threadId: null }).threadId).toBeNull();
    expect(normalize({ reply_to: thread, thread_id: " " }).threadId).toBe(thread);
    expect(normalize({ replyTo: "1712345678.000200", threadId: thread }).threadId).toBe(
      action === "send" ? "1712345678.000200" : thread,
    );
  },
);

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
