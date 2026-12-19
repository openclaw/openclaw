import { createHash } from "node:crypto";
import { AsyncWorkScope, getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import { KeyedAsyncQueue } from "openclaw/plugin-sdk/keyed-async-queue";
import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import * as skillRuntime from "openclaw/plugin-sdk/skill-commands-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createBot,
  createContext,
  describeTelegramDispatch,
  dispatchWithContext,
  dispatchReplyWithBufferedBlockDispatcher,
  generateTopicLabel,
  loadSessionStore,
  mockDefaultSessionEntry,
} from "./bot-message-dispatch.test-harness.js";
import { getTelegramRuntime } from "./runtime.js";
import { useTelegramHttpFixture } from "./send.telegram-http.test-support.js";
import {
  getTopicLabelMetadata,
  getTopicName,
  recordTopicCreation,
  resolveTelegramDirectTopicNameCacheScope,
  updateTopicName,
} from "./topic-name-cache.js";

const topicContext = (RawBody: string, ThreadLabel: string, accountId = "default", extra = {}) =>
  createContext({
    accountId,
    ctxPayload: { ...createContext().ctxPayload, RawBody, ThreadLabel, ...extra },
  });
const replyWith = (text: string) =>
  dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
    async ({ ctx, dispatcherOptions, replyOptions }) => {
      replyOptions?.onApprovedChannelInput?.({
        sessionKey: ctx.SessionKey!,
        sessionId: "s1",
        text: ctx.RawBody ?? "",
      });
      await dispatcherOptions.deliver({ text }, { kind: "final" });
      return { queuedFinal: true };
    },
  );

async function seedLegacyUnnamedTopic(scope: string) {
  const namespace = `telegram.topic-name-cache.${createHash("sha256").update(scope).digest("hex").slice(0, 16)}`;
  const store = getTelegramRuntime().state.openKeyedStore<{ name: string; updatedAt: number }>({
    namespace,
    maxEntries: 2048,
  });
  await store.register("123:777", { name: "New Thread", updatedAt: 1 });
}

function captureTopicLabelJobs(scope: string) {
  const enqueue = vi.spyOn(KeyedAsyncQueue.prototype, "enqueue");
  const key = JSON.stringify([scope, 123, 777]);
  return async (index: number) => {
    const jobs = enqueue.mock.results.filter((_, i) => enqueue.mock.calls[i]?.[0] === key);
    expect(jobs).toHaveLength(index + 1);
    const job = jobs[index];
    expect(job?.type).toBe("return");
    await job?.value;
  };
}

describeTelegramDispatch("DM topic label recovery", () => {
  beforeEach(() => {
    mockDefaultSessionEntry();
    vi.spyOn(skillRuntime, "prepareSkillCommandsForWorkspace").mockResolvedValue([]);
  });
  afterEach(() => vi.restoreAllMocks());
  const http = useTelegramHttpFixture();
  it("names from the first real message after a command, outside the closed turn scope", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    replyWith("Done");
    let releaseInference!: () => void;
    const inferenceGate = new Promise<void>((resolve) => {
      releaseInference = resolve;
    });
    generateTopicLabel.mockImplementation(async () => {
      await inferenceGate;
      getAsyncWorkSignal()?.throwIfAborted();
      return "Invoice review";
    });
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const command = topicContext("/model", "New Thread", "default", { CommandSource: "text" });
    await dispatchWithContext({ context: command, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    const turn = new AsyncWorkScope();
    const real = topicContext("/tmp/report.csv summarize", "New Thread");
    try {
      await turn.track(() => dispatchWithContext({ context: real, bot, streamMode: "off" }));
      await turn.drain();
    } finally {
      releaseInference();
    }
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(generateTopicLabel).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "/tmp/report.csv summarize" }),
    );
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" });
    expect(await getTopicName(123, 777, scope)).toBe("Invoice review");
  });
  it("uses unclassified slash-prefixed tasks for the opener and refinement", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const identity = { sessionId: "s1", lifecycleRevision: "r1", displayName: "New Thread" };
    mockDefaultSessionEntry({ ...identity, topicName: "New Thread" });
    replyWith("Done");
    generateTopicLabel
      .mockResolvedValueOnce("Invoice review")
      .mockResolvedValueOnce("Invoice details");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const send = async (text: string, id: number, commandSource?: "text" | "native") => {
      const name = id === 1 ? "New Thread" : "Invoice review";
      const context = topicContext(text, name, "default", {
        MessageSid: String(id),
        ...(commandSource ? { CommandSource: commandSource } : {}),
      });
      vi.mocked(context.turn.recordInboundSession).mockImplementation(async (params) => {
        if (params.expectedTitle) {
          mockDefaultSessionEntry({ ...identity, topicName: params.ctx.ThreadLabel });
        }
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(id - 1);
    };

    await send("/report.csv summarize", 1);
    expect(generateTopicLabel).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "/report.csv summarize" }),
    );
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement?.remainingMessages).toBe(6);
    await send("/report.csv reconcile", 2);
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toMatchObject({
      remainingMessages: 5,
      approvedTasks: ["/report.csv reconcile"],
    });
    expect(skillRuntime.prepareSkillCommandsForWorkspace).not.toHaveBeenCalled();
    await send("/model", 3, "text");
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement?.remainingMessages).toBe(5);
    for (let id = 4; id <= 8; id++) {
      await send(`Task ${id}`, id);
    }
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(generateTopicLabel).toHaveBeenLastCalledWith(
      expect.objectContaining({ userMessage: expect.stringContaining("/report.csv reconcile") }),
    );
    expect(edit).toHaveBeenNthCalledWith(1, 123, 777, { name: "Invoice review" });
    expect(edit).toHaveBeenNthCalledWith(2, 123, 777, { name: "Invoice details" });
  });
  it("uses an approved captionless media seed for an implicit DM topic", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ ctx, dispatcherOptions, replyOptions }) => {
        const approved = [{ kind: "image" as const }, { kind: "image" as const }];
        expect(replyOptions?.formatApprovedChannelMedia).toBeDefined();
        replyOptions?.onApprovedChannelInput?.({
          sessionKey: ctx.SessionKey!,
          sessionId: "s1",
          text: replyOptions!.formatApprovedChannelMedia!(approved),
        });
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    generateTopicLabel.mockResolvedValue("Photo review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context: topicContext("", "New Thread"), bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledWith(
      expect.objectContaining({ userMessage: "<media:image> (2 images)" }),
    );
    expect(edit).toHaveBeenCalledWith(123, 777, { name: "Photo review" });
    expect(await getTopicName(123, 777, scope)).toBe("Photo review");
  });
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
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    const context = () => topicContext("Review an invoice", "New Thread", "alerts");
    replyWith("Invoice details");
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledTimes(1);
    expect(await getTopicName(123, 777, scope)).toBe("New Thread");
    mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
    dispatchReplyWithBufferedBlockDispatcher.mockImplementationOnce(
      async ({ ctx, dispatcherOptions, replyOptions }) => {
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
        replyOptions?.onApprovedChannelInput?.({
          sessionKey: ctx.SessionKey!,
          sessionId: "s1",
          text: ctx.RawBody ?? "",
        });
        await dispatcherOptions.deliver({ text: "Renamed the topic" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    await dispatchWithContext({ context: context(), cfg, bot, streamMode: "off" });
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledTimes(1);
    expect(http.requests).toEqual([
      {
        method: "editForumTopic",
        fields: { chat_id: "123", message_thread_id: 777, name: "Manual invoice title" },
      },
    ]);
    expect(await getTopicName(123, 777, scope)).toBe("Manual invoice title");
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "recovers a persisted legacy unnamed topic without starting refinement (stored topicName: %s)",
    async (hasTopicName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await seedLegacyUnnamedTopic(scope);
      const entry = {
        sessionId: "s1",
        systemSent: true,
        lifecycleRevision: "r1",
        displayName: "New Thread",
        ...(hasTopicName ? { topicName: "New Thread" } : {}),
      };
      mockDefaultSessionEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
      const waitForJob = captureTopicLabelJobs(scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchWithContext({
        context: topicContext("First retry", "New Thread"),
        bot,
        streamMode: "off",
      });
      await waitForJob(0);
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        legacyUnnamed: true,
        nameRevision: 0,
      });
      await recordTopicCreation(
        123,
        777,
        { name: "New Thread", isNameImplicit: true, creatorUserId: 7 },
        scope,
      );
      expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
        legacyUnnamed: true,
        isNameImplicit: undefined,
      });
      const next = topicContext("Second retry", "New Thread");
      await dispatchWithContext({ context: next, bot, streamMode: "off" });
      await waitForJob(1);
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
      expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
        name: "Invoice review",
        nameRevision: 1,
        isNameImplicit: undefined,
      });
      expect(vi.mocked(next.turn.recordInboundSession)).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedTitle: expect.objectContaining({ sessionId: "s1", lifecycleRevision: "r1" }),
          ctx: expect.objectContaining({ ThreadLabel: "Invoice review" }),
        }),
      );
      mockDefaultSessionEntry({ ...entry, topicName: "Invoice review" });
      await dispatchWithContext({
        context: topicContext("Later task", "Invoice review"),
        bot,
        streamMode: "off",
      });
      await waitForJob(2);
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
    },
  );

  it("recovers a stored New Thread after its cache row is absent without refinement", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
    const entry = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      systemSent: true,
      topicName: "New Thread",
      displayName: "New Thread",
    };
    mockDefaultSessionEntry(entry);
    replyWith("Done");
    generateTopicLabel.mockResolvedValueOnce(null).mockResolvedValue("Invoice review");
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("First task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
    const next = topicContext("Second task", "New Thread");
    await dispatchWithContext({ context: next, bot, streamMode: "off" });
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledExactlyOnceWith(123, 777, { name: "Invoice review" });
    expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
      name: "Invoice review",
      nameRevision: 1,
      isNameImplicit: undefined,
    });
    expect(vi.mocked(next.turn.recordInboundSession)).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedTitle: expect.objectContaining({ sessionId: "s1", lifecycleRevision: "r1" }),
        ctx: expect.objectContaining({ ThreadLabel: "Invoice review" }),
      }),
    );
    mockDefaultSessionEntry({ ...entry, topicName: "Invoice review" });
    await dispatchWithContext({
      context: topicContext("Later task", "Invoice review"),
      bot,
      streamMode: "off",
    });
    await waitForJob(2);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
  });

  it.each(["New Thread", "Manual Telegram title"])(
    "preserves an observed %s while recovering an absent cache row",
    async (manualName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      expect(await getTopicLabelMetadata(123, 777, scope)).toBeUndefined();
      mockDefaultSessionEntry({
        sessionId: "s1",
        systemSent: true,
        topicName: "New Thread",
        displayName: "New Thread",
      });
      replyWith("Done");
      generateTopicLabel.mockImplementation(async () => {
        await updateTopicName(123, 777, { name: manualName }, scope);
        return "Generated title";
      });
      const waitForJob = captureTopicLabelJobs(scope);
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      await dispatchWithContext({
        context: topicContext("Next task", "New Thread"),
        bot,
        streamMode: "off",
      });
      await waitForJob(0);
      expect(generateTopicLabel).toHaveBeenCalledOnce();
      expect(edit).not.toHaveBeenCalled();
      expect(await getTopicName(123, 777, scope)).toBe(manualName);
    },
  );

  it("does not retry a legacy placeholder after an observed explicit same-name edit", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await seedLegacyUnnamedTopic(scope);
    await updateTopicName(123, 777, { name: "New Thread" }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      systemSent: true,
      displayName: "New Thread",
      topicName: "New Thread",
    });
    replyWith("Done");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Next task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
      name: "New Thread",
      nameRevision: 1,
      isNameImplicit: undefined,
    });
  });

  it("keeps a no-op legacy placeholder eligible for a later retry", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await seedLegacyUnnamedTopic(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      systemSent: true,
      topicName: "New Thread",
      displayName: "New Thread",
    });
    replyWith("Done");
    generateTopicLabel.mockResolvedValueOnce("New Thread").mockResolvedValue("Retry title");
    const waitForJob = captureTopicLabelJobs(scope);
    const bot = createBot();
    await dispatchWithContext({
      context: topicContext("First task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(0);
    expect(await getTopicLabelMetadata(123, 777, scope)).toMatchObject({
      legacyUnnamed: true,
      nameRevision: 0,
    });
    await dispatchWithContext({
      context: topicContext("Second task", "New Thread"),
      bot,
      streamMode: "off",
    });
    await waitForJob(1);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(await getTopicName(123, 777, scope)).toBe("Retry title");
    expect((await getTopicLabelMetadata(123, 777, scope))?.refinement).toBeUndefined();
  });

  it("names an implicitly created Telegram topic without treating its name as manual", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Chat", isNameImplicit: true }, scope);
    replyWith("Done");
    generateTopicLabel.mockResolvedValue("Invoice review");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Chat"),
      bot,
      streamMode: "off",
    });
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith(123, 777, { name: "Invoice review" }));
  });

  it("names an implicit display mirror and refines it after six approved tasks", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const identity = { sessionId: "s1", lifecycleRevision: "r1", displayName: "New Thread" };
    mockDefaultSessionEntry({ ...identity, topicName: "New Thread" });
    replyWith("Done");
    generateTopicLabel
      .mockResolvedValueOnce("Invoice review")
      .mockResolvedValueOnce("Invoice details");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    let lastContext: ReturnType<typeof topicContext> | undefined;
    for (let i = 0; i <= 6; i++) {
      const name = i === 0 ? "New Thread" : "Invoice review";
      const context = topicContext(`Task ${i}`, name, "default", { MessageSid: String(i + 1) });
      const record = vi.mocked(context.turn.recordInboundSession);
      record.mockImplementation(async (params) => {
        if (params.expectedTitle) {
          mockDefaultSessionEntry({ ...identity, topicName: params.ctx.ThreadLabel });
        }
      });
      lastContext = context;
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(i);
      const metadata = await getTopicLabelMetadata(123, 777, scope);
      expect(metadata?.refinement?.remainingMessages).toBe(i === 0 ? 6 : 6 - i);
      expect(metadata?.refinement?.implicitDisplayName).toBe("New Thread");
      expect(generateTopicLabel).toHaveBeenCalledTimes(i < 6 ? 1 : 2);
    }
    expect(edit).toHaveBeenNthCalledWith(1, 123, 777, { name: "Invoice review" });
    expect(edit).toHaveBeenNthCalledWith(2, 123, 777, { name: "Invoice details" });
    expect(vi.mocked(lastContext!.turn.recordInboundSession)).toHaveBeenCalledWith(
      expect.objectContaining({
        createIfMissing: false,
        ctx: expect.objectContaining({ ThreadLabel: "Invoice details" }),
        expectedTitle: {
          sessionId: "s1",
          lifecycleRevision: "r1",
          label: null,
          displayName: "New Thread",
          topicName: "Invoice review",
        },
      }),
    );
    const later = topicContext("Later task", "Invoice details", "default", { MessageSid: "8" });
    await dispatchWithContext({ context: later, bot, streamMode: "off" });
    await waitForJob(7);
    expect(generateTopicLabel).toHaveBeenCalledTimes(2);
    expect(edit).toHaveBeenCalledTimes(2);
  });

  it("honors a manual session label installed by a hook before input approval", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    mockDefaultSessionEntry({
      sessionId: "s1",
      displayName: "New Thread",
      topicName: "New Thread",
    });
    dispatchReplyWithBufferedBlockDispatcher.mockImplementation(
      async ({ ctx, dispatcherOptions, replyOptions }) => {
        mockDefaultSessionEntry({
          sessionId: "s1",
          label: "New Thread",
          displayName: "New Thread",
          topicName: "New Thread",
        });
        replyOptions?.onApprovedChannelInput?.({
          sessionKey: ctx.SessionKey!,
          sessionId: "s1",
          text: ctx.RawBody ?? "",
        });
        await dispatcherOptions.deliver({ text: "Done" }, { kind: "final" });
        return { queuedFinal: true };
      },
    );
    const context = topicContext("Review invoice", "New Thread");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    expect(
      vi
        .mocked(context.turn.recordInboundSession)
        .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
    ).toBe(false);
  });

  it("discards a title when a manual label arrives during inference from an implicit mirror", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    const waitForJob = captureTopicLabelJobs(scope);
    const entry = {
      sessionId: "s1",
      lifecycleRevision: "r1",
      displayName: "New Thread",
      topicName: "New Thread",
    };
    mockDefaultSessionEntry(entry);
    replyWith("Done");
    generateTopicLabel.mockImplementation(async () => {
      mockDefaultSessionEntry({ ...entry, label: "New Thread" });
      return "Generated title";
    });
    const context = topicContext("Review invoice", "New Thread");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({ context, bot, streamMode: "off" });
    await waitForJob(0);
    expect(generateTopicLabel).toHaveBeenCalledOnce();
    expect(edit).not.toHaveBeenCalled();
    expect(await getTopicName(123, 777, scope)).toBe("New Thread");
    expect(
      vi
        .mocked(context.turn.recordInboundSession)
        .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
    ).toBe(false);
  });

  it.each([
    { changed: { label: "Manual" } },
    { changed: { lifecycleRevision: "r2" } },
    { changed: { sessionId: "s2" } },
  ])(
    "records an accepted native edit without projecting onto a changed session",
    async ({ changed }) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
      const waitForJob = captureTopicLabelJobs(scope);
      const entry = {
        sessionId: "s1",
        lifecycleRevision: "r1",
        displayName: "New Thread",
        topicName: "New Thread",
      };
      mockDefaultSessionEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Generated title");
      const context = topicContext("Review invoice", "New Thread");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      edit.mockImplementationOnce(async () => {
        mockDefaultSessionEntry({ ...entry, ...changed });
        return true;
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(0);
      expect(edit).toHaveBeenCalledOnce();
      expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
        name: "Generated title",
        nameRevision: 2,
        isNameImplicit: undefined,
      });
      expect(loadSessionStore()).toMatchObject({
        "agent:default:telegram:direct:123": { ...entry, ...changed },
      });
      expect(
        vi
          .mocked(context.turn.recordInboundSession)
          .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
      ).toBe(false);
    },
  );

  it.each(["New Thread", "Manual Telegram title"])(
    "does not overwrite a native edit observed while inference edit is pending",
    async (manualName) => {
      const scope = resolveTelegramDirectTopicNameCacheScope(
        createContext().turn.storePath,
        "default",
      );
      await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
      const waitForJob = captureTopicLabelJobs(scope);
      const entry = {
        sessionId: "s1",
        lifecycleRevision: "r1",
        displayName: "New Thread",
        topicName: "New Thread",
      };
      mockDefaultSessionEntry(entry);
      replyWith("Done");
      generateTopicLabel.mockResolvedValue("Generated title");
      const context = topicContext("Review invoice", "New Thread");
      const bot = createBot();
      const edit = vi.spyOn(bot.api, "editForumTopic");
      edit.mockImplementationOnce(async () => {
        await updateTopicName(123, 777, { name: manualName }, scope);
        mockDefaultSessionEntry({ ...entry, label: "Manual session" });
        return true;
      });
      await dispatchWithContext({ context, bot, streamMode: "off" });
      await waitForJob(0);
      expect(await getTopicLabelMetadata(123, 777, scope)).toEqual({
        name: manualName,
        nameRevision: 2,
        isNameImplicit: undefined,
      });
      expect(loadSessionStore()).toMatchObject({
        "agent:default:telegram:direct:123": { label: "Manual session" },
      });
      expect(
        vi
          .mocked(context.turn.recordInboundSession)
          .mock.calls.some(([call]) => Boolean(call.expectedTitle)),
      ).toBe(false);
    },
  );

  it("does not treat an observed manual New Thread name as an implicit placeholder", async () => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread" }, scope);
    replyWith("Done");
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Thread"),
      bot,
      streamMode: "off",
    });
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        "auto-topic-label: topic name or session changed, skipping rename",
      ),
    );
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    { session: { sessionId: "s1", label: "Manual session name" }, name: "New Thread" },
    { session: { sessionId: "s1", displayName: "Manual display name" }, name: "New Thread" },
    { session: { sessionId: "s1" }, name: "Manual Telegram name" },
  ])("preserves an existing manual name before generation", async ({ session, name }) => {
    mockDefaultSessionEntry(session);
    replyWith("Done");
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", name),
      bot,
      streamMode: "off",
    });
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        session.label || session.displayName
          ? "auto-topic-label: session changed or has a manual name, skipping"
          : "auto-topic-label: topic name or session changed, skipping rename",
      ),
    );
    expect(generateTopicLabel).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it.each([
    { changed: { sessionId: "s1", label: "Manual session name" } },
    { changed: { sessionId: "s1", displayName: "Manual display name" } },
    { changed: { sessionId: "s2" } },
    { changed: { sessionId: "s1", lifecycleRevision: "after-reset" } },
    { changed: { sessionId: "s1", topicName: "Manual Telegram name" } },
  ])("discards an in-flight title after a manual edit or reset", async ({ changed }) => {
    const scope = resolveTelegramDirectTopicNameCacheScope(
      createContext().turn.storePath,
      "default",
    );
    await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
    mockDefaultSessionEntry({ sessionId: "s1" });
    replyWith("Done");
    generateTopicLabel.mockImplementation(async () => {
      mockDefaultSessionEntry(changed);
      return "Generated title";
    });
    const log = vi.spyOn(runtimeEnv, "logVerbose");
    const bot = createBot();
    const edit = vi.spyOn(bot.api, "editForumTopic");
    await dispatchWithContext({
      context: topicContext("Review an invoice", "New Thread"),
      bot,
      streamMode: "off",
    });
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(
        "auto-topic-label: session or topic changed, skipping rename",
      ),
    );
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
      await updateTopicName(123, 777, { name: "New Thread", isNameImplicit: true }, scope);
      const context = () => topicContext("Review an invoice", "New Thread");
      await dispatchWithContext({ context: context(), bot, streamMode: "off" });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(1));
      if (failure === "Telegram error") {
        await vi.waitFor(() => expect(edit).toHaveBeenCalledTimes(1));
      }
      mockDefaultSessionEntry({ sessionId: "s1", systemSent: true });
      await dispatchWithContext({ context: context(), bot, streamMode: "off" });
      await vi.waitFor(() => expect(generateTopicLabel).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () =>
        expect(await getTopicName(123, 777, scope)).toBe("Invoice review"),
      );
      const context2 = topicContext("Check the total", "Invoice review");
      await dispatchWithContext({ context: context2, bot, streamMode: "off" });
      expect(generateTopicLabel).toHaveBeenCalledTimes(2);
      expect(edit).toHaveBeenLastCalledWith(123, 777, { name: "Invoice review" });
    },
  );
});
