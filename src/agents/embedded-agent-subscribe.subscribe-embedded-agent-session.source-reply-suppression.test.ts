import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantMessage } from "openclaw/plugin-sdk/llm";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildExecResultUpdate } from "../../packages/agent-core/src/operator-messages.js";
import { createBlockReplyPipeline } from "../auto-reply/reply/block-reply-pipeline.js";
import { createBlockReplyDeliveryHandler } from "../auto-reply/reply/reply-delivery.js";
import { createQuietTypingSignaler } from "../auto-reply/reply/reply.test-helpers.js";
import type { ReplyPayload } from "../auto-reply/types.js";
import {
  recordSentMediaDigest,
  sentMediaDigestScope,
  sentMediaDigestsKey,
} from "../media/sent-media-digests.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { recordEmbeddedToolReceipt } from "./embedded-agent-runner/tool-send-receipts.js";
import {
  createSubscribedSessionHarness,
  createStubSessionHarness,
  emitAssistantTextDelta,
  emitAssistantTextEnd,
  emitToolRun,
} from "./embedded-agent-subscribe.e2e-harness.js";
import { subscribeEmbeddedAgentSession } from "./embedded-agent-subscribe.js";

const retryingCompactionEnd = () =>
  ({
    type: "compaction_end",
    reason: "overflow",
    outcome: { status: "completed", tokensBefore: 100, tokensAfter: 50, willRetry: true },
  }) as const;

function createBlockReplyHarness(
  blockReplyBreak: "message_end" | "text_end",
  options: Pick<
    Parameters<typeof subscribeEmbeddedAgentSession>[0],
    | "sourceReplyDeliveryMode"
    | "hasDeliveredMessageToolOnlySourceReply"
    | "onDeliveredMessageToolOnlySourceReply"
    | "reasoningMode"
    | "onReasoningEnd"
    | "onReasoningStream"
    | "onToolResult"
    | "verboseLevel"
    | "messageChannel"
    | "sessionKey"
    | "currentChannelId"
    | "currentMessagingTarget"
  > = {},
  withBlockReply = true,
) {
  const { session, emit: rawEmit } = createStubSessionHarness();
  const sessionManager = session.sessionManager;
  const emit = (evt: unknown) => {
    const event = asOptionalRecord(evt);
    const details = asOptionalRecord(asOptionalRecord(event?.result)?.details);
    if (
      event?.type === "tool_execution_end" &&
      event.toolName === "message" &&
      typeof event.toolCallId === "string" &&
      details?.messageDelivery !== undefined
    ) {
      recordEmbeddedToolReceipt(
        sessionManager,
        event.toolCallId,
        { messageDelivery: details.messageDelivery },
        true,
      );
    }
    rawEmit(evt);
  };
  const onBlockReply = vi.fn();
  const subscription = subscribeEmbeddedAgentSession({
    session,
    runId: "run",
    ...(withBlockReply ? { onBlockReply } : {}),
    blockReplyBreak,
    ...options,
  });
  onTestFinished(() => subscription.unsubscribe());
  return {
    emit,
    onBlockReply,
    subscription,
    receipt: (id: string, partialDelivery = false) =>
      recordEmbeddedToolReceipt(
        sessionManager,
        id,
        {
          messageDelivery: {
            status: "settled",
            partialDelivery,
            createdThreadIds: [],
            sourceReplyDelivered: true,
          },
        },
        true,
      ),
  };
}

function startTool(emit: (event: unknown) => void, name: string, id: string, args: unknown) {
  emit({ type: "tool_execution_start", toolName: name, toolCallId: id, args });
}
function endTool(
  emit: (event: unknown) => void,
  name: string,
  id: string,
  result: unknown,
  isError = false,
) {
  emit({ type: "tool_execution_end", toolName: name, toolCallId: id, isError, result });
}

async function emitMessageToolLifecycle(
  emit: (evt: unknown) => void,
  message: string,
  params: {
    toolCallId?: string;
    media?: string;
    to?: string | null;
    action?: string;
    channelId?: string;
    threadId?: string;
    details?: Record<string, unknown>;
  } = {},
) {
  const id = params.toolCallId ?? "tool-message-1";
  startTool(emit, "message", id, {
    action: params.action ?? "send",
    ...(params.to === null ? {} : { to: params.to ?? "+1555" }),
    ...(params.channelId ? { channelId: params.channelId } : {}),
    ...(params.threadId ? { threadId: params.threadId } : {}),
    message,
    media: params.media,
  });
  await Promise.resolve();
  const details = params.details ?? { deliveryStatus: "sent" };
  endTool(emit, "message", id, {
    details: {
      ...details,
      ...(details.deliveryStatus === "sent"
        ? {
            messageDelivery: { status: "settled", partialDelivery: false, createdThreadIds: [] },
          }
        : {}),
    },
  });
}

function emitAssistantMessageEnd(
  emit: (evt: unknown) => void,
  text: string,
  overrides?: Partial<AssistantMessage>,
) {
  const assistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    ...overrides,
  } as AssistantMessage;
  emit({ type: "message_end", message: assistantMessage });
}

function emitAssistantTextEndBlock(emit: (evt: unknown) => void, text: string) {
  emit({ type: "message_start", message: { role: "assistant" } });
  emitAssistantTextDelta({ emit, delta: text });
  emitAssistantTextEnd({ emit });
}

describe("subscribeEmbeddedAgentSession", () => {
  it.each(["matching final", "later text_end", "rewritten result"] as const)(
    "suppresses %s after message-tool delivery",
    async (scenario) => {
      const textEnd = scenario === "later text_end";
      const rewritten = scenario === "rewritten result";
      const { emit, onBlockReply } = createBlockReplyHarness(textEnd ? "text_end" : "message_end", {
        sourceReplyDeliveryMode: scenario === "matching final" ? undefined : "message_tool_only",
        ...(rewritten ? { hasDeliveredMessageToolOnlySourceReply: () => true } : {}),
      });
      await emitMessageToolLifecycle(emit, "This is the answer.", {
        ...(scenario !== "matching final" ? { to: null } : {}),
        ...(rewritten ? { details: { rewritten: true } } : {}),
      });
      if (textEnd) {
        emitAssistantTextEndBlock(emit, "Done.");
      } else {
        emitAssistantMessageEnd(
          emit,
          rewritten ? "Done after rewritten tool result." : "This is the answer.",
        );
      }
      await Promise.resolve();
      if (textEnd) {
        await Promise.resolve();
      }
      expect(onBlockReply).not.toHaveBeenCalled();
    },
  );

  it("delivers a final that repeats a message-tool send inside new text", async () => {
    const { emit, onBlockReply } = createBlockReplyHarness("message_end");
    await emitMessageToolLifecycle(emit, "Deploy started, checking logs now");
    const final = 'Sent "Deploy started, checking logs now". Logs clean.';
    emitAssistantMessageEnd(emit, final);
    await vi.waitFor(() => {
      expect(onBlockReply.mock.calls.map(([payload]) => payload?.text)).toEqual([final]);
    });
  });

  it("suppresses a distinct automatic final after confirmed current-source thread delivery", async () => {
    const { emit, onBlockReply, subscription } = createBlockReplyHarness("message_end", {
      sourceReplyDeliveryMode: "automatic",
    });

    await emitMessageToolLifecycle(emit, "QA-THREAD-RECEIPT-TOOL-OK", {
      action: "thread-reply",
      channelId: "qa-room",
      threadId: "thread-1",
      to: null,
      details: {
        ok: true,
        deliveryStatus: "sent",
        sourceReplyRoute: "current-source",
      },
    });
    emitAssistantMessageEnd(emit, "QA-THREAD-RECEIPT-FINAL-OK");
    await subscription.waitForPendingEvents();

    expect(subscription.getSourceReplyDeliveryState()).toBe("delivered");
    expect(onBlockReply).not.toHaveBeenCalled();
  });

  it("does not suppress source replies after non-message messaging tools send", async () => {
    const { emit, onBlockReply } = createBlockReplyHarness("message_end", {
      sourceReplyDeliveryMode: "message_tool_only",
    });

    startTool(emit, "sessions_send", "tool-sessions-send", {
      message: "Sent to a spawned session.",
    });
    await Promise.resolve();
    endTool(emit, "sessions_send", "tool-sessions-send", { details: { deliveryStatus: "sent" } });
    emitAssistantMessageEnd(emit, "Reply to the current source.");
    await vi.waitFor(() => {
      expect(onBlockReply).toHaveBeenCalledTimes(1);
    });
  });

  it("preserves internal source-reply payloads across compaction retries", async () => {
    const { emit, subscription } = createBlockReplyHarness("message_end", {
      sourceReplyDeliveryMode: "message_tool_only",
    });

    await emitMessageToolLifecycle(emit, "Visible terminal answer.", {
      details: {
        status: "ok",
        deliveryStatus: "sent",
        sourceReplySink: "internal-ui",
        sourceReply: { text: "Visible terminal answer." },
      },
    });
    emit(retryingCompactionEnd());
    await Promise.resolve();

    expect(subscription.getMessagingToolSourceReplyPayloads()).toEqual([
      { text: "Visible terminal answer." },
    ]);
  });

  it("does not expose a reasoning boundary after message-tool-only delivery", async () => {
    const onReasoningStream = vi.fn();
    const onReasoningEnd = vi.fn();
    const { emit } = createBlockReplyHarness("message_end", {
      sourceReplyDeliveryMode: "message_tool_only",
      reasoningMode: "stream",
      onReasoningEnd,
      onReasoningStream,
    });
    emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "thinking", thinking: "private" }] },
      assistantMessageEvent: { type: "thinking_delta", delta: "private" },
    });
    expect(onReasoningStream).toHaveBeenCalledTimes(1);
    await emitMessageToolLifecycle(emit, "Starting the requested work.", { to: null });
    emitAssistantMessageEnd(emit, "Private final output.");
    await Promise.resolve();

    expect(onReasoningEnd).not.toHaveBeenCalled();
  });

  it("keeps the files pending at each input boundary when block replies are off", async () => {
    const { emit, subscription } = createSubscribedSessionHarness({
      runId: "pending-voice",
      builtinToolNames: new Set(["tts"]),
    });
    onTestFinished(() => subscription.unsubscribe());
    const audio = (name: string, audioAsVoice: boolean, toolCallId = name) =>
      emitToolRun({
        emit,
        toolName: "tts",
        toolCallId,
        args: {},
        isError: false,
        result: { details: { media: { mediaUrl: `/tmp/${name}.opus`, audioAsVoice } } },
      });
    audio("first", true);
    emitAssistantMessageEnd(emit, "Done.\nMEDIA:/tmp/first.opus");
    emit({ type: "message_end", message: { role: "user", content: "Again", timestamp: 2 } });
    audio("second", false);
    await subscription.waitForPendingEvents();
    expect(subscription.assistantTexts).toEqual(["Done."]);
    expect(subscription.answerSegments.at(-1)?.followingInputMediaUrls).toEqual(
      new Set(["/tmp/second.opus"]),
    );
    expect(subscription.answerSegments.at(-1)?.pendingToolMedia).toMatchObject({
      mediaUrls: ["/tmp/first.opus"],
      audioAsVoice: true,
    });
    const { readSubscriptionCompletionEvidence } =
      await import("./embedded-agent-runner/run/subscription-completion-evidence.js");
    expect(readSubscriptionCompletionEvidence(subscription)).toMatchObject({
      toolMediaUrls: ["/tmp/first.opus", "/tmp/second.opus"],
      toolVoiceMediaUrls: ["/tmp/first.opus"],
    });
    audio("first", false, "regenerated");
    await subscription.waitForPendingEvents();
    expect(subscription.answerSegments.at(-1)?.pendingToolMedia?.audioAsVoice).toBe(true);
    expect(readSubscriptionCompletionEvidence(subscription).toolAudioAsVoice).toBeFalsy();
    expect(readSubscriptionCompletionEvidence(subscription).toolVoiceMediaUrls ?? []).toEqual([]);
  });

  it("counts only sends after the newest user input for a continuation", async () => {
    const { emit, subscription } = createBlockReplyHarness("message_end");
    await emitMessageToolLifecycle(emit, "Earlier status");
    emitAssistantMessageEnd(emit, "Done");
    emit({ type: "message_end", message: { role: "user", content: "More details", timestamp: 1 } });
    await subscription.waitForPendingEvents();
    const boundary = subscription.answerSegments.at(-1);
    expect(boundary?.followingInputSends).toMatchObject({ texts: 0, targets: 0, media: 0 });
    await emitMessageToolLifecycle(emit, "New details", {
      toolCallId: "followup-send",
      media: "https://example.test/chart.png",
      details: {
        deliveryStatus: "sent",
        sourceReplySink: "internal-ui",
        sourceReply: { text: "New details" },
      },
    });
    await subscription.waitForPendingEvents();
    expect(boundary?.followingInputSends).toMatchObject({
      texts: 1,
      targets: 1,
      media: 1,
      sourceReplies: 1,
    });
    expect(subscription.getMessagingToolSentTexts()).toEqual(["Earlier status", "New details"]);
  });

  it("tracks media-only message tool sends as messaging delivery", async () => {
    const { emit, subscription } = createBlockReplyHarness("message_end");
    await emitMessageToolLifecycle(emit, "", {
      media: "file:///tmp/render.mp4",
    });
    await subscription.waitForPendingEvents();

    expect(subscription.didSendViaMessagingTool()).toBe(true);
    expect(subscription.getMessagingToolSentMediaUrls()).toEqual(["file:///tmp/render.mp4"]);
    const expectedUrls = Array.from({ length: 200 }, (_, index) => `file:///img-${index}.jpg`);
    await emitMessageToolLifecycle(emit, "", {
      toolCallId: "tool-message-media-cap",
      details: { deliveryStatus: "sent", mediaUrls: [...expectedUrls] },
    });
    await subscription.waitForPendingEvents();

    expect(subscription.getMessagingToolSentMediaUrls()).toEqual(expectedUrls);
    expect(subscription.getMessagingToolSentMediaUrls()).not.toContain("file:///tmp/render.mp4");
  });

  it("does not let an earlier approval prompt suppress the next user reply", async () => {
    const { emit, subscription, onBlockReply } = createBlockReplyHarness("message_end", {
      onToolResult: async () => {},
    });
    endTool(emit, "exec", "approval-request", {
      details: {
        status: "approval-pending",
        approvalId: "approval-request",
        approvalSlug: "approval-request",
        host: "gateway",
        command: "echo approved",
      },
    });
    await subscription.waitForPendingEvents();
    expect(subscription.didSendDeterministicApprovalPrompt()).toBe(true);
    emitAssistantMessageEnd(emit, "Waiting for approval.");
    await subscription.waitForPendingEvents();
    expect(onBlockReply).not.toHaveBeenCalled();
    emit({
      type: "message_end",
      message: { role: "user", content: "A new request.", timestamp: 2 },
    });
    emitAssistantMessageEnd(emit, "The new request has its own answer.");
    await subscription.waitForPendingEvents();
    expect(onBlockReply.mock.calls.map(([payload]) => payload.text)).toEqual([
      "The new request has its own answer.",
    ]);
    expect(subscription.didSendDeterministicApprovalPrompt()).toBe(false);
  });

  it.each([
    { action: "poll", final: true, mode: "message_tool_only" },
    { action: "send", final: false, mode: "automatic" },
    { action: "react", final: true, mode: "automatic" },
  ])(
    "keeps source progress distinct from final receipts for $action (final=$final, mode=$mode)",
    async ({ action, final, mode }) => {
      const onDeliveredMessageToolOnlySourceReply = vi.fn();
      const { emit, subscription, onBlockReply, receipt } = createBlockReplyHarness("message_end", {
        sourceReplyDeliveryMode: mode as "automatic" | "message_tool_only",
        onDeliveredMessageToolOnlySourceReply,
      });
      startTool(emit, "message", "source-send", {
        action,
        final,
        target: "channel:source",
        message: "Delivered once.",
      });
      await Promise.resolve();
      receipt("source-send");
      endTool(emit, "message", "source-send", { content: [], details: { redacted: true } });
      await Promise.resolve();

      expect(subscription.getSourceReplyDelivered()).toBe(true);
      expect(subscription.getSourceReplyDeliveryState()).toBe(final ? "delivered" : "missing");
      emitAssistantMessageEnd(emit, "A later assistant response.");
      await subscription.waitForPendingEvents();
      if (mode === "automatic" && !final) {
        expect(onBlockReply.mock.calls.map(([payload]) => payload.text)).toEqual([
          "A later assistant response.",
        ]);
      } else {
        expect(onBlockReply).not.toHaveBeenCalled();
      }
      expect(onDeliveredMessageToolOnlySourceReply).toHaveBeenCalledOnce();
      onBlockReply.mockClear();

      emit({
        type: "message_end",
        message: { role: "user", content: "A new request.", timestamp: 2 },
      });
      emitAssistantMessageEnd(emit, "The new request still needs its own reply.");
      await subscription.waitForPendingEvents();
      expect(onBlockReply.mock.calls.map(([payload]) => payload.text)).toEqual([
        "The new request still needs its own reply.",
      ]);
      expect(subscription.getSourceReplyDeliveryState()).toBe("missing");
    },
  );

  it.each([true, false])(
    "keeps the answer the message tool sent when a background result joins (final: %s)",
    async (final) => {
      const { emit, subscription, onBlockReply, receipt } = createBlockReplyHarness("message_end");
      emitAssistantMessageEnd(emit, "", { stopReason: "toolUse" });
      startTool(emit, "message", "source-send", { action: "send", final, message: "All done." });
      await Promise.resolve();
      receipt("source-send");
      endTool(emit, "message", "source-send", { content: [], details: {} });
      await Promise.resolve();
      emit({ type: "message_end", message: buildExecResultUpdate("exec:job", "Exec completed") });
      emitAssistantMessageEnd(emit, "All done.");
      await subscription.waitForPendingEvents();
      expect(onBlockReply).not.toHaveBeenCalled();
      expect(subscription.getSourceReplyDeliveryState()).toBe(final ? "delivered" : "missing");
    },
  );

  it.each([
    ["holds back the unchanged file", {}, []],
    ["sends a rewritten file", { rewrite: true }, [[undefined, ["report.txt"]]]],
    ["sends another file", { files: ["other.txt"] }, [[undefined, ["other.txt"]]]],
    [
      "sends only the new file of two",
      { files: ["report.txt", "other.txt"] },
      [[undefined, ["other.txt"]]],
    ],
    ["leaves text with the file to the final reply", { text: "Here it is." }, []],
    [
      "streams the text without the file",
      { text: "Here it is.", blockStreaming: true },
      [["Here it is.", []]],
    ],
    ["holds back the file with block streaming", { blockStreaming: true }, []],
    [
      "sends it after an unconfirmed send",
      { allMediaDelivered: false },
      [[undefined, ["report.txt"]]],
    ],
    ["sends it after a partial send", { partial: true }, [[undefined, ["report.txt"]]]],
    ["sends it after a send to another chat", { to: "9999" }, [[undefined, ["report.txt"]]]],
    ["sends it when asked again", { askedAgain: true }, [[undefined, ["report.txt"]]]],
    ["sends it after the sent copy is gone", { remove: true }, [[undefined, ["report.txt"]]]],
    ...(process.platform === "win32"
      ? []
      : ([
          ["does not wait on a named pipe", { pipe: true }, [[undefined, ["report.txt"]]]],
        ] as const)),
    [
      "sends a file from a web address",
      { media: "https://example.com/report.txt", files: ["https://example.com/report.txt"] },
      [[undefined, ["report.txt"]]],
    ],
    [
      "sends it in reply to another message",
      { text: "[[reply_to:77]]" },
      [[undefined, ["report.txt"]]],
    ],
    [
      "sends both files when they have details",
      { files: ["report.txt", "other.txt"], details: true },
      [[undefined, ["report.txt", "other.txt"]]],
    ],
  ] as const)("after a progress file: %s", async (_label, options, expected) => {
    const scenario: {
      rewrite?: boolean;
      remove?: boolean;
      pipe?: boolean;
      media?: string;
      details?: boolean;
      files?: readonly string[];
      text?: string;
      blockStreaming?: boolean;
      allMediaDelivered?: boolean;
      partial?: boolean;
      to?: string;
      askedAgain?: boolean;
    } = options;
    await withTempDir("progress-file-", async (dir) => {
      const report = path.join(dir, "report.txt");
      await fs.writeFile(report, "first version");
      await fs.writeFile(path.join(dir, "other.txt"), "other file");
      const digests = new Map<string, string>();
      sentMediaDigestScope.run(digests, () =>
        recordSentMediaDigest(report, Buffer.from("first version")),
      );
      const { emit, onBlockReply, subscription } = createBlockReplyHarness("message_end", {
        messageChannel: "telegram",
        sessionKey: "agent:main:telegram:direct:1234",
        currentChannelId: "1234",
        currentMessagingTarget: "1234",
      });
      const sent: ReplyPayload[] = [];
      const send = async (payload: ReplyPayload) => void sent.push(payload);
      const blockReplyPipeline = scenario.blockStreaming
        ? createBlockReplyPipeline({ onBlockReply: send, timeoutMs: 5000 })
        : null;
      const deliver = createBlockReplyDeliveryHandler({
        onBlockReply: send,
        normalizeStreamingText: (payload) => ({ text: payload.text, skip: false }),
        applyReplyToMode: (payload) => payload,
        typingSignals: createQuietTypingSignaler(),
        blockStreamingEnabled: scenario.blockStreaming ?? false,
        blockReplyPipeline,
        directBlockDeliveries: [],
      });
      onBlockReply.mockImplementation((payload: ReplyPayload) => {
        if (scenario.details) {
          payload.attachments = [{ name: "Report" }, { name: "Other" }];
        }
        return deliver(payload);
      });
      emitAssistantMessageEnd(emit, "", {
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "progress", name: "message", arguments: {} }],
      });
      startTool(emit, "message", "progress", {
        action: "send",
        final: false,
        media: scenario.media ?? report,
        to: scenario.to ?? "1234",
      });
      await Promise.resolve();
      endTool(emit, "message", "progress", {
        details: {
          messageDelivery: {
            status: "settled",
            partialDelivery: scenario.partial ?? false,
            createdThreadIds: [],
            ...(scenario.to ? {} : { sourceReplyDelivered: true }),
            [sentMediaDigestsKey]: digests,
            allMediaDelivered: scenario.allMediaDelivered ?? true,
          },
        },
      });
      await subscription.waitForPendingEvents();
      if (scenario.rewrite) {
        await fs.writeFile(report, "final version");
      }
      if (scenario.remove || scenario.pipe) {
        await fs.rm(report);
      }
      if (scenario.pipe) {
        expect(spawnSync("mkfifo", [report]).status).toBe(0);
      }
      if (scenario.askedAgain) {
        emit({ type: "message_end", message: { role: "user", content: "Again", timestamp: 2 } });
      }
      emitAssistantMessageEnd(
        emit,
        [
          ...(scenario.text ? [scenario.text] : []),
          ...(scenario.files ?? ["report.txt"]).map((name) =>
            name.startsWith("https:") ? `MEDIA:${name}` : `MEDIA:${path.join(dir, name)}`,
          ),
        ].join("\n"),
      );
      await subscription.waitForPendingEvents();
      await vi.waitFor(() => expect(onBlockReply).toHaveBeenCalledOnce());
      await Promise.all(onBlockReply.mock.results.map(({ value }) => value));
      await blockReplyPipeline?.flush({ force: true });
      expect(
        sent.map(({ text, mediaUrls }) => [
          text,
          (mediaUrls ?? []).map((url) => path.basename(url)),
        ]),
      ).toEqual(expected);
    });
  });

  it("does not count a partial progress send as final delivery", async () => {
    const { emit, subscription, receipt } = createBlockReplyHarness(
      "message_end",
      {
        sourceReplyDeliveryMode: "message_tool_only",
      },
      false,
    );
    emitAssistantMessageEnd(emit, "", {
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "partial", name: "partial", arguments: {} }],
    });
    startTool(emit, "message", "partial", {
      action: "send",
      final: false,
      target: "channel:source",
      message: "Working.",
    });
    await Promise.resolve();
    receipt("partial", true);
    endTool(
      emit,
      "message",
      "partial",
      { content: [{ type: "text", text: "ok" }], details: {} },
      true,
    );
    await Promise.resolve();
    emitAssistantMessageEnd(emit, "", { stopReason: "stop" });
    await subscription.waitForPendingEvents();

    expect(subscription.getSourceReplyDeliveryState()).toBe("missing");
  });

  it("suppresses text-only tool summaries after message-tool-only delivery", async () => {
    const onToolResult = vi.fn();
    const { emit } = createSubscribedSessionHarness({
      runId: "run-message-tool-progress",
      verboseLevel: "on",
      sourceReplyDeliveryMode: "message_tool_only",
      onToolResult,
    });
    await emitMessageToolLifecycle(emit, "Final answer sent through the message tool.", {
      details: { status: "sent" },
    });
    onToolResult.mockClear();

    startTool(emit, "exec", "tool-exec-late", { command: "false" });
    await Promise.resolve();

    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("does not suppress message_end replies when message tool reports error", async () => {
    const { emit, onBlockReply } = createBlockReplyHarness("message_end");

    const messageText = "Please retry the send.";
    await emitMessageToolLifecycle(emit, messageText, {
      toolCallId: "tool-message-err",
      details: { status: "error" },
    });
    emitAssistantMessageEnd(emit, messageText);
    await vi.waitFor(() => {
      expect(onBlockReply).toHaveBeenCalledTimes(1);
    });
  });
});
