import { expect, it } from "vitest";
import { filterMessagingToolReplyPayload } from "../../auto-reply/reply/reply-payloads-dedupe.js";
import {
  applyProgressPostMutation,
  progressPostKey,
  visibleMessageText,
  visibleMessagingToolEvidence,
} from "../embedded-agent-helpers/messaging-dedupe.js";
import { isDeliveredMessagingToolResult } from "../embedded-agent-message-tool-source-reply.js";
import {
  collectMessagingMediaUrlsFromRecord,
  collectMessagingMediaUrlsFromToolResult,
} from "../embedded-agent-tool-media.js";
import { resolveAgentHarnessToolResultPresentation } from "./tool-result-facts.js";
import {
  createTelemetry,
  recordTelemetry,
  textToolResult,
} from "./tool-result-facts.test-support.js";

it.each(["rejected", "plugin-defined-outcome"])(
  "treats plugin-owned status %s as successful by default",
  (status) => {
    const result = textToolResult(`Proposal is ${status}.`, { status });
    expect(
      resolveAgentHarnessToolResultPresentation({ result, executionIsError: false }),
    ).toMatchObject({ result, isError: false });
  },
);
it("combines direct, detail and JSON tool-result media in first-seen order", () => {
  expect(
    collectMessagingMediaUrlsFromToolResult({
      media: "first.png",
      details: { mediaUrls: ["first.png", "second.png"] },
      content: [
        { type: "text", text: JSON.stringify({ filePath: "third.png", mediaUrl: "second.png" }) },
      ],
    }),
  ).toEqual(["first.png", "second.png", "third.png"]);
});

it("keeps canonical message references deduplicated without accepting harness aliases", () => {
  expect(
    collectMessagingMediaUrlsFromRecord({
      media: " same.png ",
      mediaUrl: "same.png",
      media_url: "ignored-scalar.png",
      imageUrl: "ignored-image.png",
      mediaUrls: ["same.png", "array.png"],
      media_urls: ["ignored-array.png"],
      attachments: [{ filePath: "attached.png", url: "same.png", caption: "ignored.png" }],
    }),
  ).toEqual(["same.png", "array.png", "attached.png"]);
});

it.each([
  ["image_generate", { mediaUrl: "/tmp/generated.png" }, false],
  ["tts", { mediaUrl: "/tmp/reply.opus", audioAsVoice: true, trustedLocalMedia: true }, true],
] as const)(
  "preserves %s media and voice metadata without unowned auto-delivery",
  (toolName, media, voice) => {
    const telemetry = recordTelemetry({
      toolName,
      result: textToolResult("Generated media.", { media }),
    });

    expect(telemetry).toMatchObject({
      toolMediaUrls: [media.mediaUrl],
      toolAutoDeliveryMediaUrls: [],
      toolAudioAsVoice: voice,
    });
  },
);

it("records messaging tool side effects", () => {
  const target = {
    provider: "telegram",
    to: "chat-1",
    threadId: "thread-ts-1",
    text: "hello from Codex",
  };
  const telemetry = recordTelemetry({
    toolName: "message",
    result: textToolResult("Sent.", { messageId: "message-1" }),
    args: {
      action: "send",
      mediaUrl: "/tmp/reply.png",
      ...target,
    },
    messagingDelivered: true,
    mediaDeliveryConfirmed: true,
  });

  expect(telemetry).toMatchObject({
    didSendViaMessagingTool: true,
    messagingToolSentTexts: ["hello from Codex"],
    messagingToolSentMediaUrls: ["/tmp/reply.png"],
  });
  expect(telemetry.messagingToolSentTargets).toEqual([
    {
      ...target,
      tool: "message",
      mediaUrls: ["/tmp/reply.png"],
    },
  ]);
});

it("delivers the final after deleting an edited native post unless a separate send still says it", () => {
  const telemetry = createTelemetry();
  const channel = "slack";
  const channelId = "C123";
  const target = { tool: "message", provider: channel, to: channelId };
  const messageId = "first-post";
  const post = { channel, channelId, messageIds: [messageId], ...visibleMessageText("Checking.") };
  const posts = [post];
  const final = { text: "Checks passed." };
  const result = textToolResult("OK", { ok: true });
  function record(action: string, message?: string, sentTarget?: typeof target) {
    const args = {
      channel,
      target: channelId,
      action,
      message,
      ...(action !== "send" && { messageId }),
    };
    recordTelemetry({
      telemetry,
      toolName: "message",
      args,
      result,
      messagingTarget: sentTarget,
      messagingDelivered: isDeliveredMessagingToolResult({ toolName: "message", args, result }),
    });
  }
  function remainingFinal() {
    const visible = visibleMessagingToolEvidence(
      telemetry.messagingToolSentTargets,
      telemetry.messagingToolSentTexts,
    );
    return filterMessagingToolReplyPayload({
      payload: final,
      messageProvider: channel,
      originatingTo: channelId,
      messagingToolSentTargets: visible.messagingToolSentTargets,
      sentTexts: visible.messagingToolSentTexts,
    });
  }
  const first = { ...target, [progressPostKey]: post };
  record("send", post.text, first);
  for (const action of ["edit", "delete"] as const) {
    const text = action === "edit" ? final.text : undefined;
    applyProgressPostMutation(
      posts,
      action,
      channel,
      undefined,
      Object.assign({}, result, {
        [Symbol.for("openclaw.messageAction.appliedMutation")]: { channelId, messageId, text },
      }),
    );
    record(action, text);
    expect(remainingFinal()).toEqual(action === "edit" ? [] : [final]);
  }
  expect(JSON.stringify(telemetry)).not.toContain(final.text);
  record("send", final.text, target);
  expect(remainingFinal()).toEqual([]);
});
