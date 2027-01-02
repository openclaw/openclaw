import * as concurrency from "openclaw/plugin-sdk/concurrency-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import * as replyPayload from "openclaw/plugin-sdk/reply-payload";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchWithContext as dispatch,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  mockDefaultSessionEntry,
  recordSessionMetaFromInbound,
} from "./bot-message-dispatch.test-harness.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  peekTopicName,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    ctxPayload: { ...createContext().ctxPayload, RawBody, ThreadLabel, ...extra },
  });
const replyWith = (text: string) =>
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
    await dispatcherOptions.deliver({ text }, { kind: "final" });
    return { queuedFinal: true };
  });

describeTelegramDispatch("DM topic label recovery", () => {
  let joinTopicLabels: () => Promise<void>;
  let step: <T>(start: () => Promise<T>) => Promise<T>;
  const started: Promise<unknown>[] = [];
  const dispatchWithContext = (params: Parameters<typeof dispatch>[0]) =>
    step(() => dispatch(params));
  const seedTopic = (scope: string) =>
    step(() => updateTopicName(123, 777, { name: "New Thread", nameIsImplicit: true }, scope));
  const readTitle = async (scope: string) =>
    (await step(() => peekTopicName(123, 777, scope)))?.name;
  const settleTopicLabels = () => step(joinTopicLabels);
  let releaseBlockedLabel: (() => void) | undefined;
  const holdLabelWork = <T>(value: T) => {
    const { promise, resolve } = Promise.withResolvers<T>();
    releaseBlockedLabel = () => resolve(value);
    return { promise, release: releaseBlockedLabel };
  };
  beforeEach(({ signal }) => {
    step = async (start) => {
      signal.throwIfAborted();
      const pending = start();
      started.push(pending);
      const value = await pending;
      signal.throwIfAborted();
      return value;
    };
    const work = vi.spyOn(concurrency, "runInDetachedAsyncContext");
    joinTopicLabels = async () => {
      await Promise.all(work.mock.results.map((result) => result.value));
    };
  });
  afterEach(async () => {
    try {
      releaseBlockedLabel?.();
      await Promise.allSettled(started);
      await joinTopicLabels();
    } finally {
      started.length = 0;
      releaseBlockedLabel = undefined;
      vi.restoreAllMocks();
    }
  });
  const http = useTelegramHttpFixture();
  it.each([
    ["", "Plan the launch", "Plan the launch"],
    ["Review this plan", "Plan the launch", "Review this plan"],
    ["", undefined, undefined],
  ])(
    "names a media topic from caption %j or prepared content %j",
    async (caption, source, expected) => {
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      const context = topicContext(caption, "New Thread", "default", {
        BodyForAgent: "<media:audio>",
        Body: "[history] /private/path",
        media: [{ kind: "audio", path: "/private/path" }],
      });
      generateTopicLabel.mockResolvedValueOnce("Launch plan");
      const titles = resolveGlobalSingleton(
        Symbol.for("openclaw.inboundMediaTitles"),
        () => new WeakMap<object, (source: string) => void>(),
      );
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
        async ({ dispatcherOptions, replyOptions }) => {
          expect(generateTopicLabel).not.toHaveBeenCalled();
          expect(replyOptions).not.toHaveProperty("onMediaTitleSource");
          if (source) {
            titles.get(context.ctxPayload)?.(source);
          }
          await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
          return { queuedFinal: true };
        },
      );
      await dispatchWithContext({ context, bot, streamMode: "off" });
      expect(titles.has(context.ctxPayload)).toBe(false);
      await settleTopicLabels();
      if (expected) {
        expect(generateTopicLabel).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ userMessage: expected }),
        );
        expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Launch plan" });
      } else {
        expect(generateTopicLabel).not.toHaveBeenCalled();
        expect(edit).not.toHaveBeenCalled();
      }
    },
  );
  it("names from the first task after a greeting and model selection, outside the closed turn scope", async () => {
    replyWith("Done");
    generateTopicLabel.mockResolvedValueOnce('"no_topic".');
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("hello there!", "New Thread"),
      bot,
      streamMode: "off",
    });
    await settleTopicLabels();
    expect(generateTopicLabel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        userMessage: "hello there!",
        prompt: expect.stringContaining("NO_TOPIC"),
      }),
    );
    expect(edit).not.toHaveBeenCalled();
    generateTopicLabel.mockClear();
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    const command = topicContext("/model acp-antigravity/test-model", "New Thread", "default", {
      CommandSource: "text",
    });
    await dispatchWithContext({ context: command, bot, streamMode: "off" });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    mockDefaultSessionEntry({
      sessionId: "s1",
      lifecycleRevision: "first-task",
      systemSent: true,
      providerOverride: "acp-antigravity",
      modelOverride: "test-model",
    });
    const turn = new concurrency.AsyncWorkScope();
    const finishLabel = holdLabelWork(undefined);
    generateTopicLabel.mockImplementationOnce(async () => {
      await finishLabel.promise;
      concurrency.getAsyncWorkSignal()?.throwIfAborted();
      return "Invoice review";
    });
    const real = topicContext("/tmp/report.csv summarize", "New Thread");
    try {
      await turn.track(() => dispatchWithContext({ context: real, bot, streamMode: "off" }));
      await turn.drain();
      expect(edit).not.toHaveBeenCalled();
    } finally {
      finishLabel.release();
    }
    await settleTopicLabels();
    expect(generateTopicLabel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userMessage: "/tmp/report.csv summarize" }),
    );
    expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
    expect(recordSessionMetaFromInbound).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        expectedOccurrence: { sessionId: "s1", lifecycleRevision: "first-task" },
        ctx: expect.objectContaining({ ThreadLabel: "Invoice review" }),
      }),
    );
  });
  it.each(["before", "after"])("does not adopt a reset %s reply delivery", async (when) => {
    vi.spyOn(replyPayload, "hasReplyPayloadFinalDeliveryCapture").mockReturnValue(true);
    mockDefaultSessionEntry({ sessionId: "same", lifecycleRevision: "invoice" });
    const context = topicContext("Review an invoice", "New Thread");
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      if (when === "before") {
        mockDefaultSessionEntry({ sessionId: "same", lifecycleRevision: "reset" });
      }
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      if (when === "after") {
        mockDefaultSessionEntry({ sessionId: "same", lifecycleRevision: "reset" });
      }
      return { queuedFinal: true };
    });
    await dispatchWithContext({ context, bot, streamMode: "off" });
    await settleTopicLabels();
    expect(log).toHaveBeenCalledWith("auto-topic-label: session changed, skipping rename");
    expect(edit).not.toHaveBeenCalled();
    expect(recordSessionMetaFromInbound).not.toHaveBeenCalled();
    expect(context.turn.recordInboundSession).toHaveBeenCalledTimes(1);
  });
  it("serializes overlapping automatic edits and mirrors only the accepted title", async () => {
    mockDefaultSessionEntry();
    replyWith("Done");
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const first = topicContext("Review an invoice", "New Thread");
    const second = topicContext("Check payment terms", "New Thread");
    const scope = resolveTelegramDirectTopicNameCacheScope(first.turn.storePath, "default");
    await seedTopic(scope);
    generateTopicLabel
      .mockResolvedValueOnce("Invoice review")
      .mockResolvedValueOnce("Payment terms");
    const editStarted = Promise.withResolvers<void>();
    const finishEdit = holdLabelWork(undefined);
    let nativeTitle = "New Thread";
    const edit = vi
      .spyOn(bot.api, "editForumTopic")
      .mockImplementation(async (_chat, _thread, fields) => {
        nativeTitle = fields?.name ?? nativeTitle;
        editStarted.resolve();
        await finishEdit.promise;
        return true as const;
      });
    try {
      await dispatchWithContext({ context: first, bot, streamMode: "off" });
      await Promise.race([editStarted.promise, settleTopicLabels()]);
      expect(edit).toHaveBeenCalledTimes(1);
      await dispatchWithContext({ context: second, bot, streamMode: "off" });
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    } finally {
      finishEdit.release();
    }
    await settleTopicLabels();
    expect(log).toHaveBeenCalledWith("auto-topic-label: topic name changed, skipping rename");
    expect(edit).toHaveBeenCalledTimes(1);
    expect(nativeTitle).toBe("Invoice review");
    expect(await readTitle(scope)).toBe(nativeTitle);
    expect(recordSessionMetaFromInbound).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ctx: expect.objectContaining({ ThreadLabel: nativeTitle }) }),
    );
    expect(second.turn.recordInboundSession).toHaveBeenCalledTimes(1);
  });
  it.each(["manual label", "session replacement during edit"])(
    "drops a delayed topic label on %s",
    async (change) => {
      replyWith("Done");
      mockDefaultSessionEntry({ sessionId: "original" });
      const pending = holdLabelWork("Invoice review");
      generateTopicLabel.mockReturnValueOnce(pending.promise);
      const log = vi.spyOn(runtimeEnv, "logVerbose");
      const bot = createBot();
      let nativeTitle = "New Thread";
      const edit = vi
        .spyOn(bot.api, "editForumTopic")
        .mockImplementationOnce(async (_chat, _thread, fields) => {
          nativeTitle = fields?.name ?? nativeTitle;
          mockDefaultSessionEntry({ sessionId: "replacement" });
          return true as const;
        });
      const context = topicContext("Review an invoice", "New Thread");
      const scope = resolveTelegramDirectTopicNameCacheScope(context.turn.storePath, "default");
      await seedTopic(scope);
      try {
        await dispatchWithContext({ context, bot, streamMode: "off" });
        if (change === "manual label") {
          mockDefaultSessionEntry({ sessionId: "original", label: "Personal" });
        }
      } finally {
        pending.release();
      }
      await settleTopicLabels();
      expect(log).toHaveBeenCalledWith("auto-topic-label: session changed, skipping rename");
      expect(edit).toHaveBeenCalledTimes(change === "manual label" ? 0 : 1);
      expect(nativeTitle).toBe(change === "manual label" ? "New Thread" : "Invoice review");
      expect(await readTitle(scope)).toBe(nativeTitle);
      expect(recordSessionMetaFromInbound).not.toHaveBeenCalled();
      expect(context.turn.recordInboundSession).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ctx: expect.objectContaining({ ThreadLabel: "New Thread" }) }),
      );
    },
  );
  it.each(["Fix NO_TOPIC parser", "NO_TOPIC migration", "#NO_TOPIC"])(
    "keeps a real title mentioning the sentinel: %s",
    async (name) => {
      replyWith("Done");
      generateTopicLabel.mockResolvedValueOnce(name);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchWithContext({
        context: topicContext(name, "New Thread"),
        bot,
        streamMode: "off",
      });
      await settleTopicLabels();
      expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name });
    },
  );
  it("preserves an explicit topic-edit after failed labeling without a service-message echo", async () => {
    const cfg = {
      ...http.cfg,
      channels: {
        telegram: {
          ...http.cfg.channels.telegram,
          accounts: { alerts: { botToken: "654321:topic-recovery-fixture" } },
          actions: { editForumTopic: true },
        },
      },
    };
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "alerts",
    );
    await seedTopic(scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const context = () => topicContext("Review an invoice", "New Thread", "alerts");
    replyWith("Invoice details");
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await settleTopicLabels();
    expect(generateTopicLabel).toHaveBeenCalledTimes(1);
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    const skipLog = vi.spyOn(runtimeEnv, "logVerbose");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ dispatcherOptions }) => {
        const { handleTelegramAction } = await import("./action-runtime.js");
        await handleTelegramAction(
          {
            action: "topic-edit",
            chatId: "123",
            threadId: 777,
            name: "Manual invoice title",
            accountId: "alerts",
          },
          cfg,
        );
        await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await settleTopicLabels();
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(skipLog).toHaveBeenCalledWith("auto-topic-label: topic name changed, skipping rename");
    expect(http.requests).toEqual([
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
      },
    ]);
    expect(await readTitle(scope)).toBe("Manual invoice title");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(["empty", "model error", "Telegram error"])(
    "retries after %s even when the reply has already completed",
    async (failure) => {
      replyWith("Invoice details");
      generateTopicLabel.mockImplementationOnce(async () => {
        if (failure === "model error") {
          throw new Error("model unavailable");
        }
        return failure === "empty" ? null : "Invoice review";
      });
      generateTopicLabel.mockResolvedValue("Invoice review");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      if (failure === "Telegram error") {
        edit.mockRejectedValueOnce(new Error("edit unavailable"));
      }
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await seedTopic(scope);
      const context = () => topicContext("Review an invoice", "New Thread");
      await dispatchWithContext({ context: context(), bot, streamMode: "off" });
      await settleTopicLabels();
      expect(generateTopicLabel).toHaveBeenCalledTimes(1);
      if (failure === "Telegram error") {
        expect(edit).toHaveBeenCalledTimes(1);
      }
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      await dispatchWithContext({ context: context(), bot, streamMode: "off" });
      await settleTopicLabels();
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(await readTitle(scope)).toBe("Invoice review");
      const context2 = topicContext("Check the total", "Invoice review");
      await dispatchWithContext({ context: context2, bot, streamMode: "off" });
      await settleTopicLabels();
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
    },
  );
});
