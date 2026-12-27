import {
  AsyncWorkScope,
  createDeferred,
  getAsyncWorkSignal,
} from "openclaw/plugin-sdk/concurrency-runtime";
import { withinTest } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchAndDrainNaming,
  dispatchWithContext,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  getTopicName,
  getTopicLabelMetadata,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    ctxPayload: { ...createContext().ctxPayload, RawBody, ThreadLabel, ...extra },
  });

describeTelegramDispatch("DM topic label recovery", () => {
  afterEach(() => vi.restoreAllMocks());
  const http = useTelegramHttpFixture();
  it("names from the first real message after a command, outside the closed turn scope", async ({
    signal,
  }) => {
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockImplementation(async () => {
      await new Promise(setImmediate);
      getAsyncWorkSignal()?.throwIfAborted();
      return "Invoice review";
    });
    const named = createDeferred();
    const cache = await import("./topic-name-cache.js");
    const persistName = cache.updateTopicNameIfRevision;
    vi.spyOn(cache, "updateTopicNameIfRevision").mockImplementation(async (...args) => {
      const result = await persistName(...args);
      if (args[2].name === "Invoice review") {
        named.resolve();
      }
      return result;
    });
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const command = topicContext("/model", "New Thread", "default", { CommandSource: "text" });
    await dispatchWithContext({ context: command, bot, streamMode: "off" });
    expect(generateTopicLabel).not.toHaveBeenCalled();
    const turn = new AsyncWorkScope();
    const real = topicContext("/tmp/report.csv summarize", "New Thread");
    await turn.track(() => dispatchWithContext({ context: real, bot, streamMode: "off" }));
    await turn.drain();
    await withinTest(named.promise, signal);
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
  });

  beforeEach(async () => {
    const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
      "openclaw/plugin-sdk/session-store-runtime",
    );
    const base = createContext();
    await sdk.prepareSessionEntryPatch({
      agentId: "default",
      storePath: base.turn.storePath,
      sessionKey: base.ctxPayload.SessionKey!,
      fallbackEntry: { sessionId: "s1", updatedAt: 1 },
      prepare: () => ({ sessionId: "s1" }),
      authority: { kind: "host", assertCurrent() {} },
      requireWriteSuccess: true,
    });
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: false });
  });

  it("retries a placeholder echo on the next real task without editing the first one", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    generateTopicLabel.mockResolvedValueOnce("New Thread").mockResolvedValueOnce("Invoice review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const send = (id: string) =>
      dispatchAndDrainNaming(
        {
          context: topicContext("Review the invoice", "New Thread", "default", { MessageSid: id }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
    await send("1");
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect((await getTopicLabelMetadata(123, 777, scope))?.labelState).toBeUndefined();
    await send("2");
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
    expect(await getTopicName(123, 777, scope)).toBe("Invoice review");
  });
  it("keeps the explicit New Chat name through reassessment and the next task", async () => {
    const base = createContext();
    const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "default");
    await updateTopicName(123, 777, { name: "New Chat", isNameExplicit: true }, scope);
    const initial = await getTopicLabelMetadata(123, 777, scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockResolvedValueOnce("New Chat").mockResolvedValue("Unwanted title");
    const send = (id: number) =>
      dispatchAndDrainNaming(
        {
          context: topicContext("Review invoice " + id, "New Chat", "default", {
            MessageSid: String(id),
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
    for (let id = 1; id <= 7; id++) {
      await send(id);
    }
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    await expect(getTopicLabelMetadata(123, 777, scope)).resolves.toMatchObject({
      name: "New Chat",
      isNameExplicit: true,
      nameRevision: initial?.nameRevision,
      labelState: { remainingMessages: 0 },
    });
    await send(8);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicName(123, 777, scope)).toBe("New Chat");
  });

  it.each(["Manual invoice title", "New Chat", "New Thread"])(
    "preserves an explicit topic edit made while naming is in flight (%s)",
    async (name) => {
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
      const base = createContext();
      const scope = resolveTelegramDirectTopicNameCacheScope(base.turn.storePath, "alerts");
      await updateTopicName(123, 777, { name: "New Thread" }, scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
        return { queuedFinal: true };
      });
      let finishLabel!: (name: string) => void;
      generateTopicLabel.mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            finishLabel = resolve;
          }),
      );
      await dispatchWithContext({
        context: createContext({
          accountId: "alerts",
          ctxPayload: {
            ...base.ctxPayload,
            RawBody: "Review an invoice",
            ThreadLabel: "New Thread",
            MessageSid: "1",
          },
        }),
        cfg,
        bot,
        streamMode: "off",
      });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledOnce());
      const { handleTelegramAction } = await import("./action-runtime.js");
      await handleTelegramAction(
        {
          action: "topic-edit",
          chatId: "123",
          threadId: 777,
          name,
          accountId: "alerts",
        },
        cfg,
      );
      finishLabel("Outdated title");
      await vi.waitFor(() => expect(generateTopicLabel).toHaveResolved());
      // Allow the detached continuation to run its metadata check after inference settles.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(http.requests).toEqual([
        {
          method: "editForumTopic",
          fields: { chat_id: "123", message_thread_id: 777, name },
        },
      ]);
      expect(await getTopicName(123, 777, scope)).toBe(name);
      expect(edit).not.toHaveBeenCalled();
    },
  );

  it("keeps a topic edited during the reply after earlier labeling failed", async ({ signal }) => {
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
    await updateTopicName(123, 777, { name: "New Thread" }, scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const context = () => topicContext("Review an invoice", "New Thread", "alerts");
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
      await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
      return { queuedFinal: true };
    });
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(1));
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    const started = createDeferred();
    const release = createDeferred<string>();
    const staleRead = createDeferred();
    const cache = await import("./topic-name-cache.js");
    const readMetadata = cache.getTopicLabelMetadata;
    let released = false;
    vi.spyOn(cache, "getTopicLabelMetadata").mockImplementation(async (...args) => {
      const result = await readMetadata(...args);
      if (released) {
        staleRead.resolve();
      }
      return result;
    });
    generateTopicLabel.mockImplementationOnce(async () => {
      started.resolve();
      return await release.promise;
    });
    dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ dispatcherOptions }) => {
        await withinTest(started.promise, signal);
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
        released = true;
        release.resolve("Outdated title");
        await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    try {
      await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
      await withinTest(staleRead.promise, signal);
    } finally {
      release.resolve("Outdated title");
    }
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(http.requests).toEqual([
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
      },
    ]);
    expect(await getTopicName(123, 777, scope)).toBe("Manual invoice title");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(["empty", "model error", "Telegram error"])(
    "retries after %s even when the reply has already completed",
    async (failure) => {
      dispatchReplyWithBufferedBlockDispatcher.mockImplementation(async ({ dispatcherOptions }) => {
        await dispatcherOptions.deliver({ text: "Invoice details" }, { kind: "final" });
        return { queuedFinal: true };
      });
      const generate = generateTopicLabel;
      generate.mockImplementationOnce(async () => {
        if (failure === "model error") {
          throw new Error("model unavailable");
        }
        return failure === "empty" ? null : "Invoice review";
      });
      generate.mockResolvedValue("Invoice review");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      if (failure === "Telegram error") {
        edit.mockRejectedValueOnce(new Error("edit unavailable"));
      }
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "Auto preview...", isNameImplicit: true }, scope);
      let messageId = 0;
      const context = () =>
        createContext({
          accountId: "default",
          ctxPayload: {
            ...createContext().ctxPayload,
            RawBody: "Review an invoice",
            ThreadLabel: "Auto preview...",
            MessageSid: String(++messageId),
          },
        });
      await dispatchAndDrainNaming(
        { context: context(), bot, streamMode: "off" },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(1);
      expect(edit).toHaveBeenCalledTimes(failure === "Telegram error" ? 1 : 0);
      if (failure === "Telegram error") {
        expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
      }
      expect((await getTopicLabelMetadata(123, 777, scope))?.isNameImplicit).toBe(true);
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      await dispatchAndDrainNaming(
        { context: context(), bot, streamMode: "off" },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenCalledTimes(failure === "Telegram error" ? 2 : 1);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
      expect(await getTopicName(123, 777, scope)).toBe("Invoice review");
      expect((await getTopicLabelMetadata(123, 777, scope))?.isNameImplicit).toBeUndefined();
      await dispatchAndDrainNaming(
        {
          context: createContext({
            accountId: "default",
            ctxPayload: {
              ...createContext().ctxPayload,
              RawBody: "Check the total",
              ThreadLabel: "Invoice review",
            },
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
      const sdk = await vi.importActual<typeof import("openclaw/plugin-sdk/session-store-runtime")>(
        "openclaw/plugin-sdk/session-store-runtime",
      );
      const base = createContext();
      await sdk.prepareSessionEntryPatch({
        agentId: "default",
        storePath: base.turn.storePath,
        sessionKey: base.ctxPayload.SessionKey!,
        prepare: () => ({
          sessionId: "s2",
          topicName: "Invoice review",
          displayName: "Invoice review",
        }),
        authority: { kind: "host", assertCurrent() {} },
        requireWriteSuccess: true,
      });
      mockDefaultSessionEntry({
        sessionId: "s2",
        systemSent: true,
        topicName: "Invoice review",
        displayName: "Invoice review",
      });
      await dispatchAndDrainNaming(
        {
          context: createContext({
            accountId: "default",
            ctxPayload: {
              ...base.ctxPayload,
              RawBody: "Continue invoice",
              ThreadLabel: "Invoice review",
              MessageSid: "4",
            },
          }),
          bot,
          streamMode: "off",
        },
        { requireEnqueued: true },
      );
      expect(generate).toHaveBeenCalledTimes(3);
      expect(generate.mock.calls[2]?.[0].prompt).toContain("Invoice review");
    },
  );
});
