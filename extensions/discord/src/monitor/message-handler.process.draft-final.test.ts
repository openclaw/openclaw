import { Routes } from "discord-api-types/v10";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { DiscordAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  notifyDiscordActiveTurnThreadCreated,
  notifyDiscordActiveTurnThreadReplyDelivered,
} from "../active-turn-thread-route.js";
import { MessageType, RequestClient } from "../internal/discord.js";
import { applyDiscordHistoryEdit } from "./history-edits.js";
import { createDiscordMessageDispatcher } from "./message-dispatcher.js";
import { createDiscordMessage } from "./message-handler.preflight.test-helpers.js";
import {
  BASE_CHANNEL_ROUTE,
  createDirectMessageContextOverrides,
  createDiscordRestClientForTest,
  createDiscordDraftStream,
  createNoQueuedDispatchResult,
  deliverDiscordReply,
  dispatchBufferedReplyForTest,
  getGlobalHookRunnerForTest as getGlobalHookRunner,
  getLastDispatchReplyOptions,
  getSessionEntry,
  readLatestAssistantTextByIdentity,
  runProcessDiscordMessage,
  registerDiscordProcessTestLifecycle,
  createNonTerminalToolWarningPayload,
} from "./message-handler.process.test-harness.js";
import type { DispatchInboundParams } from "./message-handler.process.test-harness.js";
import {
  createAutomaticDraftContext,
  createMockDraftStreamForTest,
  expectFreshFinalText,
  firstMockArg,
  getDeliveredFinalTexts,
  runSingleChunkFinalScenario,
  useProgressDraftStartDelay,
  firstDispatchParams,
  mockDispatch,
  runBase,
  sendFinal,
} from "./message-handler.process.test-helpers.js";
import {
  createDiscordHandlerParams,
  createIngressLifecycle,
} from "./message-handler.test-helpers.js";

registerDiscordProcessTestLifecycle();
const progressStreaming = { mode: "progress", progress: { toolProgress: true } } as const;

async function runDraft(overrides: Parameters<typeof createAutomaticDraftContext>[0] = {}) {
  await runProcessDiscordMessage(await createAutomaticDraftContext(overrides));
}
async function startPreparedTool(params: DispatchInboundParams | undefined) {
  const tool = { toolCallId: "exec-1", name: "exec", phase: "start" as const };
  await params?.replyOptions?.onItemEvent?.(projectAgentToolActivity(tool));
  await params?.replyOptions?.onToolStart?.(tool);
}

function mockFinalReply(payload: FinalReplyPayload, waitForIdle = false) {
  mockDispatch((params) => sendFinal(params, payload, waitForIdle));
}

describe("processDiscordMessage provider preview hook safety", () => {
  it.each(["reply_payload_sending", "message_sending"])(
    "suppresses previews for %s hooks",
    async (hookName) => {
      getGlobalHookRunner.mockReturnValue({ hasHooks: vi.fn((name) => name === hookName) });
      if (hookName === "message_sending") {
        deliverDiscordReply.mockResolvedValueOnce({ visibleReplySent: false });
      }
      mockFinalReply({ text: "final answer" }, true);
      await runDraft({ discordConfig: { streaming: { mode: "partial" } } });
      expect(createDiscordDraftStream).not.toHaveBeenCalled();
      expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
    },
  );
});

describe("processDiscordMessage draft streaming final delivery", () => {
  it("ignores reasoning-only previews and replaces trailing tokens with the prepared final", async () => {
    const draftStream = createMockDraftStreamForTest();
    mockDispatch(async (params) => {
      await params?.replyOptions?.onPartialReply?.({ text: "Reasoning:\nPrivate planning" });
      expect(draftStream.update).not.toHaveBeenCalled();
      await params?.replyOptions?.onPartialReply?.({ text: "answer\n\nNO_REPLY" });
      await params?.dispatcher.sendFinalReply({ text: "answer" });
    });
    await runDraft({ discordConfig: { streaming: { mode: "partial" } } });

    expect(draftStream.update).toHaveBeenCalledWith("answer\n\nNO_REPLY");
    expectFreshFinalText("answer");
    expect(draftStream.clear).toHaveBeenCalled();
    expect(draftStream.messageId()).toBeUndefined();
  });

  it("sends a fresh final message for broadcast mentions like @everyone", async () => {
    mockFinalReply({ text: "heads up @everyone" }, true);

    await runDraft({
      discordConfig: { streaming: { mode: "partial" }, maxLinesPerMessage: 5 },
    });

    expect(firstMockArg(deliverDiscordReply, "deliverDiscordReply")).toMatchObject({
      allowedMentions: { parse: ["users", "roles"] },
      onPlatformSendDispatch: expect.any(Function),
    });
  });

  it("keeps answer deltas private with default progress and delivers the final normally", async () => {
    await runSingleChunkFinalScenario({ maxLinesPerMessage: 5 });
    expect(getLastDispatchReplyOptions()?.onPartialReply).toBeUndefined();
    expect(createDiscordDraftStream).toHaveBeenCalledOnce();
    expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
    expectFreshFinalText("Hello\nWorld");
  });

  it.each(["first", "all"] as const)(
    "preserves the triggering message and %s mode for a queued answer",
    async (replyToMode) => {
      await runDraft({ replyToMode, message: { id: "1001", channelId: "c1" } });
      expect(getLastDispatchReplyOptions()?.queuedOriginReply).toEqual({
        source: "implicit",
        replyToId: "1001",
        mode: replyToMode,
      });
    },
  );

  it("keeps the last message as the queued reply target for a shared-parent batch", async () => {
    await runDraft({
      ...createDirectMessageContextOverrides(),
      replyToMode: "batched",
      sourceMessageIds: ["1000", "1001"],
      message: { id: "1001", channelId: "c1", messageReference: { message_id: "900" } },
    });
    expect(getLastDispatchReplyOptions()?.queuedOriginReply).toEqual({
      source: "implicit",
      replyToId: "1001",
      mode: "first",
    });
  });

  it("reads the same edited DM only when its queued turn starts", async () => {
    const ctx = await createAutomaticDraftContext({
      ...createDirectMessageContextOverrides(),
      inboundEventKind: "user_request",
      messageText: "Reply with the word Thursday",
      sourceMessageIds: ["1001"],
      turnAdoptionLifecycle: createIngressLifecycle(),
      preparedMedia: [{ contentType: "image/png", fileName: "unavailable.png" }],
    });
    ctx.message = createDiscordMessage(
      {
        id: "1001",
        channelId: ctx.messageChannelId,
        content: "Reply with the word Thursday",
        author: { id: "U1", username: "alice", bot: false },
      },
      ctx.client,
    );
    const latest = {
      ...ctx.message.rawData,
      content: "Reply with the word Friday",
      edited_timestamp: "2027-01-01T00:00:01.000Z",
    };
    const get = vi.fn().mockResolvedValue(latest);
    await createDiscordRestClientForTest.withImplementation(
      () => ({
        token: "token",
        rest: { get },
        account: { accountId: "default", config: {} },
      }),
      async () => {
        await runProcessDiscordMessage(ctx);
        expect(get).not.toHaveBeenCalled();
        expect(firstDispatchParams().ctx?.BodyForAgent).toContain(
          "[discord attachment unavailable]",
        );
        const queued = getLastDispatchReplyOptions()?.turnAdoptionLifecycle?.queuedMessage;
        expect(queued?.original).toBe("Reply with the word Thursday");
        const signal = new AbortController().signal;
        expect(await queued?.read(signal)).toBe("Reply with the word Friday");
        expect(get).toHaveBeenCalledWith("/channels/c1/messages/1001");
        expect(createDiscordRestClientForTest).toHaveBeenLastCalledWith(
          expect.objectContaining({ signal }),
        );
        get.mockResolvedValue({ ...latest, author: { ...latest.author, id: "other-user" } });
        expect(await queued?.read(signal)).toBeUndefined();
        get.mockResolvedValue({ ...latest, channel_id: "other-channel" });
        expect(await queued?.read(signal)).toBeUndefined();
        get.mockResolvedValue({ ...latest, id: "1002" });
        expect(await queued?.read(signal)).toBeUndefined();
        await runProcessDiscordMessage({ ...ctx, sourceMessageIds: ["1000", "1001"] });
        expect(getLastDispatchReplyOptions()?.turnAdoptionLifecycle?.queuedMessage).toBeUndefined();
      },
    );
  });

  it.each(["DM", "guild"])("refreshes queued %s quote edits", async (kind) => {
    const ctx = await createAutomaticDraftContext({
      ...(kind === "DM"
        ? createDirectMessageContextOverrides()
        : { channelConfig: { autoThread: true } }),
      inboundEventKind: "user_request",
      historyLimit: 20,
      messageText: "Which day?",
    });
    const original = createDiscordMessage(
      {
        id: "900",
        channelId: ctx.messageChannelId,
        content: "Thursday",
        author: { id: "U1", username: "alice", bot: false },
        timestamp: "2026-01-01T00:00:00.000Z",
      },
      ctx.client,
    );
    ctx.message = createDiscordMessage(
      {
        id: "1001",
        channelId: ctx.messageChannelId,
        content: "Which day?",
        author: { id: "U1", username: "alice", bot: false },
        type: MessageType.Reply,
        messageReference: { message_id: original.id, channel_id: ctx.messageChannelId },
        referencedMessage: original,
      },
      ctx.client,
    );
    if (kind === "guild") {
      ctx.client.rest.get = vi.fn().mockResolvedValue(ctx.message.rawData);
      ctx.client.rest.post = vi.fn().mockResolvedValue({ id: "thread-1" });
    }
    const preflight = vi.spyOn(
      await import("./message-handler.preflight.js"),
      "preflightDiscordMessage",
    );
    preflight.mockResolvedValueOnce(ctx);
    const handlerParams = createDiscordHandlerParams();
    handlerParams.cfg.messages = { inbound: { byChannel: { discord: 5000 } } };
    const dispatch = createDiscordMessageDispatcher(handlerParams);
    const settled = createDeferred<void>();
    const retention = new AbortController();
    mockDispatch(async (params) => {
      params?.replyOptions?.pendingGroupHistory?.retainQueuedRows?.(() => [], retention.signal);
      return createNoQueuedDispatchResult();
    });
    try {
      vi.useFakeTimers();
      await dispatch(
        {
          channel_id: ctx.messageChannelId,
          ...(kind === "guild" ? { guild_id: "guild-1" } : {}),
          message: ctx.message,
          author: ctx.message.author,
        },
        ctx.client,
        {
          turnAdoptionLifecycle: {
            ...createIngressLifecycle(),
            onAdopted: () => settled.resolve(),
            onFailed: settled.reject,
          },
        },
      );
      applyDiscordHistoryEdit(ctx.client, {
        ...original.rawData,
        content: "Friday",
        edited_timestamp: "2026-01-01T00:00:01.000Z",
      });
      await vi.advanceTimersByTimeAsync(5000);
      await settled.promise;
      await dispatch.deactivate();
      const target = getLastDispatchReplyOptions()?.pendingGroupHistory?.replyTarget;
      expect(target?.readNewerCaption()?.body).toBe("Friday");
      if (kind === "guild") {
        expect(firstDispatchParams().ctx?.SessionKey).toBe("agent:main:discord:channel:thread-1");
      }
      applyDiscordHistoryEdit(ctx.client, {
        ...original.rawData,
        content: "Saturday",
        edited_timestamp: "2026-01-01T00:00:02.000Z",
      });
      expect(target?.readNewerCaption()?.body).toBe("Saturday");
    } finally {
      retention.abort();
      preflight.mockRestore();
    }
  });

  it("preserves compaction notices alongside the progress draft and final answer", async () => {
    const notices = [
      { text: "🧹 Compacting context...", isCompactionNotice: true },
      { text: "🧹 Compaction complete", isCompactionNotice: true },
    ];
    mockDispatch(async (params) => {
      await params?.dispatcher.sendBlockReply({ text: "private answer delta" });
      for (const notice of notices) {
        await params?.dispatcher.sendBlockReply(notice);
      }
      await sendFinal(params, { text: "final answer" });
    });
    await runDraft({
      discordConfig: { streaming: { mode: "progress" } },
      replyToMode: "batched",
      sourceMessageIds: ["1000", "1001"],
    });

    expect(createDiscordDraftStream).toHaveBeenCalledOnce();
    expect(deliverDiscordReply.mock.calls.map(([delivery]) => delivery)).toEqual([
      ...notices.map((notice) =>
        expect.objectContaining({ kind: "block", replies: [notice], replyToId: "1001" }),
      ),
      expect.objectContaining({
        kind: "final",
        replies: [{ text: "final answer" }],
        replyToId: "1001",
      }),
    ]);
  });

  it.each([false, true])(
    "quotes both the fallback notice and the answer in a batched DM (streamed: %s)",
    async (streamed) => {
      const notice = { text: "Model Fallback: secondary", isFallbackNotice: true };
      const answer = { text: "The answer" };
      mockDispatch(async (params) => {
        if (streamed) {
          await params?.dispatcher.sendBlockReply(answer);
          await params?.dispatcher.waitForIdle();
        }
        await sendFinal(params, notice);
        if (!streamed) {
          await sendFinal(params, answer);
        }
      });
      await runDraft({
        ...createDirectMessageContextOverrides(),
        discordConfig: { streaming: { mode: "off", block: { enabled: streamed } } },
        replyToMode: "batched",
        sourceMessageIds: ["1000", "1001"],
      });

      expect(deliverDiscordReply.mock.calls.map(([delivery]) => delivery)).toEqual(
        (streamed ? [answer, notice] : [notice, answer]).map((payload) =>
          expect.objectContaining({ replies: [payload], replyToId: "1001" }),
        ),
      );
    },
  );

  it("does not attach a progress receipt when final delivery starts before the delay", async () => {
    vi.useFakeTimers();
    const draftStream = createMockDraftStreamForTest();
    const lookupStarted = createDeferred<void>();
    const transcript =
      createDeferred<Awaited<ReturnType<typeof readLatestAssistantTextByIdentity>>>();
    const truncatedFinal =
      "Here is the complete Discord answer with enough stable prefix text before truncation...";

    getSessionEntry.mockReturnValue({ sessionId: "session-1" });
    readLatestAssistantTextByIdentity.mockImplementationOnce(() => {
      lookupStarted.resolve();
      return transcript.promise;
    });
    mockDispatch(async (params) => {
      await startPreparedTool(params);
      await params?.replyOptions?.onItemEvent?.({ progressText: "exec done" });
      await params?.dispatcher.sendFinalReply({ text: truncatedFinal });
      await lookupStarted.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      transcript.resolve(undefined);
      await params?.dispatcher.waitForIdle();
    });

    await runDraft({
      baseSessionKey: BASE_CHANNEL_ROUTE.sessionKey,
      discordConfig: {
        streaming: progressStreaming,
        maxLinesPerMessage: 5,
      },
      route: BASE_CHANNEL_ROUTE,
    });

    expect(draftStream.update).not.toHaveBeenCalled();
    expectFreshFinalText(truncatedFinal);
    expect(getDeliveredFinalTexts()[0]).not.toContain("\n-# ");
  });

  it("stops narration when dispatch ends without a final reply", async () => {
    const stopTurn = vi.fn();
    mockDispatch(async (params) => {
      params?.replyOptions?.onProgressNarratorLifecycle?.({ beginTurn: vi.fn(), stopTurn });
    });
    await runDraft({ discordConfig: { streaming: progressStreaming } });
    expect(stopTurn).toHaveBeenCalled();
  });

  it("renders narration updates into the Discord progress draft", async () => {
    vi.useFakeTimers();
    const draftStream = createMockDraftStreamForTest();
    const beginTurn = vi.fn();
    const stopTurn = vi.fn();

    mockDispatch(async (params) => {
      params?.replyOptions?.onProgressNarratorLifecycle?.({ beginTurn, stopTurn });
      await startPreparedTool(params);
      expect(params?.replyOptions?.isProgressDraftVisible?.()).toBe(false);
      await params?.replyOptions?.onNarrationUpdate?.({
        text: "Reading the gateway config and restarting agents.",
      });
      expect(draftStream.update).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(params?.replyOptions?.isProgressDraftVisible?.()).toBe(true);
      await params?.dispatcher.sendFinalReply({ text: "done" });
      expect(params?.replyOptions?.isProgressDraftVisible?.()).toBe(false);
      expect(stopTurn).toHaveBeenCalled();
      await params?.replyOptions?.onAssistantMessageStart?.();
      expect(beginTurn).toHaveBeenCalledOnce();
    });

    await runDraft({
      discordConfig: {
        streaming: progressStreaming,
        maxLinesPerMessage: 5,
      },
    });

    const updates = draftStream.update.mock.calls.map((call) => call[0]);
    expect(updates).toContain(
      "Reading the gateway config and restarting agents.\n\n🛠️ Exec: running",
    );
    expectFreshFinalText("done");
  });

  it("retires coding-profile guild progress only after a confirmed message-tool reply", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();

    mockDispatch(async (params) => {
      expect(params?.replyOptions?.sourceReplyDeliveryMode).toBe("message_tool_only");
      expect(params?.replyOptions?.allowProgressCallbacksWhenSourceDeliverySuppressed).toBe(true);
      await startPreparedTool(params);
      await params?.replyOptions?.onItemEvent?.({ progressText: "exec done" });
      await elapseProgressDraftStartDelay();
      expect(draftStream.messageId()).toBeDefined();
      await params?.replyOptions?.onObservedReplyDelivery?.();
      expect(draftStream.messageId()).toBeUndefined();
      await params?.replyOptions?.onItemEvent?.({ progressText: "late progress" });
      expect(draftStream.messageId()).toBeUndefined();
      return createNoQueuedDispatchResult();
    });

    await runBase({
      discordConfig: { streaming: progressStreaming },
      cfg: {
        channels: {
          discord: { streaming: progressStreaming },
        },
        tools: { profile: "coding" },
        messages: { groupChat: { visibleReplies: "message_tool" } },
        session: { store: "/tmp/openclaw-discord-process-test-sessions.json" },
      },
      route: BASE_CHANNEL_ROUTE,
    });

    expect(getLastDispatchReplyOptions()?.sourceReplyDeliveryMode).toBe("message_tool_only");
    expect(draftStream.update).toHaveBeenCalledWith("Working\n\n🛠️ Exec: running\n• exec done", {
      complete: true,
    });
    expect(deliverDiscordReply).not.toHaveBeenCalled();
  });
});

type AutomaticDeliveryOverrides = Parameters<typeof createAutomaticDraftContext>[0];
type FinalReplyPayload = Parameters<DispatchInboundParams["dispatcher"]["sendFinalReply"]>[0];

async function runFinalReplyScenario(
  payload: FinalReplyPayload,
  overrides: AutomaticDeliveryOverrides = {},
) {
  const draftStream = createMockDraftStreamForTest();
  mockFinalReply(payload);

  await runDraft({
    discordConfig: { streaming: { mode: "partial" }, maxLinesPerMessage: 5 },
    ...overrides,
  });
  return draftStream;
}

describe("processDiscordMessage draft streaming recovery", () => {
  it("uses transcript-backed final text when progress final text is truncated", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();
    const prefix =
      "Here is the complete Discord answer with enough stable prefix text before truncation";
    const truncatedFinal = `${prefix}...`;
    const fullAnswer = `${prefix} ${Array.from(
      { length: 260 },
      (_value, index) => `continuation${index}`,
    ).join(" ")}`;

    getSessionEntry.mockReturnValue({ sessionId: "session-1" });
    readLatestAssistantTextByIdentity.mockResolvedValue({
      text: fullAnswer,
      timestamp: Date.now() + 60_000,
    });
    mockDispatch(async (params) => {
      await startPreparedTool(params);
      await params?.replyOptions?.onItemEvent?.({ progressText: "exec done" });
      await elapseProgressDraftStartDelay();
      await params?.dispatcher.sendFinalReply({ text: truncatedFinal });
    });

    await runDraft({
      baseSessionKey: BASE_CHANNEL_ROUTE.sessionKey,
      discordConfig: {
        streaming: progressStreaming,
        maxLinesPerMessage: 120,
      },
      route: BASE_CHANNEL_ROUTE,
    });

    expect(draftStream.update).toHaveBeenCalledTimes(1);
    expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
    expectFreshFinalText(fullAnswer);
  });

  it.each([false, true])(
    "delivers TTS supplement (visible text already delivered: %s)",
    async (delivered) => {
      const ttsSupplement = {
        spokenText: "Spoken answer",
        ...(delivered ? { visibleTextAlreadyDelivered: true } : {}),
      };
      const draftStream = await runFinalReplyScenario(
        {
          mediaUrl: "https://example.com/tts.mp3",
          audioAsVoice: true,
          spokenText: "Spoken answer",
          ttsSupplement,
        } as never,
        delivered ? {} : { replyToMode: "first" },
      );
      if (!delivered) {
        expect(draftStream.flush).not.toHaveBeenCalled();
        expect(draftStream.messageId()).toBeUndefined();
      }
      expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
      expect(firstMockArg(deliverDiscordReply, "deliverDiscordReply")).toMatchObject({
        ...(delivered ? {} : { replyToId: "1001" }),
        replies: [
          {
            ...(delivered ? {} : { text: "Spoken answer" }),
            mediaUrl: "https://example.com/tts.mp3",
            audioAsVoice: true,
            spokenText: "Spoken answer",
            ttsSupplement: {
              spokenText: "Spoken answer",
              ...(delivered ? { visibleTextAlreadyDelivered: true } : {}),
            },
          },
        ],
      });
    },
  );

  it("suppresses tool warning finals when the recovered reply fails to send", async () => {
    deliverDiscordReply.mockRejectedValueOnce(new Error("send failed"));
    mockDispatch(async (params) => {
      await params?.dispatcher.sendFinalReply({ text: "delivery failed" });
      await params?.dispatcher.waitForIdle();
      await params?.dispatcher.sendFinalReply(createNonTerminalToolWarningPayload());
      return {
        queuedFinal: true,
        counts: { final: 2, tool: 0, block: 0 },
        failedCounts: { final: 1 },
      };
    });

    await runDraft({ discordConfig: { streaming: { mode: "off" } } });

    expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
    expect(firstMockArg(deliverDiscordReply, "deliverDiscordReply")).toMatchObject({
      replies: [{ text: "delivery failed" }],
    });
  });

  it("renders reasoning-tagged final payloads as a 🧠 blockquote, never the final", async () => {
    mockFinalReply({
      text: "Reasoning:\nthis renders as a quoted thinking message",
      isReasoning: true,
    });

    await runDraft({ discordConfig: { streaming: { mode: "off" } } });

    expect(deliverDiscordReply).toHaveBeenCalledTimes(1);
    expect(firstMockArg(deliverDiscordReply, "deliverDiscordReply")).toMatchObject({
      replies: [{ text: "> 🧠 this renders as a quoted thinking message" }],
    });
  });

  it.each([
    { mode: "block", previewFirst: true, delivered: false },
    { mode: "block", previewFirst: true, delivered: true },
    { mode: "partial", previewFirst: true, delivered: true },
    { mode: "block", previewFirst: false, delivered: true },
    { mode: "progress", previewFirst: true, delivered: true },
  ] as const)(
    "keeps live previews after completed delivery ($mode, preview=$previewFirst, delivered=$delivered)",
    async ({ mode, previewFirst, delivered }) => {
      const { createDiscordDraftStream: createRealDraft } =
        await vi.importActual<typeof import("../draft-stream.js")>("../draft-stream.js");
      const visible = new Map<string, string>();
      let nextId = 0;
      const rest = new RequestClient("test-token", {
        queueRequests: false,
        fetch: async (input, init) => {
          const id = new URL(input instanceof Request ? input.url : input).pathname
            .split("/")
            .at(-1)!;
          if (init?.method === "DELETE") {
            visible.delete(id);
            return new Response(null, { status: 204 });
          }
          if (typeof init?.body !== "string") {
            throw new Error("Expected serialized Discord text");
          }
          const body: unknown = JSON.parse(init.body);
          if (
            !body ||
            typeof body !== "object" ||
            !("content" in body) ||
            typeof body.content !== "string"
          ) {
            throw new Error("Expected Discord message content");
          }
          const messageId = init.method === "POST" ? String(++nextId) : id;
          visible.set(messageId, body.content);
          return Response.json({ id: messageId });
        },
      });
      let stream: ReturnType<typeof createRealDraft> | undefined;
      createDiscordDraftStream.mockImplementationOnce((params) => {
        stream = createRealDraft({ ...params, rest });
        return stream;
      });
      const first = "First completed answer. ".repeat(12).trim();
      const second = "Second completed answer. ".repeat(12).trim();
      const statusText = "Finish both requests";
      const media = mode === "progress" ? { mediaUrl: "https://example.test/report.txt" } : {};
      const send = async (params: unknown) => {
        if (
          !params ||
          typeof params !== "object" ||
          !("replies" in params) ||
          !Array.isArray(params.replies)
        ) {
          throw new Error("Expected Discord reply payloads");
        }
        const reply: unknown = params.replies[0];
        if (
          !reply ||
          typeof reply !== "object" ||
          !("text" in reply) ||
          typeof reply.text !== "string"
        ) {
          throw new Error("Expected Discord reply text");
        }
        if (mode === "progress" && reply.text === first) {
          expect(reply).toMatchObject(media);
        }
        if (reply.text === first && !delivered) {
          return { visibleReplySent: false };
        }
        await rest.post(Routes.channelMessages("c1"), { body: { content: reply.text } });
        return { visibleReplySent: true };
      };
      const previousSend = deliverDiscordReply.getMockImplementation();
      deliverDiscordReply.mockImplementation(send);
      onTestFinished(() => {
        deliverDiscordReply.mockReset();
        if (previousSend) {
          deliverDiscordReply.mockImplementation(previousSend);
        }
      });
      let originalId: string | undefined;
      mockDispatch(async (params) => {
        if (!stream) {
          throw new Error("Expected the real draft stream");
        }
        const dispatch = dispatchBufferedReplyForTest.mock.calls.at(-1)?.[0];
        if (!dispatch) {
          throw new Error("Expected the Discord dispatch owner");
        }
        expect(params?.replyOptions?.disableBlockStreaming).toBe(true);
        if (previewFirst) {
          if (mode === "progress") {
            await params?.replyOptions?.onPlanUpdate?.({
              phase: "update",
              steps: [{ step: statusText, status: "in_progress" }],
            });
          } else {
            await params?.replyOptions?.onPartialReply?.({ text: first });
          }
          await stream.flush();
          originalId = stream.messageId();
          expect(originalId).toBeDefined();
          if (mode === "progress") {
            expect(visible.get(originalId!)).toContain(statusText);
          } else {
            expect(visible.get(originalId!)).toBe(first);
          }
        }
        await dispatch.dispatcherOptions.deliver(
          { text: first, ...media },
          { kind: "block", completedReply: true },
        );
        await params?.replyOptions?.onAssistantMessageStart?.();
        await params?.replyOptions?.onPartialReply?.({ text: second });
        await stream.flush();
        if (mode === "progress") {
          expect(visible.get(originalId!)).toContain(statusText);
        } else {
          expect([...visible.values()].filter((text) => text === second)).toEqual([second]);
        }
        await sendFinal(params, { text: second });
      });
      await runDraft({
        ...createDirectMessageContextOverrides(),
        discordConfig:
          mode === "progress" ? {} : { streaming: { mode, block: { enabled: false } } },
      });
      if (originalId !== undefined) {
        expect(visible.has(originalId)).toBe(!delivered);
      }
      expect([...visible.values()]).toEqual([first, second]);
    },
  );
});

async function startToolProgress(params: DispatchInboundParams | undefined) {
  const tool = { name: "exec", toolCallId: "exec-1", phase: "start" as const };
  await params?.replyOptions?.onToolStart?.(tool);
  await params?.replyOptions?.onItemEvent?.(projectAgentToolActivity(tool));
}

async function runProgressScenario(
  progress: NonNullable<DiscordAccountConfig["streaming"]>["progress"],
) {
  await runDraft({ discordConfig: { streaming: { mode: "progress", progress } } });
}

describe("processDiscordMessage draft streaming progress", () => {
  it("moves progress and final delivery into a thread created from the source message", async () => {
    const draftStream = createMockDraftStreamForTest();
    mockDispatch(async (params) => {
      await params?.replyOptions?.onItemEvent?.({
        itemId: "preamble-1",
        kind: "preamble",
        progressText: "Investigating.",
      });
      await notifyDiscordActiveTurnThreadCreated({
        sessionKey: String(params?.ctx?.SessionKey),
        accountId: "default",
        sourceChannelId: "c1",
        sourceMessageId: "1001",
        threadId: "thread-1",
      });
      await params?.dispatcher.sendFinalReply({ text: "done" });
    });
    await runProgressScenario({ toolProgress: true });

    expect(draftStream.retarget).toHaveBeenCalledWith("thread-1");
    expect(deliverDiscordReply).toHaveBeenCalledWith(
      expect.objectContaining({ target: "channel:thread-1", replyToId: undefined }),
    );
  });

  it("keeps adopted-thread progress with terminal tool and timing receipts", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();
    mockDispatch(async (params) => {
      await startToolProgress(params);
      await params?.replyOptions?.onItemEvent?.({
        itemId: "tool:exec-1",
        toolCallId: "exec-1",
        kind: "tool",
        name: "exec",
        phase: "end",
        status: "completed",
        progressText: "Checked the pipeline.",
      });
      await elapseProgressDraftStartDelay();
      await notifyDiscordActiveTurnThreadCreated({
        sessionKey: String(params?.ctx?.SessionKey),
        accountId: "default",
        sourceChannelId: "c1",
        sourceMessageId: "1001",
        threadId: "thread-1",
      });
      expect(
        notifyDiscordActiveTurnThreadReplyDelivered({
          sessionKey: String(params?.ctx?.SessionKey),
          accountId: "default",
          threadId: "thread-1",
        }),
      ).toBe(true);
      return createNoQueuedDispatchResult();
    });
    await runProgressScenario({ toolProgress: true, label: "Investigating", commandText: "raw" });

    expect(draftStream.retarget).toHaveBeenCalledWith("thread-1");
    expect(draftStream.update).toHaveBeenLastCalledWith(
      "Investigating\n\n🛠️ Checked the pipeline.",
    );
    expect(draftStream.messageId()).toBeDefined();
    expect(deliverDiscordReply).not.toHaveBeenCalled();
  });

  it("re-arms progress collapse for a queued assistant turn", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();

    mockDispatch(async (params) => {
      await startToolProgress(params);
      await params?.replyOptions?.onItemEvent?.({ progressText: "first tool done" });
      await elapseProgressDraftStartDelay();
      await params?.dispatcher.sendFinalReply({ text: "first answer" });
      await params?.dispatcher.waitForIdle();
      expect(draftStream.messageId()).toBeUndefined();
      await params?.replyOptions?.onQueuedFollowupAdmitted?.();
      await params?.replyOptions?.onToolStart?.({ name: "read", phase: "start" });
      await params?.replyOptions?.onItemEvent?.({ progressText: "second tool done" });
      await elapseProgressDraftStartDelay();
      expect(draftStream.messageId()).toBeDefined();
      expect(draftStream.lastDeliveredText()).toContain("second tool done");
      expect(draftStream.lastDeliveredText()).not.toContain("first tool done");
      await params?.dispatcher.sendFinalReply({ text: "second answer" });
      await params?.dispatcher.waitForIdle();
      return { queuedFinal: true, counts: { final: 2, tool: 0, block: 0 } };
    });

    await runProgressScenario({ toolProgress: true, label: "Shelling" });

    expect(draftStream.messageId()).toBeUndefined();
    expect(getDeliveredFinalTexts()).toEqual(["first answer", "second answer"]);
  });

  it("cleans up a late queued turn's progress draft after settlement", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();
    let replyOptions: DispatchInboundParams["replyOptions"];

    mockDispatch(async (params) => {
      replyOptions = params?.replyOptions;
      return createNoQueuedDispatchResult();
    });

    await runDraft({
      discordConfig: {
        streaming: { mode: "progress", progress: { toolProgress: true, label: "Shelling" } },
      },
    });

    await replyOptions?.onQueuedFollowupAdmitted?.();
    await replyOptions?.onToolStart?.({ name: "view_image", phase: "start" });
    await replyOptions?.onItemEvent?.({ progressText: "viewing image" });
    await elapseProgressDraftStartDelay();
    expect(draftStream.messageId()).toBeDefined();

    await replyOptions?.onQueuedFollowupSettled?.();

    expect(draftStream.messageId()).toBeUndefined();
  });
});

describe("processDiscordMessage queued thread replies", () => {
  it.each([true, false])(
    "recognizes a thread answer when queued execution starts before dispatch returns: %s",
    async (startsBeforeReturn) => {
      let endQueuedRoute: (() => void) | void = undefined;
      mockDispatch(async (params) => {
        if (startsBeforeReturn) {
          endQueuedRoute = params?.replyOptions?.queuedDeliveryCorrelations?.at(-1)?.begin();
        }
        return createNoQueuedDispatchResult();
      });
      await runDraft({
        canonicalMessageId: "pluralkit-original",
        discordConfig: { streaming: { mode: "off" } },
      });
      const options = getLastDispatchReplyOptions();
      if (!startsBeforeReturn) {
        endQueuedRoute = options?.queuedDeliveryCorrelations?.at(-1)?.begin();
      }
      const sessionKey = String(firstDispatchParams().ctx?.SessionKey);
      const reply = (threadId = "thread-queued") =>
        notifyDiscordActiveTurnThreadReplyDelivered({ sessionKey, accountId: "default", threadId });
      try {
        expect(reply()).toBe(false);
        await notifyDiscordActiveTurnThreadCreated({
          sessionKey,
          accountId: "default",
          sourceChannelId: "c1",
          sourceMessageId: "1001",
          threadId: "thread-queued",
        });
        expect(reply("unrelated-thread")).toBe(false);
        expect(reply()).toBe(true);
      } finally {
        endQueuedRoute?.();
      }
      expect(reply()).toBe(false);
    },
  );
});

describe("processDiscordMessage draft streaming reasoning", () => {
  it("shows the newest reasoning after a tool even when the first summary fills a line", async () => {
    const elapse = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();
    const first = "Checking the config before comparing the two installed versions.";
    mockDispatch(async (params) => {
      const snapshot = (text: string) =>
        params?.replyOptions?.onReasoningStream?.({ text, isReasoningSnapshot: true });
      await snapshot(first);
      await startPreparedTool(params);
      await snapshot(`${first}\n\nComparing the versions`);
      await elapse();
      return createNoQueuedDispatchResult();
    });
    await runProgressScenario({ toolProgress: true, maxLineChars: 40 });
    expect(draftStream.update.mock.calls.at(-1)?.[0]).toMatch(
      /🧠 _Checking the config[^\n]*\n🛠️ [^\n]+\n🧠 _Comparing the versions_/u,
    );
  });

  it("hides gated reasoning and replaces public reasoning snapshots", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();

    mockDispatch(async (params) => {
      await startPreparedTool(params);
      await params?.replyOptions?.onReasoningStream?.({
        text: "Private planning",
        requiresReasoningProgressOptIn: true,
      });
      await params?.replyOptions?.onItemEvent?.({ progressText: "done" });
      await elapseProgressDraftStartDelay();
      expect(draftStream.update).toHaveBeenCalledWith("Clawing...\n\n🛠️ Exec: running\n• done", {
        complete: true,
      });
      await params?.replyOptions?.onReasoningStream?.({
        text: "Checking ",
        isReasoningSnapshot: true,
      });
      await params?.replyOptions?.onReasoningStream?.({
        text: "Reading \n\nChecking ",
        isReasoningSnapshot: true,
      });
      await elapseProgressDraftStartDelay();
      return createNoQueuedDispatchResult();
    });
    await runProgressScenario({ toolProgress: true, label: "Clawing..." });

    expect(draftStream.update.mock.calls.at(-1)?.[0]).toContain("_Reading Checking_");
    const updates = draftStream.update.mock.calls.map((call) => call[0]);
    expect(updates.join("\n")).not.toContain("_Checking Reading");
    expect(updates.join("\n")).not.toContain("Private planning");
  });
});

describe("Discord durable commentary delivery", () => {
  it("yields quiet progress to durable commentary without exposing ordinary progress blocks", async () => {
    const elapseProgressDraftStartDelay = useProgressDraftStartDelay();
    const draftStream = createMockDraftStreamForTest();
    mockDispatch(async (params) => {
      expect(params?.replyOptions?.progressRequiresReply).toBe(true);
      expect(params?.replyOptions?.commentaryPayloadsEnabled).toBe(true);
      await params?.replyOptions?.onVerboseProgressVisibilityAsync?.(async () => true);
      expect(params?.replyOptions?.shouldDeliverCommentaryPayloads?.()).toBe(true);
      await params?.replyOptions?.onItemEvent?.({
        itemId: "durable-commentary",
        kind: "preamble",
        phase: "end",
        progressText: "Checking the source before asking.",
      });
      await params?.replyOptions?.onNarrationUpdate?.({
        text: "Narration belongs to the verbose owner.",
      });
      await startToolProgress(params);
      await elapseProgressDraftStartDelay();
      await params?.dispatcher.sendBlockReply({ text: "ordinary interim text" });
      await params?.dispatcher.sendBlockReply({
        text: "Checking the source before asking.",
        isCommentary: true,
      });
      await params?.dispatcher.sendFinalReply({ text: "done" });
      return { queuedFinal: true, counts: { final: 1, tool: 0, block: 1 } };
    });
    await runProgressScenario({ toolProgress: false, label: false, commentary: true });

    expect(deliverDiscordReply).toHaveBeenCalledTimes(2);
    expect(deliverDiscordReply).toHaveBeenCalledWith(
      expect.objectContaining({
        replies: [{ text: "Checking the source before asking.", isCommentary: true }],
      }),
    );
    expectFreshFinalText("done");
    expect(draftStream.update).not.toHaveBeenCalled();
  });
});
