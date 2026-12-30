import os from "node:os";
import path from "node:path";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createChannelPartialDeliveryError,
  isChannelPartialDeliveryError,
} from "openclaw/plugin-sdk/channel-inbound";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { createReplyDispatcher } from "openclaw/plugin-sdk/reply-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { afterAll, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

type StreamingSessionStub = {
  active: boolean;
  credentials: unknown;
  start: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  closeWithResult: Mock<FeishuStreamingSession["closeWithResult"]>;
  discard: Mock<FeishuStreamingSession["discard"]>;
  isActive: ReturnType<typeof vi.fn>;
};
const resolveFeishuAccountMock = vi.hoisted(() => vi.fn());
const getFeishuRuntimeMock = vi.hoisted(() => vi.fn());
const getGlobalHookRunnerMock = vi.hoisted(() => vi.fn());
const sendMessageFeishuMock = vi.hoisted(() => vi.fn());
const sendStructuredCardFeishuMock = vi.hoisted(() => vi.fn());
const editMessageFeishuMock = vi.hoisted(() => vi.fn());
const sendCardFeishuMock = vi.hoisted(() => vi.fn());
const sendMediaFeishuMock = vi.hoisted(() => vi.fn());
const createFeishuClientMock = vi.hoisted(() => vi.fn());
const resolveReceiveIdTypeMock = vi.hoisted(() => vi.fn());
const addTypingIndicatorMock = vi.hoisted(() => vi.fn(async () => ({ messageId: "om_msg" })));
const removeTypingIndicatorMock = vi.hoisted(() => vi.fn(async () => {}));
const streamingInstances = vi.hoisted((): StreamingSessionStub[] => []);
const resolvePinnedHostnameWithPolicyMock = vi.hoisted(() =>
  vi.fn(async (hostname: string) => {
    if (hostname === "files.example.test") {
      throw new Error("Blocked: resolves to private/internal/special-use IP address");
    }
    return { hostname, addresses: ["93.184.216.34"], lookup: vi.fn() };
  }),
);
vi.mock("./accounts.js", () => ({
  resolveFeishuAccount: resolveFeishuAccountMock,
  resolveFeishuRuntimeAccount: resolveFeishuAccountMock,
}));
vi.mock("./runtime.js", () => ({ getFeishuRuntime: getFeishuRuntimeMock }));
vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getGlobalHookRunner: getGlobalHookRunnerMock };
});
vi.mock("./send.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./send.js")>()),
  sendMessageFeishu: sendMessageFeishuMock,
  sendStructuredCardFeishu: sendStructuredCardFeishuMock,
  sendCardFeishu: sendCardFeishuMock,
  editMessageFeishu: editMessageFeishuMock,
}));
vi.mock("./media.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./media.js")>();
  return { ...actual, sendMediaFeishu: sendMediaFeishuMock };
});
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, resolvePinnedHostnameWithPolicy: resolvePinnedHostnameWithPolicyMock };
});
vi.mock("./client.js", () => ({ createFeishuClient: createFeishuClientMock }));
vi.mock("./targets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./targets.js")>()),
  resolveReceiveIdType: resolveReceiveIdTypeMock,
}));
vi.mock("./typing.js", () => ({
  addTypingIndicator: addTypingIndicatorMock,
  removeTypingIndicator: removeTypingIndicatorMock,
}));
vi.mock("./streaming-card.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./streaming-card.js")>();
  return {
    ...actual,
    FeishuStreamingSession: class {
      active = false;
      credentials: unknown;
      start = vi.fn(async () => {
        this.active = true;
      });
      update = vi.fn(async () => {});
      closeWithResult = vi.fn<FeishuStreamingSession["closeWithResult"]>(async (text, _options) => {
        this.active = false;
        return streamingCloseResult({
          visibleReplySent: Boolean(text?.trim()),
          ...(text?.trim() ? { content: text } : {}),
          messageId: "om_stream",
        });
      });
      discard = vi.fn<FeishuStreamingSession["discard"]>(async () => {
        this.active = false;
        return { visibleReplySent: false };
      });
      isActive = vi.fn(() => this.active);
      constructor(_client: unknown, credentials: unknown) {
        this.credentials = credentials;
        streamingInstances.push(this);
      }
    },
  };
});
import { buildFeishuPostMessageContent } from "./markdown.js";
import {
  createFeishuPartialReplyDeliveryError,
  createFeishuReplyDeliveryResult,
} from "./reply-delivery-result.js";
import { streamingStartBackoffUntilByAccount } from "./reply-dispatcher-state.js";
import { createFeishuReplyDispatcher } from "./reply-dispatcher.js";
import { createReplyAccount } from "./reply-dispatcher.test-support.js";
import type { FeishuStreamingSession } from "./streaming-card.js";
type StreamingCloseResult = Awaited<ReturnType<FeishuStreamingSession["closeWithResult"]>>;
const imageUrl = "https://example.com/image.png";

function streamingCloseResult(source: {
  visibleReplySent: boolean;
  content?: string;
  messageId?: string;
  finalTextAccepted?: boolean;
}): StreamingCloseResult {
  return {
    ...createFeishuReplyDeliveryResult({
      results: [source],
      visibleReplySent: source.visibleReplySent,
      content: source.content,
      kind: "card",
    }),
    ...(source.finalTextAccepted === false ? { finalTextAccepted: false } : {}),
  };
}

function streamingFailure(cause: Error, source: Parameters<typeof streamingCloseResult>[0]): Error {
  return createFeishuPartialReplyDeliveryError(cause, streamingCloseResult(source));
}

function visibleClose(content: string, messageId: string): StreamingCloseResult {
  return streamingCloseResult({ visibleReplySent: true, content, messageId });
}

afterAll(() => {
  vi.doUnmock("./accounts.js");
  vi.doUnmock("./runtime.js");
  vi.doUnmock("./send.js");
  vi.doUnmock("./media.js");
  vi.doUnmock("./client.js");
  vi.doUnmock("./targets.js");
  vi.doUnmock("./typing.js");
  vi.doUnmock("./streaming-card.js");
  vi.doUnmock("openclaw/plugin-sdk/ssrf-runtime");
  vi.doUnmock("openclaw/plugin-sdk/plugin-runtime");
  vi.resetModules();
});
describe("createFeishuReplyDispatcher streaming behavior", () => {
  type ReplyDispatcherArgs = Parameters<typeof createFeishuReplyDispatcher>[0];

  type ReplyDispatcherPlan = ReturnType<typeof createFeishuReplyDispatcher>;

  type DeliveryPayload = Parameters<ReplyDispatcherPlan["delivery"]["deliver"]>[0];
  type TypingDispatcherOptions = ReplyDispatcherPlan["dispatcherOptions"] &
    ReplyDispatcherPlan["delivery"] & {
      final: (payload: DeliveryPayload) => ReturnType<ReplyDispatcherPlan["delivery"]["deliver"]>;
      block: (payload: DeliveryPayload) => ReturnType<ReplyDispatcherPlan["delivery"]["deliver"]>;
    };

  beforeEach(() => {
    vi.clearAllMocks();
    streamingStartBackoffUntilByAccount.clear();
    streamingInstances.length = 0;
    sendMediaFeishuMock.mockReset().mockResolvedValue(undefined);
    sendStructuredCardFeishuMock.mockReset().mockResolvedValue(undefined);
    sendCardFeishuMock.mockReset().mockResolvedValue({ messageId: "om_card" });
    getGlobalHookRunnerMock.mockReturnValue(null);
    resolveFeishuAccountMock.mockReturnValue(
      createReplyAccount("auto", "partial", "feishu", { httpTimeoutMs: 45_000 }),
    );
    resolveReceiveIdTypeMock.mockReturnValue("chat_id");
    createFeishuClientMock.mockReturnValue({});
    getFeishuRuntimeMock.mockReturnValue({
      channel: {
        text: {
          resolveTextChunkLimit: vi.fn(() => 4000),
          resolveChunkMode: vi.fn(() => "line"),
          resolveMarkdownTableMode: vi.fn(() => "preserve"),
          convertMarkdownTables: vi.fn((text) => text),
          chunkTextWithMode: vi.fn((text) => [text]),
          chunkMarkdownTextWithMode: vi.fn((text) => [text]),
        },
        reply: { resolveHumanDelayConfig: vi.fn(() => undefined) },
      },
    });
  });

  function useNonStreamingAutoAccount() {
    resolveFeishuAccountMock.mockReturnValue(createReplyAccount("auto", "off", "feishu"));
  }

  it("honors the account response prefix over channel and global defaults", async () => {
    useNonStreamingAutoAccount();
    const { result } = createDispatcherHarness({
      accountId: "main",
      cfg: {
        messages: { responsePrefix: "[global]" },
        channels: {
          feishu: { responsePrefix: "[root]", accounts: { main: { responsePrefix: "[account]" } } },
        },
      },
    });
    const dispatcher = createReplyDispatcher(toTypingDispatcherOptions(result));
    dispatcher.sendFinalReply({ text: "reply" });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(sendMessageFeishuMock).toHaveBeenCalledWith(
      expect.objectContaining({ text: "[account] reply" }),
    );
  });

  it("keeps card attribution on the selected-model prefix context", async () => {
    const { result, options } = createDispatcherHarness();
    expect(result.replyOptions.onReasoningStream).toBeUndefined();
    expect(result.replyOptions.onReasoningEnd).toBeUndefined();
    result.replyOptions.onModelSelected?.({
      provider: "openai",
      model: "gpt-5.6-luna",
      thinkLevel: "off",
    });
    const delivery = await options.final({ text: "reply" });
    await options.onIdle?.();
    await delivery?.finalization;
    expect(stream(0).credentials).toMatchObject({ httpTimeoutMs: 45_000 });
    expect(stream(0).closeWithResult).toHaveBeenCalledWith("reply", {
      note: "Agent: agent | Model: gpt-5.6-luna | Provider: openai",
    });
  });

  it.each(["reply_payload_sending", "message_sending"])(
    "suppresses all pre-hook CardKit previews when %s is registered",
    async (hookName) => {
      getGlobalHookRunnerMock.mockReturnValue({
        hasHooks: vi.fn((name: string) => name === hookName),
      });
      resolveFeishuAccountMock.mockReturnValue(createReplyAccount("card", "partial", "lark"));
      const { result, options } = createDispatcherHarness();
      await options.onReplyStart?.();
      expect(result.replyOptions.onPartialReply).toBeUndefined();
      expect(result.replyOptions.onReasoningStream).toBeUndefined();
      expect(result.replyOptions.onItemEvent).toBeUndefined();
      expect(result.replyOptions.onCompactionStart).toBeUndefined();
      expect(streamingInstances).toHaveLength(0);
      const delivery = await options.final({ text: "accepted final" });
      expect(streamingInstances).toHaveLength(1);
      expect(stream(0).start).toHaveBeenCalledTimes(1);
      await options.onIdle?.();
      await delivery?.finalization;
      expectClosed("accepted final");
    },
  );

  describe("separate progress card", () => {
    function expectCardEdit(messageId: string, content: string) {
      expect(editMessageFeishuMock).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          messageId,
          card: expect.objectContaining({ body: { elements: [{ tag: "markdown", content }] } }),
        }),
      );
    }

    function progressTurn(
      overrides: Partial<ReplyDispatcherArgs> = {},
      renderMode: "auto" | "raw" | "card" = "auto",
      block = false,
    ) {
      resolveFeishuAccountMock.mockReturnValue(
        createReplyAccount("auto", "off", "feishu", {
          renderMode,
          streaming: { mode: "progress", block: { enabled: block } },
        }),
      );
      sendMessageFeishuMock.mockResolvedValue({ messageId: "om_answer" });
      const { result, options } = createDispatcherHarness(overrides);
      const { replyOptions: reply } = result;
      const step = (progressText: string, itemId?: string) =>
        reply.onItemEvent?.({ kind: "preamble", itemId, progressText });
      return { result, options, reply, step };
    }

    it("starts a new card for an admitted follow-up and waits for its own delivery", async () => {
      const { options, reply, step } = progressTurn();
      sendCardFeishuMock
        .mockResolvedValueOnce({ messageId: "om_first" })
        .mockResolvedValueOnce({ messageId: "om_second" });
      await step("First");
      await options.onSettled?.();
      await reply.onQueuedFollowupAdmitted?.();
      await step("Second");
      await options.onSettled?.();
      await reply.onQueuedFollowupSettled?.("completed", true);
      await step("Late");
      expect(sendCardFeishuMock).toHaveBeenCalledTimes(2);
      expect(editMessageFeishuMock).toHaveBeenCalledTimes(2);
      expect(editMessageFeishuMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messageId: "om_second",
          card: expect.objectContaining({
            body: {
              elements: [{ tag: "markdown", content: "💬 Second\n\n✅ Reply sent separately." }],
            },
          }),
        }),
      );
    });

    it.each([
      ["completed", false, "Progress ended."],
      ["aborted", true, "Cancelled."],
      ["failed", true, "⚠️ Stopped with an error."],
    ] as const)(
      "closes a queued %s turn with its own outcome",
      async (outcome, delivered, status) => {
        const { options, reply, step } = progressTurn();
        await options.onSettled?.();
        await reply.onQueuedFollowupAdmitted?.();
        await step("Queued");
        await reply.onQueuedFollowupSettled?.(outcome, delivered);
        await reply.onQueuedFollowupSettled?.("completed", true);
        await step("After settlement");
        expectCardEdit("om_card", "💬 Queued\n\n" + status);
        expect(editMessageFeishuMock).toHaveBeenCalledTimes(1);
      },
    );

    it("keeps settlement pending after the answer receipt until the closing edit finishes", async () => {
      const { options, step } = progressTurn();
      const edit = gate<void>();
      editMessageFeishuMock.mockImplementationOnce(edit.wait);
      await step("First");
      const payload = { text: "Report" };
      const result = await options.final(payload);
      await options.onDelivered?.(payload, { kind: "final" }, result);
      expect(result?.messageIds).toEqual(["om_answer"]);
      let done = false;
      const idle = options.onIdle?.();
      const settled = Promise.resolve(options.onSettled?.()).then(() => {
        done = true;
      });
      await edit.started;
      await Promise.resolve();
      const early = done;
      edit.resolve();
      await Promise.all([idle, settled]);
      expect(early).toBe(false);
      expect(done).toBe(true);
    });

    it.each(["block", "final"] as const)(
      "does not confirm a host notice delivered as a %s",
      async (kind) => {
        const { options, reply, step } = progressTurn({}, "auto", true);
        await step("Started");
        const payload = setReplyPayloadMetadata({ text: "Session started" }, { hostNotice: true });
        const result = await options[kind](payload);
        expect(result?.visibleReplySent).toBe(true);
        await options.onDelivered?.(payload, { kind }, result);
        reply.onAgentRunTerminalOutcome?.("completed");
        await options.onSettled?.();
        expectCardEdit("om_card", "💬 Started\n\nProgress ended.");
      },
    );

    it("keeps progress open after a host notice and confirms the subsequent answer", async () => {
      const { options, step } = progressTurn();
      await step("Started");
      const notice = setReplyPayloadMetadata({ text: "Session started" }, { hostNotice: true });
      await options.onDelivered?.(notice, { kind: "final" }, await options.final(notice));
      await step("Checked");
      const answer = { text: "Report" };
      await options.onDelivered?.(answer, { kind: "final" }, await options.final(answer));
      await options.onSettled?.();
      expect(editMessageFeishuMock.mock.calls.at(-1)?.[0].card.body.elements[0].content).toBe(
        "💬 Started\n💬 Checked\n\n✅ Reply sent separately.",
      );
    });

    it("recognizes an accepted answer block when core deduplicates the final", async () => {
      const { reply, options, step } = progressTurn({}, "auto", true);
      await step("Started");
      const payload = { text: "Report" };
      const result = await options.block(payload);
      expect(result?.visibleReplySent).toBe(true);
      await options.onDelivered?.(payload, { kind: "block" }, result);
      reply.onAgentRunTerminalOutcome?.("completed");
      await options.onSettled?.();
      expectCardEdit("om_card", "💬 Started\n\n✅ Reply sent separately.");
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
    });

    it("keeps attachment sources out of both creates and edits from raw events", async () => {
      const { options, step } = progressTurn();
      await step("MEDIA:/tmp/hidden.pdf");
      await step("Checking.\nMEDIA:https://example.invalid/file?sig=private");
      await step("Ready.\n[download](file:///tmp/hidden.pdf)");
      await options.onSettled?.();
      expect(
        JSON.stringify([sendCardFeishuMock.mock.calls, editMessageFeishuMock.mock.calls]),
      ).not.toMatch(/hidden|private|MEDIA:/);
      expect(editMessageFeishuMock.mock.calls.at(-1)?.[0].card.body.elements[0].content).toBe(
        "💬 Checking.\n💬 Ready.\n\nProgress ended.",
      );
    });

    it("accepts observed same-chat delivery without sending another final", async () => {
      const { options, reply, step } = progressTurn();
      await step("Started");
      await reply.onObservedReplyDelivery?.();
      reply.onAgentRunTerminalOutcome?.("completed");
      await options.onSettled?.();
      expectCardEdit("om_card", "💬 Started\n\n✅ Reply sent separately.");
      expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    });

    it("does not create a card for a short reply or non-public progress", async () => {
      const { options, reply } = progressTurn({ allowReasoningPreview: true }, "card");
      await options.onReplyStart?.();
      expect(reply.onPartialReply).toBeUndefined();
      expect(reply.onReasoningStream).toBeUndefined();
      expect(reply.shouldDeliverCommentaryPayloads?.()).toBe(false);
      const item = { kind: "preamble", progressText: "hidden" };
      for (const event of [
        { ...item, phase: "update" },
        { ...item, commandBearing: true },
        { ...item, hideFromChannelProgress: true },
        { ...item, suppressChannelProgress: true },
        { ...item, suppressDurableProgress: true },
        { ...item, kind: "tool", meta: "command" },
        { ...item, kind: "model-wait" },
        { ...item, kind: "reasoning" },
        { ...item, progressText: "<think>private</think>" },
        { ...item, progressText: "   " },
      ] as const) {
        await reply.onItemEvent?.(event);
      }
      await options.final({ text: "OK" });
      await options.onSettled?.();
      expect(sendCardFeishuMock).not.toHaveBeenCalled();
      expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(1);
      expect(streamingInstances).toHaveLength(0);
    });

    it.each(["raw", "mention", "message_sending", "reply_payload_sending"])(
      "skips previews for %s",
      (reason) => {
        getGlobalHookRunnerMock.mockReturnValue({ hasHooks: (name: string) => name === reason });
        const { reply } = progressTurn(
          reason === "mention"
            ? { requiredMentionTargets: [{ openId: "ou_user", name: "User", key: "u" }] }
            : {},
          reason === "raw" ? "raw" : "auto",
        );
        expect(reply.onItemEvent).toBeUndefined();
        expect(reply.shouldDeliverCommentaryPayloads).toBeUndefined();
      },
    );

    it.each(["create", "update", "close"])(
      "keeps the thread and attachment when card %s fails",
      async (phase) => {
        const target = { accountId: "main", replyToMessageId: "om_root", replyInThread: true };
        const runtime = { log: vi.fn(), error: vi.fn() };
        const { options, step } = progressTurn({ ...target, runtime: runtime as never });
        const error = new Error("unavailable");
        if (phase === "create") {
          sendCardFeishuMock.mockRejectedValueOnce(error);
        } else {
          editMessageFeishuMock.mockRejectedValueOnce(error);
        }
        sendMediaFeishuMock.mockResolvedValueOnce({ messageId: "om_media" });
        await step("First");
        if (phase !== "close") {
          await step("Second");
        }
        const result = await options.final({ text: "Report", mediaUrl: imageUrl });
        await options.onSettled?.();
        expect(sendCardFeishuMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(target));
        expect(editMessageFeishuMock).toHaveBeenCalledTimes(phase === "create" ? 0 : 1);
        expect(sendMessageFeishuMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ...target, text: "Report" }),
        );
        expect(sendMediaFeishuMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ...target, mediaUrl: imageUrl }),
        );
        expect(result?.messageIds).toEqual(["om_answer", "om_media"]);
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("progress card " + phase + " failed"),
        );
      },
    );

    it("identifies missing card receipts without exposing rejected content", async () => {
      const runtime = { log: vi.fn(), error: vi.fn() };
      const { options, step } = progressTurn({ runtime: runtime as never });
      sendCardFeishuMock.mockRejectedValueOnce(
        createChannelPartialDeliveryError(new Error("sensitive content"), {
          messageIds: [],
          visibleReplySent: true,
        }),
      );
      await step("Checking");
      await options.onSettled?.();
      expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/progress card create failed \(missing receipt\)$/),
      );
      expect(JSON.stringify(runtime.error.mock.calls)).not.toContain("sensitive content");
    });

    it("keeps only recent milestones and suppresses reasoning and markup", async () => {
      const { options, step } = progressTurn();
      for (let i = 1; i <= 8; i++) {
        await step("Step " + i);
      }
      await step("<think>private</think>" + "界".repeat(130));
      await options.onSettled?.();
      const lines = [
        "Step 2",
        "Step 3",
        "Step 4",
        "Step 5",
        "Step 6",
        "Step 7",
        "Step 8",
        "界".repeat(119) + "…",
      ];
      expect(editMessageFeishuMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          card: expect.objectContaining({
            body: {
              elements: [
                { tag: "markdown", content: "💬 " + lines.join("\n💬 ") + "\n\nProgress ended." },
              ],
            },
          }),
        }),
      );
    });

    it("delivers the answer while an edit is pending and drains only the closing edit", async () => {
      const { options, step } = progressTurn();
      const edit = gate<void>();
      editMessageFeishuMock.mockImplementationOnce(edit.wait);
      await step("First");
      const second = step("Second");
      await edit.started;
      const third = step("Third");
      const payload = { text: "Report" };
      const result = await options.final(payload);
      expect(result?.messageIds).toEqual(["om_answer"]);
      await options.onDelivered?.(payload, { kind: "final" }, result);
      const idle = options.onSettled?.();
      edit.resolve();
      await Promise.all([second, third, idle]);
      expect(editMessageFeishuMock).toHaveBeenCalledTimes(2);
      expect(editMessageFeishuMock).toHaveBeenLastCalledWith(
        expect.objectContaining({
          messageId: "om_card",
          card: expect.objectContaining({
            body: {
              elements: [
                {
                  tag: "markdown",
                  content: "💬 First\n💬 Second\n💬 Third\n\n✅ Reply sent separately.",
                },
              ],
            },
          }),
        }),
      );
    });

    it("settles CLI progress callbacks while card creation is still pending", async () => {
      const { options, step } = progressTurn();
      const create = gate<{ messageId: string }>();
      sendCardFeishuMock.mockImplementationOnce(create.wait);
      const settled = vi.fn();
      const drain = Promise.resolve(step("Starting")).then(settled);
      await create.started;
      try {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(settled).toHaveBeenCalledOnce();
        expect((await options.final({ text: "Answer" }))?.messageIds).toEqual(["om_answer"]);
      } finally {
        create.resolve({ messageId: "om_progress" });
        await drain;
        await options.onSettled?.();
      }
      expect(editMessageFeishuMock).toHaveBeenCalledOnce();
    });

    it.each(["tool", "block"] as const)(
      "keeps progress open after a rejected %s send",
      async (kind) => {
        const { options, step } = progressTurn();
        await step("Checking");
        await options.onError?.(new Error("rejected"), { kind });
        await step("Counted");
        const payload = { text: "Report" };
        const delivered = await options.final(payload);
        await options.onDelivered?.(payload, { kind: "final" }, delivered);
        await options.onSettled?.();
        expect(editMessageFeishuMock).toHaveBeenLastCalledWith(
          expect.objectContaining({
            card: expect.objectContaining({
              body: {
                elements: [
                  {
                    tag: "markdown",
                    content: "💬 Checking\n💬 Counted\n\n✅ Reply sent separately.",
                  },
                ],
              },
            }),
          }),
        );
      },
    );

    it("seals progress on cancellation and ignores stale replies", async () => {
      const { options, result, reply, step } = progressTurn();
      await step("Started");
      reply.onAgentRunTerminalOutcome("aborted");
      await step("Too late");
      expect((await options.final({ text: "Stale" }))?.visibleReplySent).toBe(false);
      await options.onSettled?.();
      await options.onSettled?.();
      await step("Still late");
      expect(await result.ensureNoVisibleReplyFallback("cancelled")).toBe(false);
      expectNoStaticReply();
      expect(sendCardFeishuMock).toHaveBeenCalledTimes(1);
      expectCardEdit("om_card", "💬 Started\n\nCancelled.");
    });

    it("keeps the no-reply fallback eligible after a failed final send", async () => {
      const { options, result, step } = progressTurn();
      await step("Started");
      const error = new Error("final rejected");
      sendMessageFeishuMock.mockRejectedValueOnce(error);
      await expect(options.final({ text: "Report" })).rejects.toThrow("final rejected");
      await options.onError?.(error, { kind: "final" });
      await options.onSettled?.();
      expectCardEdit("om_card", "💬 Started\n\n⚠️ Stopped with an error.");
      expect(await result.ensureNoVisibleReplyFallback("failed")).toBe(true);
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(2);
    });

    it("serializes edits and keeps duplicate and late callbacks out of the answer", async () => {
      const { options, step } = progressTurn();
      const create = gate<{ messageId: string }>();
      sendCardFeishuMock.mockImplementationOnce(create.wait);
      const first = step("Inspecting", "a");
      await create.started;
      const duplicate = step("Inspecting", "a");
      const next = step("Checked <at id=all>all</at>", "a");
      expect(editMessageFeishuMock).not.toHaveBeenCalled();
      create.resolve({ messageId: "om_progress" });
      await Promise.all([first, duplicate, next]);
      expectCardEdit("om_progress", "💬 Checked &lt;at id=all&gt;all&lt;/at&gt;");
      await options.final({ text: "Report" });
      await step("Late");
      await options.final({ text: "Report" });
      await options.onSettled?.();
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
      expect(sendCardFeishuMock).toHaveBeenCalledTimes(1);
      expect(editMessageFeishuMock).toHaveBeenCalledTimes(2);
    });
  });

  function useNonStreamingBlockAccount() {
    resolveFeishuAccountMock.mockReturnValue(
      createReplyAccount("auto", "off", "feishu", {
        streaming: { mode: "off", block: { enabled: true } },
      }),
    );
  }

  function useStreamingBlockAccount() {
    resolveFeishuAccountMock.mockReturnValue(
      createReplyAccount("auto", "partial", "feishu", {
        streaming: { mode: "partial", block: { enabled: true } },
      }),
    );
  }

  function makeTableText(count: number): string {
    return Array.from({ length: count }, (_, i) => `| a${i} | b${i} |\n| - | - |\n| 1 | 2 |`).join(
      "\n\n",
    );
  }

  function expectSend(
    mock: ReturnType<typeof vi.fn>,
    expected: Record<string, unknown>,
    callIndex = 0,
  ) {
    expect(mock.mock.calls[callIndex]?.[0]).toEqual(expect.objectContaining(expected));
  }

  function expectStreamingStartOptions(index: number, expected: Record<string, unknown>) {
    expect(stream(index).start.mock.calls[0]).toEqual([
      "oc_chat",
      "chat_id",
      expect.objectContaining(expected),
    ]);
  }

  function gate<T>() {
    const entered = createDeferred<void>();
    const { promise, resolve, reject } = createDeferred<T>();
    const wait = () => {
      entered.resolve();
      return promise;
    };
    return { started: entered.promise, resolve, reject, wait };
  }

  function expectNoStaticReply() {
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  }

  function expectClosed(text: string, index = 0) {
    expect(stream(index).closeWithResult).toHaveBeenCalledWith(text, { note: "Agent: agent" });
  }

  function accepted(content: string, messageIds: string[]) {
    return { visibleReplySent: true, content, messageIds };
  }

  function partialDelivery(content: string, messageIds: string[]) {
    return { code: "CHANNEL_PARTIAL_DELIVERY", deliveryResult: accepted(content, messageIds) };
  }

  function createRuntimeLogger() {
    return { log: vi.fn(), error: vi.fn() } as never;
  }

  function createDispatcherHarness(overrides: Partial<ReplyDispatcherArgs> = {}) {
    const result = createFeishuReplyDispatcher({
      cfg: {} as never,
      agentId: "agent",
      runtime: createRuntimeLogger(),
      chatId: "oc_chat",
      sendTarget: "oc_chat",
      ...overrides,
    });
    return { result, options: toTypingDispatcherOptions(result) };
  }

  async function holdMediaFinal(text: string) {
    const media = gate<{ messageId: string }>();
    sendMediaFeishuMock.mockImplementationOnce(media.wait);
    const { options } = createDispatcherHarness();
    const pending = options.final({ text, mediaUrl: imageUrl });
    await media.started;
    return { options, media, pending };
  }

  async function holdMediaPair(firstText: string, secondText = firstText) {
    const firstMedia = gate<{ messageId: string }>();
    const secondMedia = gate<{ messageId: string }>();
    sendMediaFeishuMock
      .mockImplementationOnce(firstMedia.wait)
      .mockImplementationOnce(secondMedia.wait);
    const { options } = createDispatcherHarness();
    const firstPending = options.final({
      text: firstText,
      mediaUrl: "https://example.com/first.png",
    });
    await firstMedia.started;
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    const secondPending = options.final({
      text: secondText,
      mediaUrl: "https://example.com/second.png",
    });
    await secondMedia.started;
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(2);
    return { options, firstMedia, secondMedia, firstPending, secondPending };
  }

  function toTypingDispatcherOptions(result: ReplyDispatcherPlan): TypingDispatcherOptions {
    return {
      ...result.dispatcherOptions,
      ...result.delivery,
      final: (payload) => result.delivery.deliver(payload, { kind: "final" }),
      block: (payload) => result.delivery.deliver(payload, { kind: "block" }),
    };
  }

  function requireRecord(value: unknown, label: string): Record<string, unknown> {
    expect(isRecord(value), `${label} must be an object`).toBe(true);
    return value as Record<string, unknown>;
  }

  function firstMockArg(mock: ReturnType<typeof vi.fn>, label: string, argIndex = 0) {
    const call = mock.mock.calls[0];
    if (!call) {
      throw new Error(`missing ${label} call`);
    }
    return call[argIndex];
  }

  function stream(instanceIndex: number): StreamingSessionStub {
    const instance = streamingInstances[instanceIndex];
    if (!instance) {
      throw new Error(`Expected streaming instance ${instanceIndex}`);
    }
    return instance;
  }

  function firstStreamingCloseText(instanceIndex = 0): string {
    const close = stream(instanceIndex).closeWithResult;
    return String(firstMockArg(close, "streaming close"));
  }

  function streamingUpdateTexts(instanceIndex = 0): string[] {
    return stream(instanceIndex).update.mock.calls.map((call: unknown[]) =>
      typeof call[0] === "string" ? call[0] : "",
    );
  }

  it.each(["disabled", "stale seconds"])("suppresses typing for %s messages", async (reason) => {
    if (reason === "disabled") {
      resolveFeishuAccountMock.mockReturnValue(
        createReplyAccount("auto", "partial", "feishu", { typingIndicator: false }),
      );
    }
    const { options } = createDispatcherHarness({
      replyToMessageId: "om_parent",
      messageCreateTimeMs:
        reason === "stale seconds" ? Math.floor((Date.now() - 3 * 60_000) / 1000) : undefined,
    });
    await options.onReplyStart?.();
    expect(addTypingIndicatorMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "topic root",
      replyToMessageId: "om_topic_root",
      rootId: "om_topic_root",
      fallback: false,
    },
    {
      name: "quoted reply",
      replyToMessageId: "om_quote_reply",
      rootId: "om_original_msg",
      fallback: true,
    },
  ])(
    "routes $name replies and inbound typing independently",
    async ({ replyToMessageId, rootId, fallback }) => {
      useNonStreamingAutoAccount();
      const { options } = createDispatcherHarness({
        replyToMessageId,
        rootId,
        typingTargetMessageId: "om_topic_child",
        threadReply: true,
        replyInThread: true,
        messageCreateTimeMs: Date.now() - 30_000,
      });
      await options.onReplyStart?.();
      await options.final({ text: "plain text", mediaUrl: "https://example.com/reply.png" });
      expectSend(addTypingIndicatorMock, { messageId: "om_topic_child" });
      for (const sender of [sendMessageFeishuMock, sendMediaFeishuMock]) {
        expectSend(sender, {
          replyToMessageId,
          replyInThread: true,
          allowTopLevelReplyFallback: fallback,
        });
      }
    },
  );

  it.each([
    { name: "serialized byte envelope", renderMode: "auto", oversized: true },
    { name: "six-table card fallback", renderMode: "card", oversized: false },
  ] as const)("sends posts for $name", async ({ renderMode, oversized }) => {
    resolveFeishuAccountMock.mockReturnValue(createReplyAccount(renderMode, "off", "feishu"));
    if (oversized) {
      getFeishuRuntimeMock().channel.text.resolveTextChunkLimit.mockReturnValue(25_000);
    }
    const text = oversized ? Array.from({ length: 6_150 }, () => "a").join("\n") : makeTableText(6);
    const { options } = createDispatcherHarness();
    await options.final({ text });
    await options.onIdle?.();
    expect(sendMessageFeishuMock).toHaveBeenCalled();
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
    if (oversized) {
      expect(sendMessageFeishuMock.mock.calls.length).toBeGreaterThan(1);
      for (const [params] of sendMessageFeishuMock.mock.calls) {
        const content = buildFeishuPostMessageContent({ messageText: params.text });
        expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(30 * 1024);
      }
    }
  });

  it("budgets full metadata on every static card chunk", async () => {
    const account = resolveFeishuAccountMock();
    resolveFeishuAccountMock.mockReturnValue({
      ...account,
      configured: true,
      config: { ...account.config, renderMode: "card", streaming: { mode: "off" } },
    });
    getFeishuRuntimeMock().channel.text.resolveTextChunkLimit.mockReturnValue(40_000);
    const create = vi.fn(async (_request: { data: { content: string } }) => ({
      code: 0,
      data: { message_id: `om_envelope_${create.mock.calls.length}` },
    }));
    createFeishuClientMock.mockReturnValue({ im: { message: { create } } });
    const actualSend = await vi.importActual<typeof import("./send.js")>("./send.js");
    sendStructuredCardFeishuMock.mockImplementation(actualSend.sendStructuredCardFeishu);
    const name = "界".repeat(1_100);
    const body = "x".repeat(24_576);
    const { options } = createDispatcherHarness({
      identity: { name },
      requiredMentionTargets: [{ openId: "ou_peer_bot", name: "Peer Bot", key: "" }],
    });
    const delivery = await options.final({ text: `\`\`\`text\n${body}\n\`\`\`` });
    await options.onIdle?.();
    await delivery?.finalization;
    expect(create.mock.calls.length).toBeGreaterThan(1);
    const bodies: string[] = [];
    for (const [request] of create.mock.calls) {
      const content = request.data.content;
      expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(30720);
      const card = JSON.parse(content);
      expect(card.header.title.content).toBe(name);
      expect(card.body.elements[2].content).toBe(`<font color='grey'>Agent: ${name}</font>`);
      const markdown = card.body.elements[0].content as string;
      const prefix = "<at id=ou_peer_bot></at> ```text\n";
      expect(markdown.startsWith(prefix)).toBe(true);
      expect(markdown.endsWith("\n```")).toBe(true);
      bodies.push(markdown.slice(prefix.length, -4));
    }
    expect(bodies.join("")).toBe(body);
  });

  it("passes mention-forward targets to non-streaming plain text replies without rewriting body text", async () => {
    useNonStreamingAutoAccount();
    const { options } = createDispatcherHarness({
      replyToMessageId: "om_msg",
      mentionTargets: [{ openId: "ou_target", name: "Target User", key: "@_user_1" }],
    });
    await options.final({ text: 'plain text <at user_id="ou_body">Body User</at>' });
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
    expectSend(sendMessageFeishuMock, {
      text: 'plain text <at user_id="ou_body">Body User</at>',
      mentions: [{ openId: "ou_target", name: "Target User", key: "@_user_1" }],
    });
  });

  it("puts required bot mentions on every chunk and disables streaming cards", async () => {
    const runtime = getFeishuRuntimeMock();
    runtime.channel.text.resolveTextChunkLimit.mockReturnValue(10);
    runtime.channel.text.chunkMarkdownTextWithMode.mockImplementation((text: string) =>
      text === "First paragraph." ? ["First ", "paragraph."] : [text],
    );
    const requiredMentionTargets = [{ openId: "ou_peer_bot", name: "Peer Bot", key: "" }];
    const { options } = createDispatcherHarness({ requiredMentionTargets });
    await options.final({ text: "First paragraph." });
    expect(streamingInstances).toHaveLength(0);
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(2);
    expectSend(sendMessageFeishuMock, { text: "First ", mentions: requiredMentionTargets });
    expectSend(sendMessageFeishuMock, { text: "paragraph.", mentions: requiredMentionTargets }, 1);
  });

  const approvalPresentationText = [
    "Plugin bind approval required",
    "Allow Codex to bind this conversation?",
    "- Allow once: `/plugin allow`\n- Deny: `/plugin deny`",
  ].join("\n\n");

  const approvalPresentation = {
    title: "Plugin bind approval required",
    blocks: [
      { type: "text" as const, text: "Allow Codex to bind this conversation?" },
      {
        type: "buttons" as const,
        buttons: [
          { label: "Allow once", action: { type: "command" as const, command: "/plugin allow" } },
          { label: "Deny", action: { type: "command" as const, command: "/plugin deny" } },
        ],
      },
    ],
  };

  function presentationCardBodies() {
    return sendCardFeishuMock.mock.calls.map(
      (call) => requireRecord(call[0], "native card send").card,
    );
  }

  it("delivers changed legacy controls even without prose", async () => {
    useNonStreamingAutoAccount();
    const { options } = createDispatcherHarness();
    for (const value of ["choice-a", "choice-b"]) {
      const buttons = [{ label: "Continue", value }];
      const delivery = await options.final({
        interactive: { blocks: [{ type: "buttons", buttons }] },
      });
      expect(delivery?.visibleReplySent).toBe(true);
    }
    expect(presentationCardBodies().map((card) => JSON.stringify(card))).toEqual([
      expect.stringContaining("choice-a"),
      expect.stringContaining("choice-b"),
    ]);
  });

  it("keeps a status-style fallback reply as its authored text", async () => {
    useNonStreamingAutoAccount();
    const { options } = createDispatcherHarness();
    await options.final({
      text: "Status: uptime 3h",
      presentationTextMode: "fallback",
      presentation: {
        title: "Status",
        blocks: [
          {
            type: "table",
            caption: "Runtime",
            headers: ["Fact", "Value"],
            rows: [["Uptime", "3h"]],
          },
        ],
      },
    });
    expect(sendCardFeishuMock).not.toHaveBeenCalled();
    expect(sendMessageFeishuMock).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Status: uptime 3h" }),
    );
  });

  it.each([false, true])(
    "retains media and accepted=%s controls after card failure",
    async (acceptedCard) => {
      useNonStreamingAutoAccount();
      sendMediaFeishuMock.mockResolvedValueOnce({ messageId: "om_accepted_media" });
      sendCardFeishuMock.mockRejectedValueOnce(
        acceptedCard
          ? createChannelPartialDeliveryError(
              new Error("Feishu card send failed: no message_id returned"),
              { visibleReplySent: true, messageIds: [] },
            )
          : new Error("final card rejected"),
      );
      const { options } = createDispatcherHarness();
      await expect(
        options.final({
          text: "Choose an option",
          presentation: approvalPresentation,
          mediaUrl: "https://example.com/accepted.png",
        }),
      ).rejects.toMatchObject(
        partialDelivery(acceptedCard ? `Choose an option\n\n${approvalPresentationText}` : "", [
          "om_accepted_media",
        ]),
      );
      expect(sendCardFeishuMock).toHaveBeenCalledOnce();
      expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    },
  );

  it("includes the required peer-bot mention after sanitizing presentation content", async () => {
    useNonStreamingAutoAccount();
    const { options } = createDispatcherHarness({
      mentionTargets: [{ openId: "ou_context_user", name: "Context user", key: "" }],
      requiredMentionTargets: [{ openId: "ou_peer_bot", name: "Peer bot", key: "" }],
    });
    const delivered = await options.final({
      text: "Choose <at id=ou_other></at>",
      presentation: approvalPresentation,
    });
    const card = JSON.stringify(presentationCardBodies()[0]);
    expect(card).toContain("<at id=ou_peer_bot></at>");
    expect(card).not.toContain("<at id=ou_context_user></at>");
    expect(card).not.toContain("<at id=ou_other></at>");
    expect(card).toContain("&lt;at id=ou_other&gt;&lt;/at&gt;");
    expect(delivered).toMatchObject({ visibleReplySent: true });
  });

  it("does not repeat fallback prose inside its native controls card", async () => {
    useNonStreamingAutoAccount();
    const { options } = createDispatcherHarness();
    await options.final({
      text: approvalPresentationText,
      presentationTextMode: "fallback",
      presentation: approvalPresentation,
    });
    const card = JSON.stringify(presentationCardBodies()[0]);
    expect(card.split("Allow Codex to bind this conversation?")).toHaveLength(2);
    expect(card.split('"Allow once"')).toHaveLength(2);
    expect(card.split('"Deny"')).toHaveLength(2);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });

  it("keeps oversized block controls visible alongside voice media before the streaming final", async () => {
    useStreamingBlockAccount();
    sendMediaFeishuMock.mockResolvedValueOnce({ messageId: "om_voice" });
    const { dispatcher, deliveries } = createRecordedFeishuDispatcher();
    const lines = Array.from({ length: 250 }, (_, index) => `line ${index}`);
    const label = "Open the complete retained workflow run details";
    const payload = {
      text: "Pick a run",
      mediaUrl: "https://example.com/answer.ogg",
      audioAsVoice: true,
      presentation: {
        blocks: [
          ...lines.map((text) => ({ type: "text" as const, text })),
          {
            type: "buttons" as const,
            buttons: [{ label, action: { type: "command" as const, command: "/open-run" } }],
          },
        ],
      },
    };
    const fallbackText = ["Pick a run", ...lines, `- ${label}: \`/open-run\``].join("\n\n");
    const finalText = "The run is ready.";
    expect(dispatcher.sendBlockReply(payload)).toBe(true);
    expect(dispatcher.sendFinalReply({ text: finalText })).toBe(true);
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(deliveries.map((entry) => entry.kind)).toEqual(["block", "final"]);
    expect(sendCardFeishuMock).not.toHaveBeenCalled();
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
    expect(sendMediaFeishuMock).toHaveBeenCalledOnce();
    const finalStream = stream(streamingInstances.length - 1);
    expect(finalStream.closeWithResult).toHaveBeenCalledWith(finalText, { note: "Agent: agent" });
    expect(finalStream.discard).not.toHaveBeenCalled();
    const postTexts = sendMessageFeishuMock.mock.calls.map(
      ([params]) => requireRecord(params, "post send").text,
    );
    expect(postTexts).toEqual([fallbackText]);
    const firstDelivery = deliveries[0]?.delivery;
    const settled = (await firstDelivery?.finalization) ?? firstDelivery;
    expect(settled).toMatchObject({ visibleReplySent: true, content: fallbackText });
    expect(settled?.messageIds).toContain("om_voice");
    expect(settled?.messageIds ?? []).not.toContain("om_stream");
  });

  type RecordedFeishuDelivery = {
    kind: "tool" | "block" | "final";
    delivery: Awaited<ReturnType<TypingDispatcherOptions["deliver"]>>;
  };

  function createRecordedFeishuDispatcher(onDelivered?: (kind: string) => void) {
    const { result, options } = createDispatcherHarness();
    const deliveries: RecordedFeishuDelivery[] = [];
    const entered = vi.fn();
    const dispatcher = createReplyDispatcher({
      ...options,
      deliver: async (payload, info) => {
        entered(info.kind);
        const delivery = await options.deliver(payload, info);
        if (delivery?.finalization) {
          void delivery.finalization.catch(() => undefined);
        }
        deliveries.push({ kind: info.kind, delivery });
        onDelivered?.(info.kind);
        return delivery;
      },
    });
    return { result, options, dispatcher, deliveries, entered };
  }

  it.each([
    {
      error: false,
      text: "The earlier answer paragraph.",
      controlsText: "Choose the next action.",
      kinds: ["block", "tool"],
    },
    {
      error: true,
      text: "The file is ready.",
      controlsText: "⚠️ Exec failed",
      kinds: ["final", "final"],
    },
  ])(
    "preserves committed text before controls with error=$error",
    async ({ error, text, controlsText, kinds }) => {
      if (error) {
        getFeishuRuntimeMock().channel.text.resolveTextChunkLimit.mockReturnValue(40);
      } else {
        useStreamingBlockAccount();
      }
      const { dispatcher, deliveries } = createRecordedFeishuDispatcher();
      expect(
        error ? dispatcher.sendFinalReply({ text }) : dispatcher.sendBlockReply({ text }),
      ).toBe(true);
      const controls = {
        text: controlsText,
        presentation: approvalPresentation,
        ...(error ? { isError: true } : {}),
      };
      expect(
        error ? dispatcher.sendFinalReply(controls) : dispatcher.sendToolResult(controls),
      ).toBe(true);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
      expect(deliveries.map((entry) => entry.kind)).toEqual(kinds);
      await expect(deliveries[0]?.delivery?.finalization).resolves.toMatchObject(
        accepted(text, ["om_stream"]),
      );
      expect(deliveries[1]?.delivery).toMatchObject(
        accepted(`${controlsText}\n\n${approvalPresentationText}`, ["om_card"]),
      );
      expect(stream(0).discard).not.toHaveBeenCalled();
      expectClosed(text);
      expect(sendCardFeishuMock).toHaveBeenCalledOnce();
      expect(JSON.stringify(presentationCardBodies()[0])).not.toContain(text);
      expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    "retains accepted block media when preview cleanup fails=%s",
    async (cleanupFails) => {
      const text = "```text\nobsolete streaming paragraph\n```";
      sendMediaFeishuMock.mockResolvedValue({ messageId: "om-block-media" });
      const { result, dispatcher, deliveries } = createRecordedFeishuDispatcher((kind) => {
        if (cleanupFails && kind === "block") {
          const instance = stream(0);
          instance.discard.mockImplementationOnce(async () => {
            instance.active = false;
            throw streamingFailure(new Error("preview clear rejected"), {
              visibleReplySent: true,
              content: text,
              messageId: "om-original-preview",
            });
          });
        }
      });
      const controls = { text: "Choose the next action.", presentation: approvalPresentation };
      expect(dispatcher.sendBlockReply({ text, mediaUrl: imageUrl })).toBe(true);
      expect(dispatcher.sendFinalReply(controls)).toBe(true);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();

      expect(deliveries.map((entry) => entry.kind)).toEqual(
        cleanupFails ? ["block"] : ["block", "final"],
      );
      const settlement = deliveries[0]?.delivery?.finalization;
      if (cleanupFails) {
        await expect(settlement).rejects.toMatchObject(
          partialDelivery(text, ["om-original-preview", "om-block-media"]),
        );
        await expect(result.ensureNoVisibleReplyFallback("failed-cleanup")).resolves.toBe(false);
        expect(sendCardFeishuMock).not.toHaveBeenCalled();
      } else {
        await expect(settlement).resolves.toMatchObject(accepted("", ["om-block-media"]));
        expect(deliveries[1]?.delivery).toMatchObject({
          visibleReplySent: true,
          messageIds: ["om_card"],
        });
        expect(sendCardFeishuMock).toHaveBeenCalledOnce();
      }
      expect(stream(0).discard).toHaveBeenCalledOnce();
      expect(sendMediaFeishuMock).toHaveBeenCalledOnce();
      expectNoStaticReply();
    },
  );

  it.each(["controls", "media"] as const)(
    "retains an idle-owned receipt when a later %s delivery overlaps close",
    async (kind) => {
      const isMedia = kind === "media";
      const text = "```text\naccepted block\n```";
      const close = gate<StreamingCloseResult>();
      const next = gate<{ messageId: string }>();
      const nextReceipt = { messageId: isMedia ? "om-late-media" : "om-later-controls" };
      const closed = visibleClose(text, "om-idle-closed");
      if (isMedia) {
        sendMediaFeishuMock.mockImplementation(next.wait);
      } else {
        sendCardFeishuMock.mockImplementationOnce(next.wait);
      }
      const { dispatcher, options, deliveries, entered } = createRecordedFeishuDispatcher(
        (deliveredKind) => {
          if (deliveredKind === "block") {
            const instance = stream(0);
            instance.closeWithResult.mockImplementationOnce(() => {
              instance.active = false;
              return close.wait();
            });
          }
        },
      );
      try {
        expect(dispatcher.sendBlockReply({ text })).toBe(true);
        await close.started;
        expect(stream(0).closeWithResult).toHaveBeenCalledOnce();
        expect(
          dispatcher.sendFinalReply(
            isMedia
              ? { text, mediaUrl: "https://example.com/late.png" }
              : { text: "Choose the next action.", presentation: approvalPresentation },
          ),
        ).toBe(true);
        await next.started;
        if (isMedia) {
          expect(sendMediaFeishuMock).toHaveBeenCalledOnce();
          close.resolve(closed);
          const block = deliveries.find((entry) => entry.kind === "block")?.delivery;
          expect(block?.finalization).toBeDefined();
          await block?.finalization;
          expect(deliveries.filter((entry) => entry.kind === "final")).toHaveLength(0);
          next.resolve(nextReceipt);
        } else {
          expect(entered).toHaveBeenCalledWith("final");
          next.resolve(nextReceipt);
          close.resolve(closed);
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        const block = deliveries.find((entry) => entry.kind === "block")?.delivery;
        const final = deliveries.find((entry) => entry.kind === "final")?.delivery;
        if (isMedia) {
          expect(final?.finalization).toBeDefined();
          await expect(final?.finalization).resolves.toMatchObject(
            accepted(text, ["om-idle-closed", "om-late-media"]),
          );
          expect(sendMediaFeishuMock).toHaveBeenCalledOnce();
          expect(sendCardFeishuMock).not.toHaveBeenCalled();
        } else {
          expect(block?.finalization).toBeDefined();
          await expect(block?.finalization).resolves.toMatchObject(
            accepted(text, ["om-idle-closed"]),
          );
          expect(final).toMatchObject({
            visibleReplySent: true,
            messageIds: ["om-later-controls"],
          });
          expect(sendCardFeishuMock).toHaveBeenCalledOnce();
        }
        expect(stream(0).discard).not.toHaveBeenCalled();
        expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
      } finally {
        if (isMedia) {
          close.resolve(closed);
        }
        next.resolve(nextReceipt);
        close.resolve(closed);
        dispatcher.markComplete();
        await options.onIdle?.();
        await dispatcher.waitForIdle();
      }
    },
  );

  it("suppresses internal block payload delivery", async () => {
    const { options } = createDispatcherHarness();
    await options.block({ text: "internal reasoning chunk" });
    expect(streamingInstances).toHaveLength(0);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    expect(sendMediaFeishuMock).not.toHaveBeenCalled();
  });

  it("sends complete chunked blocks to the DM target", async () => {
    useNonStreamingBlockAccount();
    const runtime = getFeishuRuntimeMock();
    runtime.channel.text.resolveTextChunkLimit.mockReturnValue(10);
    runtime.channel.text.chunkMarkdownTextWithMode.mockImplementation((text: string) =>
      text === "First paragraph." ? ["First ", "paragraph."] : [text],
    );
    const mentions = [{ openId: "ou_target", name: "Target User", key: "@_user_1" }];
    const { options } = createDispatcherHarness({
      chatId: "oc_p2p_chat",
      sendTarget: "user:ou_sender",
      replyToMessageId: "om_direct",
      skipReplyToInMessages: true,
      mentionTargets: mentions,
    });
    await options.block({ text: "First paragraph." });
    await options.block({ text: "Second paragraph.", mediaUrl: "https://example.com/block.png" });
    await options.onIdle?.();
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(3);
    expectSend(sendMessageFeishuMock, { to: "user:ou_sender", text: "First ", mentions });
    expectSend(sendMessageFeishuMock, { text: "paragraph." }, 1);
    expectSend(sendMessageFeishuMock, { text: "Second paragraph." }, 2);
    expect(sendMessageFeishuMock.mock.calls[1]?.[0]).not.toHaveProperty("mentions");
    expect(sendMessageFeishuMock.mock.calls[2]?.[0]).not.toHaveProperty("mentions");
    expectSend(sendMediaFeishuMock, {
      to: "user:ou_sender",
      mediaUrl: "https://example.com/block.png",
    });
    expect(streamingInstances).toHaveLength(0);
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      agentId: "agent",
      identity: { name: "Agent", emoji: "根据心情/语气自由切换 😊🇺🇸👍🏽👨‍👩‍👧‍👦", theme: "green" as const },
      header: { title: "😊🇺🇸👍🏽👨‍👩‍👧‍👦 Agent", template: "green" },
    },
    { agentId: "main", identity: undefined, header: undefined },
  ])(
    "renders streaming and static identity headers for $agentId",
    async ({ agentId, identity, header }) => {
      resolveFeishuAccountMock.mockReturnValue(createReplyAccount("card", "partial", "feishu"));
      const { options } = createDispatcherHarness({ agentId, identity });
      await options.final({ text: "```ts\nconst x = 1\n```" });
      await options.onIdle?.();
      expectStreamingStartOptions(0, { header });
      resolveFeishuAccountMock.mockReturnValue(createReplyAccount("card", "off", "feishu"));
      const { options: staticOptions } = createDispatcherHarness({ agentId, identity });
      await staticOptions.final({ text: "| a | b |\n| - | - |" });
      expectSend(
        sendStructuredCardFeishuMock,
        { header },
        sendStructuredCardFeishuMock.mock.calls.length - 1,
      );
    },
  );

  it.each(["⚠️ Exec failed", "The file is ready.\n\n⚠️ Exec failed"])(
    "retains the answer exactly once before error final %s",
    async (text) => {
      const { options } = createDispatcherHarness();
      await options.final({ text: "The file is ready." });
      await options.final({ text, isError: true });
      await options.onIdle?.();
      expect(streamingInstances).toHaveLength(1);
      expect(stream(0).closeWithResult).toHaveBeenCalledTimes(1);
      expectClosed("The file is ready.\n\n⚠️ Exec failed");
      expectNoStaticReply();
    },
  );

  it.each(["auto", "card"] as const)(
    "settles an empty %s reply without static content",
    async (mode) => {
      resolveFeishuAccountMock.mockReturnValue(createReplyAccount(mode, "partial", "feishu"));
      const { result, options } = createDispatcherHarness();
      await options.onReplyStart?.();
      if (mode === "auto") {
        result.replyOptions.onAssistantMessageStart?.();
      }
      await options.onIdle?.();
      expectNoStaticReply();
      expect(streamingInstances).toHaveLength(mode === "card" ? 1 : 0);
      if (mode === "card") {
        expectClosed("");
        await expect(result.ensureNoVisibleReplyFallback("zero-final-count")).resolves.toBe(true);
        expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([
    ["delta blocks", ["hello"], ["lo world"], "hellolo world"],
    ["covered tail", ["First.\n\nLast."], ["First.", "\n\nLast."], "First.\n\nLast."],
    ["sentence gap", ["First. Last."], ["First.", "Last."], "First. Last."],
    ["repeated blocks", ["ha ha"], ["ha", " ha", "ha"], "ha haha"],
    ["block-only repeats", [], ["ha", "ha"], "haha"],
    [
      "corrected snapshots",
      ["Old draft answer.", "Corrected answer.", "Old draft"],
      [],
      "Old draft",
    ],
    ["private reasoning", ["<thinking>private</thinking>\nvisible answer"], [], "visible answer"],
  ] as const)("streams %s", async (_name, partials, blocks, expected) => {
    useStreamingBlockAccount();
    const { result, options } = createDispatcherHarness();
    await options.onReplyStart?.();
    for (const text of partials) {
      result.replyOptions.onPartialReply?.({ text });
    }
    for (const text of blocks) {
      await options.block({ text });
    }
    await options.onIdle?.();
    expect(streamingInstances).toHaveLength(1);
    expect(stream(0).closeWithResult).toHaveBeenCalledTimes(1);
    expectClosed(expected);
  });

  it("keeps an over-limit block in its active streaming card", async () => {
    useStreamingBlockAccount();
    const text = makeTableText(6);
    const { result, options } = createDispatcherHarness();
    await options.onReplyStart?.();
    result.replyOptions.onPartialReply?.({ text });
    const delivery = await options.block({ text });
    await options.onIdle?.();
    const finalized = await delivery?.finalization;
    expect(streamingInstances).toHaveLength(1);
    expect(stream(0).start).toHaveBeenCalledTimes(1);
    expect(stream(0).closeWithResult).toHaveBeenCalledOnce();
    expectClosed(text);
    expectNoStaticReply();
    expect(finalized).toMatchObject(accepted(text, ["om_stream"]));
  });

  it.each([false, true])(
    "keeps TTS caption visibility when already delivered=%s",
    async (visible) => {
      if (visible) {
        useStreamingBlockAccount();
      } else {
        useNonStreamingAutoAccount();
      }
      const { options } = createDispatcherHarness();
      if (visible) {
        await options.block({ text: "Readable answer" });
      }
      await options.final({
        ...(visible ? {} : { text: "Readable answer" }),
        mediaUrl: "https://example.com/reply.ogg",
        audioAsVoice: true,
        ttsSupplement: {
          spokenText: "Readable answer",
          ...(visible ? { visibleTextAlreadyDelivered: true } : {}),
        },
      });
      await options.onIdle?.();
      expectSend(sendMediaFeishuMock, {
        mediaUrl: "https://example.com/reply.ogg",
        audioAsVoice: true,
      });
      expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
      if (visible) {
        expect(streamingInstances).toHaveLength(1);
        expect(stream(0).discard).not.toHaveBeenCalled();
        expectClosed("Readable answer");
        expect(sendMessageFeishuMock).not.toHaveBeenCalled();
      } else {
        expectSend(sendMessageFeishuMock, { text: "Readable answer" });
        expect(sendMessageFeishuMock.mock.invocationCallOrder[0]).toBeLessThan(
          sendMediaFeishuMock.mock.invocationCallOrder[0] ?? 0,
        );
      }
    },
  );

  it("discards partial streaming text when final replies send voice media", async () => {
    const { result, options } = createDispatcherHarness();
    result.replyOptions.onPartialReply?.({ text: "spoken reply" });
    await options.final({
      text: "spoken reply",
      mediaUrl: "https://example.com/reply.mp3",
      audioAsVoice: true,
    });
    await options.onIdle?.();
    expect(streamingInstances).toHaveLength(1);
    expect(stream(0).discard).toHaveBeenCalledTimes(1);
    expect(stream(0).closeWithResult).not.toHaveBeenCalled();
    expectNoStaticReply();
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    expectSend(sendMediaFeishuMock, {
      mediaUrl: "https://example.com/reply.mp3",
      audioAsVoice: true,
    });
  });

  it("preserves the no-provider-dispatch marker for media preparation failures", async () => {
    useNonStreamingAutoAccount();
    const marker = Object.assign(
      new Error("media load failed", { cause: new Error("blocked local load") }),
      { code: "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED", retryable: true },
    );
    sendMediaFeishuMock.mockRejectedValueOnce(marker);
    const { options } = createDispatcherHarness();
    const error = await options
      .final({ mediaUrl: "https://files.example.test/image.png" })
      .catch((caught: unknown) => caught);
    expect(error).toBe(marker);
  });

  it("never sends media fallback text after an accepted attachment loses its receipt", async () => {
    useNonStreamingAutoAccount();
    const acceptedError = createChannelPartialDeliveryError(
      new Error("Feishu image send failed: no message_id returned"),
      { messageIds: [], visibleReplySent: true },
    );
    sendMediaFeishuMock.mockRejectedValueOnce(acceptedError);
    const { result, options } = createDispatcherHarness();
    const error = await options
      .final({
        text: "caption that must not be duplicated",
        mediaUrl: "https://example.com/reply.mp3",
        audioAsVoice: true,
      })
      .catch((caught: unknown) => caught);
    expect(isChannelPartialDeliveryError(error)).toBe(true);
    expect(sendMediaFeishuMock).toHaveBeenCalledOnce();
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    await expect(result.ensureNoVisibleReplyFallback("accepted-no-id")).resolves.toBe(false);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });

  it("retains accepted chunk content when a later receipt is lost", async () => {
    useNonStreamingAutoAccount();
    const runtime = getFeishuRuntimeMock();
    runtime.channel.text.resolveTextChunkLimit.mockReturnValue(6);
    runtime.channel.text.chunkMarkdownTextWithMode.mockReturnValue(["first", "second", "third"]);
    sendMessageFeishuMock.mockResolvedValueOnce({ messageId: "om-first" });
    sendMessageFeishuMock.mockRejectedValueOnce(
      createChannelPartialDeliveryError(new Error("Feishu reply failed: no message_id returned"), {
        messageIds: [],
        visibleReplySent: true,
      }),
    );
    const { options } = createDispatcherHarness();
    const text = "firstsecondthird";
    const error = await options.final({ text }).catch((caught: unknown) => caught);
    expect(error).toMatchObject(partialDelivery("firstsecond", ["om-first"]));
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(2);
  });

  it.each(["media failure", "idle"])(
    "retains an accepted fallback prefix after %s",
    async (trigger) => {
      getFeishuRuntimeMock().channel.text.chunkMarkdownTextWithMode.mockReturnValue([
        "first",
        "second",
      ]);
      const media = gate<{ messageId: string }>();
      if (trigger === "media failure") {
        sendMediaFeishuMock.mockImplementationOnce(media.wait);
      }
      sendStructuredCardFeishuMock
        .mockResolvedValueOnce({ messageId: "om-first-static" })
        .mockRejectedValueOnce(new Error("second fallback failed"));
      const { options } = createDispatcherHarness();
      const delivery = options.final({
        text: "firstsecond",
        ...(trigger === "media failure" ? { mediaUrl: imageUrl } : {}),
      });
      if (trigger === "media failure") {
        const error = delivery.catch((caught: unknown) => caught);
        await media.started;
        expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
        stream(0).closeWithResult.mockResolvedValueOnce({
          visibleReplySent: false,
        });
        media.reject(new Error("media failed"));
        await expect(error).resolves.toMatchObject(partialDelivery("first", ["om-first-static"]));
      } else {
        const delivered = await delivery;
        stream(0).closeWithResult.mockResolvedValueOnce({
          visibleReplySent: false,
        });
        await options.onIdle?.();
        await expect(delivered?.finalization).rejects.toMatchObject(
          partialDelivery("first", ["om-first-static"]),
        );
      }
      expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(2);
    },
  );

  it("does not retry degraded-voice fallback as a failed media send", async () => {
    useNonStreamingAutoAccount();
    sendMediaFeishuMock.mockResolvedValueOnce({
      messageId: "om-media",
      voiceIntentDegradedToFile: true,
      receipt: {
        primaryPlatformMessageId: "om-media",
        platformMessageIds: ["om-media"],
        parts: [],
        sentAt: 1,
      },
    });
    sendMessageFeishuMock.mockRejectedValueOnce(new Error("fallback text failed"));
    const { options } = createDispatcherHarness();
    const error = await options
      .final({ text: "voice caption", mediaUrl: "voice.mp3", audioAsVoice: true })
      .catch((caught: unknown) => caught);
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({
      code: "CHANNEL_PARTIAL_DELIVERY",
      deliveryResult: { messageIds: ["om-media"], visibleReplySent: true },
    });
  });

  it("allows recovery after a final rewrite leaves only an earlier preview visible", async () => {
    const { result, options } = createDispatcherHarness();
    result.replyOptions.onPartialReply?.({ text: "accepted preview" });
    const rejectedDelivery = await options.final({ text: "final answer" });
    stream(0).closeWithResult.mockRejectedValueOnce(
      streamingFailure(new Error("final update failed"), {
        visibleReplySent: true,
        content: "accepted preview",
        messageId: "om-preview",
      }),
    );
    await expect(options.onIdle?.()).rejects.toThrow("final update failed");
    await expect(rejectedDelivery?.finalization).rejects.toMatchObject({
      deliveryResult: accepted("accepted preview", ["om-preview"]),
    });
    const recoveryDelivery = await options.final({ text: "final answer" });
    await expect(recoveryDelivery?.finalization).resolves.toMatchObject({
      content: "final answer",
      visibleReplySent: true,
    });
    expect(streamingInstances).toHaveLength(2);
    expectClosed("final answer", 1);
  });

  it.each([
    { name: "rejected final after visible preview", mode: "card", visible: true, rejected: true },
    { name: "accepted final before close failure", mode: "card", visible: true, rejected: false },
    { name: "empty card recovery", mode: "card", visible: false, rejected: false },
    { name: "empty post recovery", mode: "post", visible: false, rejected: false },
  ] as const)("settles streaming close failure with $name", async ({ mode, visible, rejected }) => {
    const text = mode === "card" ? "accepted final" : makeTableText(6);
    const send = mode === "card" ? sendStructuredCardFeishuMock : sendMessageFeishuMock;
    const recover = !visible || rejected;
    const messageId = recover ? (mode === "card" ? "om-static" : "om-post") : "om-stream";
    const error = rejected
      ? "Update card content failed: streaming mode is closed (code=300309)"
      : visible
        ? "close failed"
        : "final update failed";
    if (recover) {
      send.mockResolvedValueOnce({ messageId });
    }
    const { options } = createDispatcherHarness();
    const delivery = await options.final({ text });
    const duplicate = rejected ? await options.final({ text }) : undefined;
    stream(0).closeWithResult.mockRejectedValueOnce(
      streamingFailure(new Error(error), {
        visibleReplySent: visible,
        messageId: visible ? "om-stream" : "om-empty-stream",
        ...(visible ? { content: rejected ? "stale preview" : text } : {}),
        ...(rejected ? { finalTextAccepted: false } : {}),
      }),
    );
    await expect(options.onIdle?.()).rejects.toThrow(error);
    await expect(delivery?.finalization).rejects.toMatchObject(partialDelivery(text, [messageId]));
    if (rejected) {
      await expect(duplicate?.finalization).rejects.toMatchObject(
        partialDelivery(text, [messageId]),
      );
    }
    if (recover) {
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ text }));
      await options.final({ text });
      await options.onIdle?.();
      expect(send).toHaveBeenCalledTimes(1);
    } else {
      expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
      expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    }
    if (mode === "post") {
      expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
    }
  });

  it("retains a failed visible close for media-delayed finalization registration", async () => {
    const { options, media, pending } = await holdMediaFinal("accepted card");
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    const instance = stream(0);
    instance.closeWithResult.mockRejectedValueOnce(
      streamingFailure(new Error("close failed"), {
        visibleReplySent: true,
        content: "accepted card",
        messageId: "om-stream",
      }),
    );
    await expect(options.onIdle?.()).rejects.toThrow("close failed");
    media.resolve({ messageId: "om-media" });
    const delivery = await pending;
    await expect(delivery?.finalization).rejects.toMatchObject(
      partialDelivery("accepted card", ["om-stream", "om-media"]),
    );
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it("waits for an in-flight close before recovering from companion media failure", async () => {
    const { options, media, pending } = await holdMediaFinal("accepted card");
    const deliveryErrorPromise = pending.catch((error: unknown) => error);
    expect(sendMediaFeishuMock).toHaveBeenCalledTimes(1);
    const instance = stream(0);
    const close = gate<StreamingCloseResult>();
    instance.closeWithResult.mockImplementationOnce(close.wait);
    const idle = Promise.resolve(options.onIdle?.());
    await close.started;
    expect(instance.closeWithResult).toHaveBeenCalledTimes(1);
    media.reject(new Error("media failed"));
    await Promise.resolve();
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
    instance.active = false;
    close.resolve(visibleClose("accepted card", "om-card"));
    await idle;
    await expect(deliveryErrorPromise).resolves.toMatchObject(
      partialDelivery("accepted card", ["om-card"]),
    );
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "retains the native close error and its cause after media failure with visible=%s",
    async (visible) => {
      sendStructuredCardFeishuMock.mockResolvedValueOnce({ messageId: "om-static" });
      const mediaError = new Error("media failed");
      const transportCause = new Error("socket closed");
      const closeError = new TypeError("fetch failed", { cause: transportCause });
      const { media, pending } = await holdMediaFinal("accepted answer");
      const rejected = pending.catch((error: unknown) => error);
      stream(0).closeWithResult.mockRejectedValueOnce(
        streamingFailure(closeError, {
          visibleReplySent: visible,
          ...(visible ? { content: "accepted answer", messageId: "om-stream" } : {}),
        }),
      );
      media.reject(mediaError);
      const error = await rejected;
      expect(error).toMatchObject(
        partialDelivery("accepted answer", [visible ? "om-stream" : "om-static"]),
      );
      expect(error).toMatchObject({
        cause: expect.objectContaining({
          message: "Feishu reply delivery and streaming finalization failed",
          errors: [
            mediaError,
            expect.objectContaining({ message: "fetch failed", cause: transportCause }),
          ],
        }),
      });
      expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(visible ? 0 : 1);
    },
  );

  it("preserves fallback-only nested-error precedence after media failure", async () => {
    const transportCause = new Error("socket closed");
    sendStructuredCardFeishuMock.mockRejectedValueOnce(
      new TypeError("fetch failed", { cause: transportCause }),
    );
    const mediaError = new Error("media failed");
    const { media, pending } = await holdMediaFinal("final answer");
    const rejected = pending.catch((error: unknown) => error);
    stream(0).closeWithResult.mockResolvedValueOnce({ visibleReplySent: false });
    media.reject(mediaError);
    await expect(rejected).resolves.toMatchObject({
      message: "Feishu reply delivery and streaming finalization failed",
      errors: [mediaError, transportCause],
    });
    expect(sendStructuredCardFeishuMock).toHaveBeenCalledOnce();
  });

  it("assigns an idle-closed card to its later matching final before media", async () => {
    const { result, options } = createDispatcherHarness();
    await options.onReplyStart?.();
    result.replyOptions.onPartialReply?.({ text: "accepted answer" });
    await options.onIdle?.();
    sendMediaFeishuMock.mockResolvedValueOnce({ messageId: "om-media" });
    const delivery = await options.final({ text: "accepted answer", mediaUrl: imageUrl });
    expect(delivery).toMatchObject(accepted("accepted answer", ["om_stream", "om-media"]));
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it("shares one closed streaming settlement with every delayed payload owner", async () => {
    const { options, firstMedia, secondMedia, firstPending, secondPending } = await holdMediaPair(
      "first",
      "second",
    );
    stream(0).closeWithResult.mockResolvedValueOnce(visibleClose("second", "om-shared"));
    await options.onIdle?.();
    firstMedia.resolve({ messageId: "om-media-first" });
    const firstDelivery = await firstPending;
    await expect(firstDelivery?.finalization).resolves.toMatchObject(
      accepted("first", ["om-shared", "om-media-first"]),
    );
    secondMedia.resolve({ messageId: "om-media-second" });
    const secondDelivery = await secondPending;
    await expect(secondDelivery?.finalization).resolves.toMatchObject(
      accepted("second", ["om-shared", "om-media-second"]),
    );
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it("shares rejected-final recovery with media-delayed owners", async () => {
    sendStructuredCardFeishuMock.mockResolvedValueOnce({ messageId: "om-recovery" });
    const { options, firstMedia, secondMedia, firstPending, secondPending } =
      await holdMediaPair("complete answer");
    stream(0).closeWithResult.mockRejectedValueOnce(
      streamingFailure(new Error("final update rejected"), {
        visibleReplySent: true,
        content: "preview",
        messageId: "om-preview",
        finalTextAccepted: false,
      }),
    );
    await expect(options.onIdle?.()).rejects.toThrow("final update rejected");
    firstMedia.resolve({ messageId: "om-first-media" });
    const first = await firstPending;
    await expect(first?.finalization).rejects.toMatchObject(
      partialDelivery("complete answer", ["om-recovery", "om-first-media"]),
    );
    secondMedia.resolve({ messageId: "om-second-media" });
    const second = await secondPending;
    await expect(second?.finalization).resolves.toMatchObject(
      accepted("complete answer", ["om-recovery", "om-second-media"]),
    );
    expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(1);
  });

  it("retains every accepted voice upload fallback when a later fallback fails", async () => {
    sendMediaFeishuMock
      .mockRejectedValueOnce(new Error("first upload failed"))
      .mockRejectedValueOnce(new Error("second upload failed"))
      .mockRejectedValueOnce(new Error("third upload failed"));
    sendMessageFeishuMock
      .mockResolvedValueOnce({ messageId: "om-first-fallback" })
      .mockResolvedValueOnce({ messageId: "om-second-fallback" })
      .mockRejectedValueOnce(new Error("third fallback failed"));
    const { options } = createDispatcherHarness();
    const error = await options
      .final({
        text: "spoken reply",
        mediaUrls: [
          "https://example.com/first.mp3",
          "https://example.com/second.mp3",
          "https://example.com/third.mp3",
        ],
        audioAsVoice: true,
      })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject(
      partialDelivery(
        "spoken reply\n\n📎 https://example.com/first.mp3\n\n📎 https://example.com/second.mp3",
        ["om-first-fallback", "om-second-fallback"],
      ),
    );
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(3);
  });

  it("does not leak local media paths in the upload failure fallback", async () => {
    const mediaPath = path.join(os.tmpdir(), "openclaw-feishu-reply-local-voice.mp3");
    sendMediaFeishuMock.mockRejectedValueOnce(new Error("media failed"));
    const { options } = createDispatcherHarness();
    await options.final({ text: "spoken reply", mediaUrl: mediaPath, audioAsVoice: true });
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(1);
    const fallbackText = String(firstMockArg(sendMessageFeishuMock, "message send params").text);
    expect(fallbackText).toBe("spoken reply\n\nMedia upload failed. Please try again.");
  });

  it.each([
    {
      name: "reasoning and answer",
      reasoning: ["thinking step 1", "thinking step 1\nstep 2"],
      partial: "answer part",
      final: "answer part final",
      expected: "> thinking step",
      duplicate: true,
    },
    {
      name: "reasoning only",
      reasoning: ["deep thought"],
      partial: undefined,
      final: undefined,
      expected: "> deep thought",
      duplicate: false,
    },
    {
      name: "empty reasoning",
      reasoning: [""],
      partial: "```ts\ncode\n```",
      final: "```ts\ncode\n```",
      expected: "",
      duplicate: false,
    },
  ])(
    "renders $name in the reasoning-enabled stream",
    async ({ reasoning, partial, final, expected, duplicate }) => {
      const { result, options } = createDispatcherHarness({ allowReasoningPreview: true });
      await options.onReplyStart?.();
      for (const text of reasoning) {
        result.replyOptions.onReasoningStream?.({ text });
      }
      if (partial) {
        result.replyOptions.onPartialReply?.({ text: partial });
      }
      result.replyOptions.onReasoningEnd?.();
      if (final) {
        await options.final({ text: final });
      }
      await options.onIdle?.();
      if (duplicate) {
        await options.final({ text: final });
      }
      expect(streamingInstances).toHaveLength(1);
      expect(stream(0).closeWithResult).toHaveBeenCalledTimes(1);
      const closed = firstStreamingCloseText();
      if (!expected) {
        expect(closed).not.toContain("Thinking");
        expect(closed).toBe(final);
        return;
      }
      expect(closed).toContain("> 💭 **Thinking**");
      expect(closed).toContain(expected);
      expect(closed).not.toContain("Reasoning:");
      if (!final) {
        expect(closed).not.toContain("---");
        return;
      }
      const updates = streamingUpdateTexts();
      const thinking = updates.find((text) => text.includes("Thinking"));
      expect(thinking).toContain("> 💭 **Thinking**");
      expect(thinking).toContain(expected);
      expect(thinking).not.toContain("Reasoning:");
      expect(thinking).not.toMatch(/> _.*_/);
      expect(updates.some((text) => text.includes("Thinking") && text.includes("---"))).toBe(true);
      expect(closed).toContain("---");
      expect(closed).toContain(final);
    },
  );

  it("uses streaming cards for thread replies and keeps topic metadata", async () => {
    const { options } = createDispatcherHarness({
      replyToMessageId: "om_msg",
      replyInThread: false,
      threadReply: true,
      rootId: "om_root_topic",
    });
    await options.final({ text: "```ts\nconst x = 1\n```" });
    expect(streamingInstances).toHaveLength(1);
    expectStreamingStartOptions(0, {
      replyToMessageId: "om_msg",
      replyInThread: true,
      rootId: "om_root_topic",
    });
    expect(sendStructuredCardFeishuMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "web_search",
      toolCallId: "search-1",
      phase: "start",
      visible: true,
      label: "Web Search",
    },
    {
      name: "process",
      toolCallId: "poll-1",
      phase: "result",
      isError: false,
      args: { action: "poll" },
      visible: false,
      label: "Process",
    },
  ] as const)(
    "keeps $name progress transient with visibility=$visible",
    async ({ visible, label, ...event }) => {
      resolveFeishuAccountMock.mockReturnValue(createReplyAccount("card", "partial", "feishu"));
      const { result, options } = createDispatcherHarness();
      await options.onReplyStart?.();
      await result.replyOptions.onItemEvent?.(projectAgentToolActivity(event));
      result.replyOptions.onPartialReply?.({ text: "final answer" });
      await options.onIdle?.();
      const updates = streamingUpdateTexts().join("\n");
      if (visible) {
        expect(updates).toContain(label);
      } else {
        expect(updates).not.toContain(label);
      }
      expectClosed("final answer");
    },
  );

  it.each([
    { reason: "cancelled_by_reply_payload_sending_hook", recover: false },
    { reason: "channel_transform", recover: false },
    { reason: "adapter_returned_no_identity", recover: true },
  ] as const)("allows recovery=$recover for final outcome $reason", async ({ reason, recover }) => {
    useNonStreamingAutoAccount();
    const { result, options } = createDispatcherHarness();
    const payload = { text: "Intentionally suppressed answer" };
    if (!recover) {
      await options.beforeDeliver?.(payload, { kind: "final" });
    }
    await result.delivery.onDelivered?.(
      payload,
      { kind: "final" },
      { visibleReplySent: false, suppression: { reason } },
    );
    await expect(result.ensureNoVisibleReplyFallback("dispatch-complete")).resolves.toBe(recover);
    expect(sendMessageFeishuMock).toHaveBeenCalledTimes(recover ? 1 : 0);
  });

  it.each([
    { failureKind: "final", recover: true },
    { failureKind: "block", recover: false },
  ] as const)(
    "preserves recovery=$recover for $failureKind failure after cancellation",
    async ({ failureKind, recover }) => {
      useNonStreamingAutoAccount();
      const { result, options } = createDispatcherHarness();
      const cancelFinal = async () => {
        const payload = { text: "Cancelled final" };
        await options.beforeDeliver?.(payload, { kind: "final" });
        await result.delivery.onDelivered?.(
          payload,
          { kind: "final" },
          { visibleReplySent: false, suppression: { reason: "cancelled_by_message_sending_hook" } },
        );
      };
      const failDelivery = async () => {
        await options.beforeDeliver?.({ text: "Failed answer" }, { kind: failureKind });
        await Promise.resolve(options.onError?.(new Error("send rejected"), { kind: failureKind }));
      };
      await failDelivery();
      await cancelFinal();
      await expect(result.ensureNoVisibleReplyFallback("dispatch-complete")).resolves.toBe(recover);
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(recover ? 1 : 0);
    },
  );

  it.each([
    { name: "newer silence", skippedIndex: 2, deliveryIndex: 1, rewritten: false, recover: false },
    {
      name: "unindexed failure",
      skippedIndex: undefined,
      deliveryIndex: undefined,
      rewritten: false,
      recover: true,
    },
    {
      name: "rewritten later block",
      skippedIndex: 1,
      deliveryIndex: 2,
      rewritten: true,
      recover: true,
    },
  ])(
    "preserves fallback ordering after $name",
    async ({ skippedIndex, deliveryIndex, rewritten, recover }) => {
      useNonStreamingBlockAccount();
      const { result, options } = createDispatcherHarness({ sessionKey: "main" });
      options.onSkip?.(
        { text: "NO_REPLY" },
        { kind: "block", reason: "silent", assistantMessageIndex: skippedIndex },
      );
      const payload = { text: rewritten ? "Later visible block" : "Earlier visible block" };
      await options.beforeDeliver?.(payload, {
        kind: "block",
        assistantMessageIndex: deliveryIndex,
      });
      sendMessageFeishuMock.mockRejectedValueOnce(new Error("send failed"));
      await expect(
        options.deliver(rewritten ? { ...payload, text: "Rewritten visible block" } : payload, {
          kind: "block",
        }),
      ).rejects.toThrow("send failed");
      await expect(result.ensureNoVisibleReplyFallback("failed-block")).resolves.toBe(recover);
      expect(sendMessageFeishuMock).toHaveBeenCalledTimes(recover ? 2 : 1);
      if (rewritten) {
        expect(String(firstMockArg(sendMessageFeishuMock, "send message params").text)).toBe(
          "Rewritten visible block",
        );
      }
      if (recover) {
        expect(String(sendMessageFeishuMock.mock.calls[1]?.[0]?.text)).toContain(
          "without visible content",
        );
      }
    },
  );

  it("waits for pending streaming close before no-visible-reply fallback", async () => {
    const { result, options } = createDispatcherHarness();
    const text = "```md\nvisible answer\n```";
    await options.final({ text });
    const session = stream(0);
    const close = gate<StreamingCloseResult>();
    session.closeWithResult.mockImplementationOnce(close.wait);
    const idle = options.onIdle?.();
    const fallback = result.ensureNoVisibleReplyFallback("zero-final-count");
    await close.started;
    expect(session.closeWithResult).toHaveBeenCalledTimes(1);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
    session.active = false;
    close.resolve(visibleClose(text, "om_stream"));
    await idle;
    await expect(fallback).resolves.toBe(false);
    expect(session.closeWithResult).toHaveBeenCalledWith(text, { note: "Agent: agent" });
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });

  it("keeps visible reply state across repeated reply-start keepalives", async () => {
    const { result, options } = createDispatcherHarness();
    await options.onReplyStart?.();
    await options.block({ mediaUrl: "https://example.com/a.png" });
    await options.onReplyStart?.();
    await expect(result.ensureNoVisibleReplyFallback("zero-final-count")).resolves.toBe(false);
    expect(sendMessageFeishuMock).not.toHaveBeenCalled();
  });

  it("cleans streaming state even when close throws", async () => {
    const { options } = createDispatcherHarness();
    const firstDelivery = await options.final({ text: "```md\nfirst\n```" });
    const first = stream(0);
    first.closeWithResult.mockImplementationOnce(async () => {
      first.active = false;
      throw new Error("close failed");
    });
    const finalization = expect(firstDelivery?.finalization).rejects.toThrow("close failed");
    await expect(options.onIdle?.()).rejects.toThrow("close failed");
    await finalization;
    await options.final({ text: "```md\nsecond\n```" });
    await options.onIdle?.();
    expect(streamingInstances).toHaveLength(2);
    expectClosed("```md\nsecond\n```", 1);
  });

  it("backs off streaming retries after start() throws (HTTP 400)", async () => {
    const errorMock = vi.fn();
    let shouldFailStart = true;
    const nowSpy = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const origPush = streamingInstances.push.bind(streamingInstances);
    streamingInstances.push = (...args: StreamingSessionStub[]) => {
      const firstInstance = args[0];
      if (shouldFailStart && firstInstance) {
        firstInstance.start = vi
          .fn()
          .mockRejectedValue(new Error("Create card request failed with HTTP 400"));
        shouldFailStart = false;
      }
      return origPush(...args);
    };
    try {
      const { options } = createDispatcherHarness({
        runtime: { log: vi.fn(), error: errorMock } as never,
      });
      await options.final({ text: "```ts\nconst x = 1\n```" });
      expect(errorMock.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
        "streaming start failed",
      );
      expect(streamingInstances).toHaveLength(1);
      expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(1);
      await options.final({ text: "```ts\nconst y = 2\n```" });
      expect(streamingInstances).toHaveLength(1);
      expect(sendStructuredCardFeishuMock).toHaveBeenCalledTimes(2);
      nowSpy.mockReturnValue(62_000);
      await options.final({ text: "```ts\nconst z = 3\n```" });
      await options.onIdle?.();
      expect(streamingInstances).toHaveLength(2);
      expect(stream(1).start).toHaveBeenCalled();
      expect(stream(1).closeWithResult).toHaveBeenCalled();
    } finally {
      streamingInstances.push = origPush;
      nowSpy.mockRestore();
    }
  });
});
